# llm-loader

An OpenAI-compatible front door for a small number of **local** inference engines that
share one set of GPUs. It answers one port and one model list, starts a cold engine on
demand through systemd, and hands the memory back to a resident "home" engine when a
guest goes idle.

Zero runtime dependencies. No build step. Node runs the TypeScript entrypoint directly.

## The problem it solves

GPU memory on a single box is the scarce resource. Running every model you might use,
always, means none of them fit. Running one engine means every model switch is a manual
restart with a multi-minute load, and a client that doesn't know that times out.

llm-loader keeps that switch invisible:

- Clients point at **one** base URL and **one** model list. The port never changes.
- A request for a model that isn't loaded starts its engine, waits, then proxies the
  request. The client sees a slow first request, not an error.
- When the guest has been idle long enough it is stopped, and the home engine is
  restored eagerly so the box is never left holding nothing.

## How requests are routed

| Path | Handled by |
|---|---|
| `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings` | the engine that owns the requested model |
| `/v1/models` | loader — the merged list across engines |
| `/health`, `/loader/*`, `/favicon.ico` | loader |
| `/loader/status` | loader — its own status page, **always** available |
| `/`, and anything else including WebSocket upgrades | the resident engine's own dashboard |

Keyless by design. These are how you find out why something is refusing to load, so
gating them would defeat the point:

- `GET /loader/status` — the status page: engine bays, memory, models, recent decisions
- `GET /loader/state` — the same facts as JSON, including each engine's memory floor and
  the live `MemAvailable` those floors are compared against
- `GET /loader/events` — recent lifecycle decisions
- `POST /loader/switch` — move to a named engine
- `POST /loader/evict` — stop a guest and reclaim its memory
- `GET /health` — resident engine and engine count
- `GET /v1/models` — the merged model list, since clients are meant to read it before
  choosing a model

That last pair is a deliberate tradeoff rather than an oversight, and it is only safe
because the default bind is loopback. On a non-loopback bind, an unauthenticated
`/v1/models` advertises your whole model inventory to anyone who can reach the port.
`/v1/chat/completions` and the engine dashboards always require the key.

`/` is the resident engine's dashboard, so it is not a stable address for the loader's
own page — it changes depending on what is loaded, and it requires the API key. Use
`/loader/status` for the loader.

## Waiting politely, instead of failing

Cold loads on this hardware take minutes — a 340 GB MoE expert file, or a 33-shard GGUF.
Two deliberate behaviours handle that:

- **`max_wait_s: 0`** (the default) means a request for a cold model waits as long as it
  takes. Set a number if you would rather get `503` + `Retry-After` past that point.
- **`keepalive_comment_s: 15`** — while an engine is warming, a *streaming* request
  receives `: warming` SSE comment lines. They are legal SSE and ignored by
  OpenAI-compatible parsers, so a client's idle timer doesn't fire during a long load.

Readiness polling is deliberately generous (`ready_poll_s`, per-engine
`ready_timeout_s`). A short timeout mid-load is a real failure mode this replaced.

## Auth

The loader owns upstream credentials. Client `Authorization` is checked against
`listen.api_key` (unset means no auth) and is **not** forwarded upstream; the engine's
own key is injected from `api_key_env`. A client token therefore cannot leak into an
engine's logs, and engines never need to trust the client. Loopback binds by default.

Both `Bearer` and HTTP `Basic` are accepted. Basic exists for one reason: a browser
cannot set an `Authorization` header by hand, so without it the engine dashboard at `/`
is unreachable from a browser even though it works from any API client. A 401 offers
both challenges, which makes the browser show a login box — paste the key into either
field. It is no weaker than Bearer here: both send the key in cleartext, and the
deployment is loopback by default.

## Adapters

`adapter` is `"strata"` or `"maya"` — the two engines this runs against. They are not
generic: readiness is decided by reading each engine's own state and models endpoints,
and the unload/reclaim path differs per engine. A third engine means writing an adapter,
not editing a config line. If you want a generic OpenAI-upstream proxy, this is not it.

## Requirements

Node **22.6 or newer**, and that is a floor rather than the real requirement. What
matters is whether the interpreter can load a `.ts` file, and a version number does not
tell you: type stripping arrived in 22.6 behind `--experimental-strip-types` and was later
enabled by default, but which builds have it on depends on how they were configured, and two
binaries reporting the same version can disagree. `bin/llm-loader` therefore *probes* the
interpreter it is about to use, adds the flag only if that interpreter needs it, and on an
interpreter that cannot load `.ts` at all exits with a line naming it rather than a cryptic
`ERR_UNKNOWN_FILE_EXTENSION`. It also logs which interpreter it picked and what it decided,
which is the first question whenever a `.ts` entrypoint misbehaves.

## Quickstart

```sh
cp loader.example.jsonc loader.config.jsonc   # edit the TODO-HOST values
export LOADER_STRATA_API_KEY=...              # the name in api_key_env; never stored in the config
export LOADER_MAYA_API_KEY=...
./bin/llm-loader loader.config.jsonc
```

The name in `api_key_env` is the name the loader reads from its own environment — set
that exact variable, or the engine is started without a key and every upstream call
returns 401 far from the cause.

Then: `curl localhost:8123/v1/models`, and open `http://localhost:8123/loader/status` for the status
page. Flags: `--help`, `--log-level <level>`, `--log-to-stdout`.

`loader.example.jsonc` is commented and is the reference for every key. Config is JSONC —
`//` comments are stripped before parsing. Values marked `TODO-HOST` are facts about your
GPU box; `tools/probe-host.sh` is written to confirm them rather than let you guess.

Starting engines requires the loader's service user to be able to run `systemctl start`
and `systemctl stop` on the named units — see `deploy/sudoers.d/llm-loader`. `restart`
is deliberately **not** in the grant: teardown here is drain → stop → wait for memory →
start, and a `restart` would skip the memory wait.

## Tests

```sh
npm test        # node --test 'test/*.test.ts'
```

`npm test` reports the count; it is deliberately not quoted here, because a number in a
README goes stale on the next commit and this one already did once. What it covers:
routing, auth, config validation, the scheduler state machine, proxy semantics
(streaming, token counts, client-disconnect aborts, one transparent retry), the
launcher's version matrix, systemd unit and sudoers shape, and end-to-end behaviour
against fake engines.

No GPU, no systemd, and no network beyond loopback. Every host-dependent boundary is
injected rather than called directly — `fetch`, the `systemctl` exec, `/proc/meminfo`,
the clock, and `journalctl` — which is what lets the whole lifecycle be tested in a
docker container that has none of those things. The tradeoff is that a test which
forgets to inject one silently tests the host instead of the code; when a suite
behaves differently on your machine than on the GPU box, that is the first thing to
check.

`test/source.test.ts` is unusual and deliberate: it asserts source-level invariants over
`src/` — no TypeScript parameter properties, and similar constructs that Node's
strip-only mode rejects but `tsc` accepts. Those violations are invisible until runtime,
so the test makes them fail in CI instead of at service start.

## Deployment

`deploy/README.md` has the install steps for a systemd host: probe first, rsync to
`/opt/llm-loader`, an `EnvironmentFile` with the engine keys (mode `600`), a foreground
debug run, then the unit and a smoke test. `deploy/systemd/llm-loader.service` is
verified with `systemd-analyze verify`; `deploy/sudoers.d/llm-loader` is verb-and-unit
specific — no `NOPASSWD: ALL` — and `test/systemd.test.ts` pins the exact argv the
sudoers pattern has to match (including `--no-pager`), so a change to the loader's
systemctl calls fails a test rather than silently falling outside the grant.

## Status

`0.1.0` — running in production on the AMD ROCm host it was designed for. Every host
fact in it came from probing that machine rather than from assumption, and the bugs it
has since found were all found by that difference: an engine loaded at boot that the
scheduler could not see, a memory floor silently set to zero, a config value overwritten
by a duplicate key. Those are fixed and covered.

What is still unmeasured is performance under sustained load — swap latency while a
request is in flight, reclaim timing with real model sizes, behaviour with more than two
engines. Treat routing, lifecycle and auth as settled; treat the performance envelope as
untuned.

The adapter set is exactly `strata` and `maya`; it is not general.

The design history, the decisions behind it, and the failures that shaped them are in
[`PLAN.md`](PLAN.md) and [`docs/`](docs/). The session log in [`.agent/`](.agent/) is
committed too, wrong guesses included — it is the record of how those decisions were
reached, kept because it survives a rebuilt workspace.

## License

MIT — see [LICENSE](LICENSE).
