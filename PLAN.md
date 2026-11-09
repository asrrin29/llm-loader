# llm-loader — design plan

This is the design record from before the code was written, and it is kept as a record of
why the design is what it is. It does not describe current behaviour. For that, read
[`README.md`](README.md) and [`deploy/README.md`](deploy/README.md).

Decisions Q1-Q3 were ratified and built. The open questions in §9 were answered during
development; the answers are in `.agent/STATE.md`. Where this document and the code
disagree, the code is correct.

## 1. What this is

One OpenAI-compatible front door on `127.0.0.1:8123` that:

1. advertises every model the user has configured, regardless of which engine serves it;
2. owns the lifecycle of the engines behind it — start on demand, stop/evict when idle;
3. proxies chat/completions (and whatever else the client needs) to exactly one engine at a time,
   including SSE streaming;
4. runs as a `systemd` service on Ubuntu 26.04: enabled at boot, start/stop/restart via systemctl.

Configured engines and models:

| Model id offered by the loader | Engine | Notes |
| --- | --- | --- |
| `qwen3.8-flash-next-iq3_s` | Strata (Niko1221/Strata) | Qwen3.8-Flash-Next IQ3_S pack |
| `deepseek-v4.1-flash` | Project-Maya (mw00/project-maya) | 748B MoE, ~340 GB quant |
| `glm-5.3-flash` | Project-Maya (same install, other model config) | 321B MoE, ~96 GB quant |

Both engines listen on 8123 today. **They cannot both keep 8123**, and they cannot both be resident:
each pins essentially all free RAM/VRAM for its expert tiers (Strata: "all but about 6 GB"; Maya the
same shape). So exclusivity has to be enforced in exactly one place — the loader.

## 2. The one architectural insight

Strata and Maya have **different lifecycle surfaces**, so a single "engine" abstraction would be a lie:

- **Strata** has in-server control: `POST /load`, `POST /unload` (`409` while a request runs, `?wait=1`
  to wait), `/v1/load` + `/v1/unload` aliases, `lazy_load`, `idle_unload_s`, `min_free_vram_mib`,
  `before_load`, and it reports state via `/health` (`"loaded"`), `/props.is_sleeping`, and by listing
  the model as `unloaded` in `/v1/models`. Its metadata endpoints never load or unload a model.
- **Maya**'s documented control is process-level: `./maya.sh`, one `maya-<model>.json` per model,
  `--port`, and its Models tab switches models by **restarting Maya**. Log: `maya-<model>.log`.

Therefore: **one adapter per engine**, behind a narrow common trait. The loader talks to
`start / stop / waitReady / state / upstreamModel` and nothing else engine-specific leaks upward.

Rejected alternative worth naming: *no loader at all* — Strata's `before_load` hook can call another
server's unload endpoint, and `idle_unload_s` gives idle eviction for free. It fails the brief on three
counts: no unified model list, no single port, and no arbitration for Maya (which has no such hook).

## 3. Component layout

```
clients ── http://127.0.0.1:8123/v1 ──► llm-loader
                                          │
                     ┌────────────────────┼──────────────────────┐
                     ▼                    ▼                      ▼
              ModelRegistry        EngineScheduler          ProxyCore
           model→engine map      exclusive lock + FSM    byte passthrough,
           aliases, caps         cold policy, idle GC    SSE, abort, retry×1
                     │                    │
              ┌──────┴───────┬────────────┴───────────┐
              ▼              ▼                        ▼
        StrataAdapter   MayaAdapter(deepseek)   MayaAdapter(glm)
        :8124           :8125                   :8126
```

- **ModelRegistry** — static from config. The loader never trusts an engine's `/v1/models` for the list
  it advertises: Strata ignores the `model` field ("one server serves one model"), so aliases must be the
  loader's own. Enrich entries with `context_length` / capabilities if desired; never load anything here.
- **EngineScheduler** — a single mutex over "who may hold memory". Per-engine FSM:
  `stopped → starting → ready → draining → stopped`. A swap is: drain+stop current → wait for memory to
  actually be reclaimed → start next → poll readiness → proxy.
- **ProxyCore** — no JSON re-serialization. Stream bytes both ways; pass through `Content-Type`,
  `Content-Length`/chunked, `Transfer-Encoding` only where required, `X-Accel-Buffering: no` for SSE.
  Client disconnect must abort the upstream request (both engines stop generating when the connection
  closes). One transparent retry if the engine died mid-request, then surface the error.
- **Adapters** — know their engine's launch command, config path, readiness probe, and stop path.
- **Log tail** — attach to the engine's own log file (`strata-<model>.log`, `maya-<model>.log`) and
  re-emit into the journal with an `engine=` prefix, so `journalctl -u llm-loader` is one place to look.

## 4. Request paths

**Warm hit** (model's engine is ready): forward, stream, update `lastUsed`. One hop, negligible overhead.

**Cold model, nothing resident**: acquire lock → adapter.start → poll readiness → forward. The client
waits; the loader emits a `102 Processing`-style informational response if the client supports it, plus a
heartbeat/`Retry-After` if not (see §6).

**Swap** (model lives on a different engine): stop current engine → *confirm memory released* →
start next → forward. The memory-confirmation step matters: Strata's own `min_free_vram_mib` exists
because "the GPU is in use by another program" is a real failure mode, and a 340 GB DeepSeek load will
fail outright if Maya's predecessor still holds RAM. The loader waits for the engine process to exit and
for `MemAvailable` to cross a configured floor before starting the next one.

**Concurrent requests for different models**: serialized by the lock, with a bounded queue and a
per-model policy. Not parallel — the hardware cannot be.

## 5. Port and addressing

Engines move off 8123 into a reserved block, e.g. Strata `127.0.0.1:8124`, Maya-deepseek `:8125`,
Maya-glm `:8126`. Both take a port flag (`--port` in each). The loader binds 8123 and stays
loopback-only by default, with `host` + `api_key` config mirroring both engines' conventions.

Consequence to accept explicitly: **every client's base URL stays `http://127.0.0.1:8123/v1` — unchanged —
but the engines' own dashboard/API addresses change.** If any client is hardcoded to an engine's address,
it must be repointed at the loader. Unix sockets for the upstreams would remove port arithmetic entirely,
but neither engine documents socket listening, so TCP loopback is the safe default.

## 5b. Web UI passthrough (dashboards on the same port)

Both engines serve a monitoring UI on the same origin as their API (Maya's `maya.sh` "starts the
dashboard"; Strata serves its status pages alongside `/v1`). The loader must therefore route **two
different kinds of traffic on one port**:

| Path | Routed to | Basis for the decision |
|---|---|---|
| `/v1/*` (except `/v1/models`) | model-routed engine | the `model` field decides |
| `/v1/models`, `/health`, `/loader/*` | the loader itself | the loader owns the model list and its own control surface |
| everything else (`/`, `/assets/…`, `/api/…`, WS upgrade) | **the resident engine**, byte passthrough | the UI belongs to whichever engine holds the GPUs |

**Design: root passthrough, not prefix mounting.** Mounting each UI under `/strata/` and `/maya/` is the
intuitive choice and it breaks, because a UI's HTML references absolute paths (`<script src="/app.js">`,
`fetch('/api/status')`) which would then hit the loader instead of the engine. Fixing that means rewriting
HTML, JS, CSS, redirects and cookie paths, and it still breaks on hashed asset names and service workers —
unless the engine itself supports a base-path setting, which is **unverified for both engines** (probe item).
Root passthrough needs no rewriting at all: the engine sees its own root-relative paths untouched.

Two header rewrites make root passthrough correct, and they are the whole trick:
- **`Host`** → the upstream's `127.0.0.1:<port>`, in case the engine validates it.
- **`Origin` / `Referer`** → the upstream origin. Without this, a dashboard's own API calls carry
  `Origin: http://127.0.0.1:8123` to a server that believes it is on 8124, and a same-origin check on the
  engine side can reject them. Rewriting two request headers is safe; rewriting HTML is not.

**Consequences to accept, stated plainly:**
1. **You see the resident engine's dashboard, not an arbitrary one.** Asking for Maya's UI while Strata is
   loaded would mean swapping a 60 GB engine just to render a page, so the loader must *not* do that
   implicitly. The dashboard belongs to the engine that is actually holding the GPUs. Reaching another
   engine's UI is an explicit action (`/loader/switch`), never a side effect of browsing.
2. **Live data needs WebSocket and SSE.** A dashboard showing token generation and hardware health is
   almost certainly WS- or SSE-backed. SSE is already required for chat streaming and is easy. **WebSocket
   is real extra work in zero-dependency Node**: `fetch` cannot proxy an upgrade, so the proxy must handle
   `upgrade` events, hand-build the upstream request, and pipe both directions. Scoped and bounded (~40
   lines), but it is a distinct component, not part of the HTTP path.
3. **When nothing is resident, `/` must answer.** RATIFIED 2026-10-28: `/` passes through to the resident
   engine's dashboard when one is loaded, and otherwise serves the loader's own status page - what is
   loaded, what is warming, `MemAvailable`, and actions to start or warm an engine. Browsing never silently
   triggers a 60 GB load. That makes passthrough and the empty state one coherent behaviour rather than a
   special case.

**The loader's own page is worth building regardless.** The loader is the component that starts and stops
engines, so "what is resident right now, what did I just evict, how much RAM is free" is the view that
matters on this box and neither engine's dashboard can show it. Engine dashboards stay reachable at their
own ports as a fallback that requires no proxying at all.

## 6. Switch and idle policy (as implemented)

- **Cold-start budget**: readiness timeouts are generous, not clever. A 33-shard GGUF load and a 340 GB
  DeepSeek expert load take minutes. Prior art on this box: a LocalAI readiness window of ~40 s killed a
  backend mid-load (exit 120) and needed 140 × 5 s attempts. So: `ready_timeout_s` per engine, ~900 s for
  DeepSeek, and read progress from the engine's `/status` / log rather than timing out blindly.
- **Swap policy**: IMPLEMENTED as `max_wait_s`, not `switch_wait_s`. It bounds **queue time** — the time a
  request spends waiting behind someone else's lifecycle transition — and 0 means unbounded. Total hold time
  for the request that owns the transition is already bounded by `ready_timeout_s`, so conflating the two
  would fail the very request that is actively loading. Past the bound: `503` with `Retry-After` naming the
  model, the engine, and the estimated warm time. Two further bounds §6 did not name, both implemented:
  a swap is refused if `required_mem_mb` is not reached within `reclaim_timeout_s`, and a swap is refused
  while the resident engine still has a request in flight — graceful drain wins over the new request.
- **Idle eviction**: after `idle_evict_s` (default 600) with no requests, unload/stop the resident engine.
  This is the whole point of a loader on shared hardware: between sessions the GPUs are free.
- **Pinning**: optional per-engine `pinned: true` to keep one model always warm (e.g. keep the small GLM
  resident and treat DeepSeek as the guest). Off by default.
- **Graceful drain**: never kill an engine with a live request. `POST /unload` on Strata returns `409`
  while a request runs — the loader must respect that, not force-kill.

## 7. Control surface the loader itself exposes

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/models` | the configured list, with a non-standard `state` field (`ready`/`loading`/`stopped`) so clients can see what's cold |
| `GET /health`, `GET /loader/state` | loader up, which engine is resident, FSM states, last-used times, pending starts |
| `POST /loader/switch` `{"model": "..."}` | pre-warm a model on purpose, so the swap cost is paid deliberately |
| `POST /loader/evict` | release the resident engine now |
| `POST /loader/unload` | release the model and keep the process up, for engines that offer it |
| `POST /loader/stop`, `POST /loader/start` | take the unit down, or bring one up, from a page or a script |
| `POST /loader/*` from a browser form | answered with a redirect, so a reload does not repeat the action |
| `GET /loader/events` | recent lifecycle decisions (why an engine was stopped, how long a load took) |

Structured single-line logs, `engine=`/`model=`/`request_id=` fields, safe for `journalctl` + grep.

## 8. systemd shape (Ubuntu 26.04)

Two viable shapes, and they are **not** interchangeable — this is decision Q2.

**A. Loader owns engine processes** (spawns children, kills them on swap/shutdown):
- one unit, `llm-loader.service`; simplest install; loader controls timing exactly.
- Needs `KillMode=mixed` (or `isolate`) so `systemctl stop` reaches the engine child, and the loader must
  handle `SIGTERM` → drain → stop engine → exit within `TimeoutStopSec`.
- Risk: an engine that survives its parent becomes an orphan holding 40 GB of pinned RAM. Mitigate with a
  dedicated cgroup (systemd already gives one) and a boot-time sweep that kills stray engine processes
  matching a config-provided pattern before binding 8123.

**B. Engines as templated units** — `llm-engine@strata.service`, `llm-engine@maya-deepseek.service`,
`llm-engine@maya-glm.service`, all `Type=oneshot`/`RemainAfterExit`, `Restart=no`, `Enabled=no`; the
loader calls `systemctl start/stop llm-engine@…` over the bus or CLI:
- systemd owns supervision, cgroups, `MemoryMax`, `Nice`, ROCm/CUDA env, and per-engine journald logs;
  crash recovery and `journalctl -u llm-engine@maya-deepseek` come free.
- Cost: needs a polkit rule or `sudoers` entry so the service user can start/stop those units; two more
  moving parts to install.

Recommendation: **B** for a machine where the engines are heavy, crash-prone, and need per-engine
resource limits; **A** if the goal is one installable artifact. I lean B, with A as the fallback if the
polkit/sudoers step turns out to be annoying on Ubuntu 26.04.

Either way: `WantedBy=multi-user.target`, `Restart=on-failure`, `EnvironmentFile=…`, bind 8123 only after
the config validates, and a `pre-start` check that no stray engine is holding memory.

## 9. Decisions

**Ratified 2026-10-28:**

1. **Port ownership** — the loader binds `127.0.0.1:8123`; engines move to reserved loopback ports
   (Strata 8124, Maya-deepseek 8125, Maya-glm 8126). Client base URLs never change.
2. **Lifecycle owner** — plan B: engines are systemd templated units
   (`llm-engine@strata`, `llm-engine@maya-deepseek`, `llm-engine@maya-glm`, `Enabled=no`, `Restart=no`)
   and the loader drives them with `systemctl`. systemd keeps the cgroups, `MemoryMax`, ROCm environment
   and per-engine journal logs; orphans and crashes are systemd's problem, not the loader's. The adapter
   trait's `start`/`stop` therefore mean "`systemctl start|stop llm-engine@<name>`", and `state` is read
   from `is-active`/`show` **plus** the engine's own health endpoint — a unit being `active` does not
   mean the model is loaded (especially for Strata, where the unit can be up and the model asleep).
   Requires a polkit rule or sudoers entry so the service user may control those units.
3. **Stack** — Node 22 + TypeScript, zero runtime dependencies, no build step. Verified on this box:
   `node file.ts` runs type-stripped TS, `fetch` is built in, `node:test` is available. Tests run as
   `node --test`.

**Still open:**
4. **Switch policy** — are the §6 defaults right, especially `idle_evict_s=600` and 503-after-120s?
5. **Maya granularity** — deepseek and glm as two mutually-exclusive engine instances of one Maya install
   (matches `maya-<model>.json` + "switching restarts Maya"), which is what I've assumed.
6. **Git host** — per the standing rule: Gitea (closed) or GitHub (open). This is infrastructure for your
   own box, so Gitea unless you intend to publish it.
7. **Host facts I could not verify here** — this sandbox is not the GPU box. I need the install paths and
   exact launch commands for Strata and Maya on the Ubuntu host, and confirmation of which control
   endpoints their installed builds actually expose. Note also that Maya lists Radeon PRO V620 as "not
   validated yet" on AMD, so its behaviour on your V620 pair may differ from its docs.

## 9b. Consequences of decision 2 (write these down before coding)

- The loader must not assume a unit's `active` state means a usable model. Two independent signals:
  unit state (process is up) and engine health (model is loaded). Strata in particular is designed to be
  up-and-asleep, so `active + unloaded` is a normal state and the adapter must handle it by calling
  `POST /load` rather than restarting the unit.
- Startup ordering: the loader binds 8123 only after its config validates. It never `enable`s engine units,
  so a reboot leaves nothing resident — the first request pays the load. That is intended; `pinned: true`
  is the opt-out.
- `systemctl stop` on an engine unit with a live request is a forced kill. The loader must drain first:
  for Strata prefer `POST /unload` (`409` while busy) and only fall back to stopping the unit; for Maya
  there is no unload hook, so the loader waits for its own in-flight request count to reach zero.
- Tests in this container cannot use systemd (`systemctl is-system-running` → `offline`). The adapter
  boundary makes that cheap: a stub `systemctl` on `PATH` plus the fake engines exercises the same code.

## 10. Build order (once §9 is answered)

1. **Fake-engine harness first.** Two stub HTTP servers that mimic Strata (sleeping/loaded states,
   `POST /unload` → 409 while busy, SSE) and Maya (start/stop only, slow warmup). Everything below is
   then testable without a GPU, in seconds.
2. **Front door + registry**: `/v1/models`, `/health`, config load and validation.
3. **Proxy core**: passthrough, SSE, abort propagation, retry-once. Test against the fakes.
4. **Scheduler + adapters**: FSM, exclusive lock, readiness polling, drain semantics.
5. **Policies**: idle eviction, switch budget, 503 + `Retry-After`, optional pinning.
6. **Real-engine bring-up** on the Ubuntu host, one engine at a time: Strata first (it has the richest
   control surface), then Maya-glm (smaller), then Maya-deepseek (slowest).
7. **systemd units** + boot-time stray-process sweep + `journalctl` ergonomics.
8. **Ops**: `/loader/switch` pre-warm, event log, optional Prometheus metrics.

Deliberately out of scope for v1: request routing by capability, multi-engine parallel serving,
Anthropic `/v1/messages` passthrough (both engines have it — a thin addition, but it isn't in the brief),
conversation-state preservation across a swap (an engine restart loses the prompt cache; a swap is
therefore expensive in *latency-to-first-token* terms, and the loader should surface that rather than
pretend it's free).
