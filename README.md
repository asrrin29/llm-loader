# llm-loader

llm-loader is an OpenAI-compatible HTTP server that sits in front of several local
inference engines on one computer. Those engines share one set of GPUs, and only one of
them can hold the memory at a time.

llm-loader listens on one port and publishes one list of models. A request that names a
model whose engine is not running starts that engine through systemd, waits for it, and
then forwards the request. An engine that has been idle long enough is stopped, and the
engine configured as `home_engine` is started again.

Changes you make on the host are seen. A unit you stop or start with `systemctl` is
reported on the status page, and llm-loader stops claiming an engine that is gone. A stop
you choose is respected: the home engine is not started again after you stop it.

There are no runtime dependencies and no build step. Node runs the TypeScript source
directly.

## Terms

- **home engine** — the engine named by `policy.home_engine`. llm-loader keeps it loaded
  between requests and starts it again when another engine stops. A stop you make by hand
  is an exception: after that, it stays stopped until a model on it is requested or you
  start it again.
- **guest** — any other engine. It runs only while a client is using it.
- **ready** — an engine's process is running and its model answers on its port.

## The problem it solves

Only one large model fits in a single computer's memory at a time. Running every model at
once is not possible. Running one engine means every model switch is a manual restart,
and a load takes minutes. A client that does not expect that waits and then times out.

llm-loader removes the manual step:

- One base URL and one model list. The port does not change.
- A request for a model that is not loaded starts its engine, waits, and is then
  forwarded. The client receives a slow first response instead of an error.
- An idle guest is stopped. Its memory is freed, and the home engine is started again, so
  the machine is not left with nothing loaded.
- Engines can also be stopped and started from the status page, or from buttons added to
  the running engine's own page.

## How requests are routed

| Path | Handled by |
|---|---|
| `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings` | the engine that owns the requested model |
| `/v1/models` | llm-loader — the full list of models it knows about |
| `/health`, `/loader/*`, `/favicon.ico` | llm-loader |
| `/loader/status` | llm-loader — its own status page |
| `/`, and anything else, including WebSocket upgrades | the dashboard of the engine that is running |

These endpoints need no API key. They are how you find out why something is not loading,
so requiring a key would hide the answer:

- `GET /loader/status` — the status page: which engine is running, GPU and system
  memory, the model list, and recent start and stop decisions
- `GET /loader/state` — the same information as JSON, including each engine's memory
  floor, the current `MemAvailable` value it is compared against, and GPU memory use
- `GET /loader/events` — recent start, stop, and refuse decisions
- `POST /loader/switch` — switch to a named engine
- `POST /loader/evict` — stop a guest and free its memory
- `POST /loader/unload` — release the running engine's model and leave its process up
- `POST /loader/stop` — stop the running engine through the drain path
- `POST /loader/start` — start a named engine, when nothing is running

The last three are also buttons. They accept JSON, and they accept a browser form post;
a form post is answered with a redirect back to the status page. `unload` is refused for
an engine that has no model-level endpoint, and refused while a request is in flight.
- `GET /health` — which engine is running, and how many engines are configured
- `GET /v1/models` — the model list, because clients read it before choosing a model

`/health` and `/v1/models` are open only because the default bind address is loopback. On
a non-loopback address, an open `/v1/models` publishes your whole model list to anyone who
can reach the port. `/v1/chat/completions` and the engine dashboards always require a key.

`/` belongs to the engine that is running, so it is not a fixed address for llm-loader's
own page. It changes with the loaded engine, and it requires a key. Use `/loader/status`.

## Request size

A request body is read in full before it is forwarded, because the model name inside it
has to be rewritten. Bodies up to 100 MB are accepted. A larger one is answered with `413`
and `request_body_too_large`, which names the limit it exceeded. A request at the limit
uses about five times its own size in memory while it is parsed and re-encoded, so the
limit is a memory bound rather than a statement about what an engine can hold.

Raising the limit means raising `MemoryMax` in `deploy/systemd/llm-loader.service` with
it, or systemd kills the service on a request the loader meant to accept. A test compares
the two.

## Controls on the page you are looking at

While an engine is running, llm-loader adds three buttons to that engine's own web page:
**Unload model**, **Stop engine**, and **Loader status**, which opens the loader's page.
The status page carries the same controls, plus **Start engine** for an engine that is not
running.

The buttons are HTML forms. They carry no script and no style, so an engine's own
Content-Security-Policy does not block them. The third is a GET form rather than a link,
so it looks like the other two without bringing a stylesheet with it. A page is only
edited when it is an HTML document and small enough to hold in memory. A page sent
compressed is decoded, edited, and re-encoded with the same algorithm, so an engine that
compresses by default still gets the buttons. A page in an encoding the loader cannot
decode, or one with no closing body or html tag, or one larger than the limit, is passed
through unchanged. When a page is not edited the reason is logged, once per engine and
reason: `journalctl -u llm-loader | grep "controls not added"` names it.

Unloading and stopping are different. Unload asks the engine to release the model and
keeps the process running, so loading it again does not pay for startup. Stop takes the
unit down. Only an engine configured with an `unload_path` is offered an unload button.
Neither action is taken while a request is in flight.

## Memory

The status page shows two bars: GPU memory and system memory. Both fill with use, against
the totals that host actually has.

GPU memory is read from whichever driver is present, with no configuration:

- **AMD.** The `amdgpu` driver exposes VRAM as files under `/sys/class/drm`. No extra
  software and no elevation. Cards that report no VRAM are skipped, which is correct for an
  integrated GPU.
- **NVIDIA.** The proprietary driver writes no such files, so `nvidia-smi --query-gpu` is
  run instead.

AMD is tried first because it is a file read. `nvidia-smi` is only run when that finds
nothing, so an AMD host never starts a process for it. If neither answers, the bar is absent
rather than showing zero.

System memory is read from `/proc/meminfo`. The figure the loader compares against before
starting an engine is `MemAvailable`, and that is a system-memory figure only: the loader
never compares a model's VRAM need with anything. The GPU bar is there to explain a failed
load, not to gate one.

## Changing engines on the host

llm-loader reads every unit's state on the same timer that enforces the idle policy. A
change it did not make is reported with the reason systemd gives:

- A unit stopped by hand, or one that failed on its own, is reported as
  `stopped outside the loader`, with `Result` and the exit status when there is one. An
  engine killed for memory reads as `exit-code (exit status 137)`. llm-loader stops
  treating it as running.
- A unit started by hand is noticed. If it reports a loaded model, llm-loader uses it. If
  it is up with nothing loaded, llm-loader says so and assumes nothing.
- A unit whose name is not in systemd is reported as a configuration problem, not as a
  stopped engine.
- A state read that fails changes nothing. The failure is reported once, and llm-loader
  keeps its current belief.

These reads need no elevation, so the sudoers grant stays limited to starting and stopping
units. See `deploy/README.md`.

## Long loads

Loading a large model takes minutes. One host measured 340 GB for a Mixture-of-Experts
file and a similar wait for a 33-shard GGUF. Two settings decide what a client sees during
that time:

- `max_wait_s: 0` (the default) keeps the request open until the engine is ready. Set a
  number to return `503` with `Retry-After` after that many seconds instead.
- `keepalive_comment_s: 15` sends an SSE comment line (`: warming`) to a streaming request
  every 15 seconds while an engine loads. The line is valid SSE and OpenAI-compatible
  clients ignore it. It stops the client from closing the connection while it waits.

`ready_poll_s` and the per-engine `ready_timeout_s` control how long llm-loader waits for
an engine to become ready. A timeout shorter than the load time stops an engine that was
loading correctly. Set both from a measured load time.

## A request that never ends

An engine holds its memory until every request on it has finished. llm-loader never stops
an engine mid-generation, because a request that paid for a model load should not lose its
answer. The consequence is worth knowing: one request that never finishes holds the engine,
and with one engine at a time loaded, every later request for a different model is refused
with `503` and the number of requests still in flight.

An engine that accepts a request and then stops producing output creates exactly that
request. `engine_idle_timeout_s` bounds it. The default is 900 seconds. The timer measures
silence, not elapsed time, and it resets whenever the engine sends anything, so a
long-running generation that keeps producing tokens is never cut.

Read the limit as a limit on silence, not on duration. A non-streaming request sends
nothing until its answer is complete, so for one, silence and generation are the same
thing. The value has to exceed the longest normal generation on your models. Set it to `0`
to turn the bound off.

The engine page names the requests it is holding: the model the client asked for, the model
it resolved to, how long the request has been open, and the request id. The id matches the
one on that request's log line, which is how a request is found in the journal.

## Auth

llm-loader holds the engines' credentials.

A client's `Authorization` header is checked against `listen.api_key`. If
`listen.api_key` is not set, no check is made. The client's credential is not forwarded to
the engine. The engine's own key is read from the variable named in `api_key_env`. A
client token therefore cannot appear in an engine's log, and an engine never has to accept
a client's credential.

Both `Bearer` and HTTP `Basic` are accepted. A browser cannot set an `Authorization`
header by hand, so `Basic` exists to make the engine dashboard at `/` reachable from a
browser. A `401` response offers both challenges, which makes the browser show a login
box. The key can be typed into either field. `Basic` is no weaker than `Bearer` in this
deployment: both send the key in clear text over plain HTTP, and the default bind address
is loopback.

## Engines

An engine is described by what can be observed about it, never by its product name. There
is no list of supported engines to consult. If a server speaks OpenAI-compatible HTTP and
runs as a systemd unit, it can be added to the config.

Two fields carry the differences between engines, and they are the only ones that matter:

| Field | Question it answers |
| --- | --- |
| `health.ready_when` | Does a running server mean a model is loaded (`loaded`), or only that the server is up (`reachable`)? |
| `load_path`, `unload_path` | Can the engine be told to load or release one model? `null` means it cannot. |

An engine that is `reachable` and offers neither path is still fully usable: the loader
treats a running unit as a usable one, and the only control offered is **Stop engine**.
That is how the second engine in the example config works, and it is the common case for
servers that load their model at startup.

Unknown keys in an engine block are rejected at startup and named, because a misspelled
`load_pat` would otherwise be discarded silently and the engine would look like one with no
load endpoint.

Earlier versions had an `adapter` field naming a product. It changed nothing about how an
engine was reached, so it is gone; a config that still has it is rejected with a message
saying what to use instead.

## Requirements

Two things are assumed about the engines, and they are not configurable:

- **Each engine runs as a systemd unit.** The loader starts and stops engines through
  `systemctl`; it never spawns a process of its own. This is what keeps each engine's
  cgroup, its environment, and its journal separate, and it is why a unit that dies on its
  own is visible as one event with a reason attached.
- **Each engine speaks OpenAI-compatible HTTP.** `/v1/models` and `/v1/chat/completions`
  are forwarded. The engine's own key is supplied by the loader, never by the client.

Each engine also needs its own address. Two engines on one port cannot both answer on it,
and the config is rejected at startup when they collide.

Node 22.6 or newer. That is a minimum, and it is not the whole answer. What matters is
whether the interpreter can run a `.ts` file. Type stripping appeared in 22.6 behind
`--experimental-strip-types` and is enabled by default in later builds. Whether a build
enables it depends on how it was compiled, so two binaries reporting the same version can
behave differently.

`bin/llm-loader` tests the interpreter it is about to use. It adds the flag only when that
interpreter needs it. If the interpreter cannot run `.ts` at all, it exits with a message
that names it. It also logs which interpreter it chose and what it decided. Read that line
first when a `.ts` entrypoint fails to start.

## Quickstart

```sh
cp loader.example.jsonc loader.config.jsonc   # replace the TODO-HOST values
export LOADER_STRATA_API_KEY=...              # the variable named in api_key_env
export LOADER_MAYA_API_KEY=...
./bin/llm-loader loader.config.jsonc
```

Set the exact variable named in `api_key_env`. If it is unset, the engine starts without a
key and every request to it is refused with a 401 that is far from the cause.

Then check the service:

```sh
curl localhost:8123/v1/models
```

Open `http://localhost:8123/loader/status` for the status page. The flags are `--help`,
`--log-level <level>`, and `--log-to-stdout`.

`loader.example.jsonc` is commented and describes every key. The config format is JSONC,
so `//` comments are removed before parsing. Values marked `TODO-HOST` are facts about
your own machine. `tools/probe-host.sh` collects them.

Starting an engine requires the service user to run `systemctl start` and `systemctl stop`
for the named units. See `deploy/sudoers.d/llm-loader`. `restart` is not in the grant on
purpose. Stopping an engine here means: wait for running requests to finish, stop the
unit, wait for memory to be released, then start the next engine. A `systemctl restart`
would skip the memory step.

## Tests

```sh
npm test
```

The suite prints its own count. It covers routing, auth, config validation, the scheduler
state machine, proxy behaviour (streaming, token counts, client disconnects, one retry),
the launcher's interpreter handling, systemd unit and sudoers shape, and end-to-end tests
against fake engines.

It needs no GPU, no systemd, and no network beyond loopback. Each place where the code
would otherwise touch the host is passed in instead: `fetch`, the `systemctl` call,
`/proc/meminfo`, the clock, and `journalctl`. A test that does not pass one of these
tests the host rather than the code. If the suite behaves differently on your machine than
on the GPU host, check for that first.

`test/source.test.ts` reads the files in `src/` and rejects constructs that Node's
strip-only mode refuses but `tsc` accepts, such as TypeScript parameter properties. Those
errors appear only when the process starts, so this test reports them earlier.

## Deployment

`deploy/README.md` has the steps for a systemd host: probe the machine, copy the tree to
`/opt/llm-loader`, put the engine keys in an `EnvironmentFile` with mode `600`, run in the
foreground with debug logging, install the unit, and then check that a request for a model
that is not loaded starts its engine and answers.

`deploy/systemd/llm-loader.service` is checked with `systemd-analyze verify`.
`deploy/sudoers.d/llm-loader` names each verb and each unit separately, with no
`NOPASSWD: ALL`. `test/systemd.test.ts` asserts the exact arguments the sudoers pattern
must match, including `--no-pager`, so a change to llm-loader's `systemctl` calls fails a
test instead of falling outside the grant.

## Status

Version `0.1.0`. It runs in production on the AMD ROCm host it was written for.

Routing, the engine lifecycle, and auth are in use on that host. Performance is not
measured: switch time while a request is in flight, memory reclaim timing with real model
sizes, and behaviour with more than two engines.

Engines are not limited to any product. What has been run in production is two engines
with different readiness models; more than two has not been measured.

[`PLAN.md`](PLAN.md) and [`docs/`](docs/) record the design decisions and the reasons for
them. They are a record of choices, not a description of current behaviour. The session log
in [`.agent/`](.agent/) records how those decisions were reached, including the wrong ones.
It is committed so the record survives a rebuilt workspace.

## License

MIT — see [LICENSE](LICENSE).
