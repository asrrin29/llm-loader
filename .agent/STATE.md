# STATE - llm-loader

## Objective
A single OpenAI-compatible front door on 127.0.0.1:8123 that advertises every configured model and
owns the lifecycle of the local inference engines behind it (Strata -> qwen3.8-flash-next-iq3_s;
Project-Maya -> deepseek-v4.1-flash or glm-5.3-flash), starting/stopping one engine at a time based on
which model an API call names. Done means: clients change nothing but the base URL (which stays 8123),
`/v1/models` lists all configured models, calling a cold model brings its engine up and proxies the
request (including SSE streaming), calling a model on the other engine swaps cleanly, idle engines are
evicted, and the whole thing runs as a systemd service on Ubuntu 26.04 that starts at boot and is
controlled with systemctl.

## Phase
phase: 4
name: deployed and running on the host; bugs found there are fixed and covered; docs brought in line
status: active

Note: this line has been stale twice - once saying "awaiting host probe" long after the
probe ran, once saying "NOT yet deployed" after the first deploy. If a line here
contradicts the tree or the running service, trust the tree and correct the line.
Test counts are deliberately not written here: they went stale the day they were recorded.

## Next Best Action
- the maya buttons are STILL unexplained and are a separate issue from the crash: after the user redeploys, run journalctl -u llm-loader | grep 'controls not added' while loading maya. If the reason is a 3xx with an absolute Location, following redirects is a decision to put to the user, not make silently
## Decisions
- 2026-10-28 - **Web UI passthrough: `/` passes through to the resident engine's dashboard; if nothing is
  resident it serves the loader's status page** - chosen by the user. Non-`/v1` traffic is root-passthrough to
  the resident engine with `Host` + `Origin`/`Referer` rewritten to the upstream origin. Prefix mounting
  rejected (absolute asset refs break it; base-path support unverified in both engines). `/v1/*` stays
  model-routed; `/v1/models`, `/health`, `/loader/*` are the loader's. Accepted: the dashboard you see belongs
  to whichever engine holds the GPUs (never swap 60 GB to render a page), and WebSocket proxying is a separate
  component (fetch cannot proxy `upgrade`). See PLAN.md 5b.
- 2026-10-28 - **Topology B: SYSTEM units, `User=asrrin29`** - settled by the user's existing
  `strata.service` (system unit, `WantedBy=multi-user.target`, `Restart=on-failure`). My earlier
  user-services recommendation is WITHDRAWN: follow the existing practice. Consequence: the loader needs a
  sudoers grant to control engine units (deploy/sudoers.d/llm-loader, verb+unit specific, no
  NOPASSWD:ALL). Consequence 2: use CONCRETE per-engine units (`maya-ds4.service`) rather than the
  `llm-engine@.service` template, because the engine's own config JSON already carries exe/args/port/env.
- 2026-10-28 - **Engine flags/env/ports live in each engine's config JSON, not in unit files** - verified
  from `strata-iq3_s.json`: `exe`, `args[]`, `cwd`, `port`, `backend`, `gpu[]`, `env{}`, `log`, `api_key`,
  `sampling{}`, `idle_unload_s`. So a unit is just `ExecStart=<launcher script>`; the loader never
  duplicates engine flags. If Maya's config supports the same shape, its unit needs no EnvironmentFile.
- 2026-10-28 - **Strata is the pinned "home" engine; guests are transient** - chosen by the user. The
  loader starts the home engine at boot and restores it eagerly when a guest goes idle, rather than
  leaving memory free. `guest_idle_evict_s=600`; `home_engine: null` disables pinning. Consequence
  accepted: a swap away from Qwen costs warm-up in both directions (its prompt cache is lost going out
  and paid for again coming back) - the right trade for a daily driver.
- 2026-10-28 - **Cold requests wait indefinitely** (`max_wait_s: 0`) - chosen by the user for client
  simplicity. Mitigations still built in: SSE keepalive comment lines every 15 s during warm-up (legal
  SSE, ignored by OpenAI parsers) so client idle timeouts do not fire, plus a per-engine
  `ready_timeout_s` ceiling (600/900/1800 s) so a dead engine errors instead of hanging forever. A
  non-zero `max_wait_s` stays available for clients that need a bounded call.
- 2026-10-28 - **GitHub for the repo** (open source) - chosen by the user; overrides the usual
  closed-source default because this is shareable tooling. README will note the engines are third-party
  MIT projects. `gh` is absent here; ~/.git-credentials has a github.com entry, so HTTPS push works but
  repo creation needs the API or the user.
- 2026-10-29 - **Host stays GitHub, but the repo is PRIVATE for now** (asrrin29/llm-loader). Verified
  private via GitHub's public-repo list, not inferred. Do NOT flip it public without asking: it holds
  host-specific identifiers that are fine privately and are a different decision in public -
  `tbr-llm02` (~26), `asrrin29` (~25, mostly in deploy/unit files where the name IS the config),
  `/mnt/ollama_storage` (14), hardware model strings, and `Prime Time IT` in LICENSE (which is the
  copyright holder, so it is intentional). No secrets anywhere in history including deleted content -
  the live Strata api_key was redacted before the probe file was ever committed, and the probe output
  itself is gitignored (`*probe*.txt`). Scrubbing for public would mean genericising the unit files,
  which is a real edit with real consequences, not a find-and-replace.
- 2026-10-28 - **Loader binds 8123; engines move to reserved loopback ports** (Strata 8124,
  Maya-deepseek 8125, Maya-glm 8126) - chosen by the user so client base URLs never change. Both
  engines take a `--port` flag. Consequence accepted: engines' own dashboard/API addresses change.
- 2026-10-28 - **Engines are systemd templated units; the loader drives them with systemctl**
  (`llm-engine@strata`, `llm-engine@maya-deepseek`, `llm-engine@maya-glm`, all `Enabled=no`,
  `Restart=no`) - chosen by the user. systemd keeps cgroups, MemoryMax, ROCm env and per-engine journal
  logs; orphans/crashes are systemd's problem, not the loader's. Cost: a polkit rule or sudoers entry so
  the service user can start/stop those units (T10).
- 2026-10-28 - **Node 22 + TypeScript, zero runtime dependencies, no build step** - chosen by the user.
  Verified on this box: `node file.ts` runs type-stripped TS directly, `fetch` is built in, `node:test`
  is available. Matches the user's other local tooling.
- 2026-10-28 - Adapter-per-engine, not a shared engine abstraction - because Strata exposes in-server
  model load/unload (`POST /load`, `POST /unload`, `/v1/load`, `/v1/unload`, `is_sleeping`, model listed
  as `unloaded` in `/v1/models`) while Maya's documented control is process-level (`./maya.sh`,
  per-model `maya-<model>.json`, switching models restarts Maya). Narrow common trait:
  start / stop / waitReady / state / upstreamModel.
- 2026-10-28 - Loader owns the exclusive-engine scheduler - because Strata pins nearly all free RAM
  (Maya the same: "all but about 6 GB"), so two engines cannot be resident together; exclusivity must be
  enforced in one place. A swap waits for memory to be genuinely reclaimed (MemAvailable floor) before
  starting the next engine, or a 340 GB load fails outright.
- 2026-10-28 - Loader advertises its own model list, never the engine's - Strata documents that the
  `model` field is not matched ("one server serves one model"), so aliases must be the loader's.
- 2026-10-28 - Proxy is byte passthrough, never JSON re-serialization - preserves SSE, tool-call
  streaming and token counts exactly; client disconnect aborts upstream; one transparent retry if the
  engine died mid-request.

## Known Good
- Verified in this sandbox: node v22.23.3 runs `.ts` with no build step; `fetch` present (undici 6.28.1);
  npm 10.9.9; python3 3.12.13; git 2.47.3; systemd 257. No bun/deno/go/rust.
- Strata docs (Niko1221/Strata docs/DETAILS.md, fetched 2026-10-28): `/health`, `/v1/models`, `/props`
  (`is_sleeping`), `/status`, `/slots`, `POST /load`, `POST /unload` (409 while a request runs, `?wait=1`),
  `/v1/load` + `/v1/unload` aliases, `lazy_load`, `idle_unload_s`, `min_free_vram_mib`, `before_load`,
  `aliases`, `--port`, `api_key`/`host`. Metadata endpoints never load/unload. Engine log `strata-<model>.log`.
- Project-Maya docs (mw00/project-maya README, fetched 2026-10-28): OpenAI API `:8080/v1`, Anthropic
  `/v1/messages`, `./maya.sh`, `setup.sh --model <id>`, per-model `maya-<model>.json`, `--port`,
  `--host 0.0.0.0 --api-key`, Models tab switch restarts the engine, log `maya-<model>.log`. AMD path
  experimental; Radeon PRO V620 listed as "not validated yet" (docs/AMD_MAYA.md).
- `tools/probe-host.sh` written and syntax-checked; runs correctly in this container (no GPU, no
  engines, systemd offline). Read-only, prints no secrets. It captures: OS/systemd, /dev/kfd + ROCm,
  MemAvailable + cgroup limit, listening ports, engine install paths, port/api_key lines in
  strata-*.json and maya-*.json, existing units, live probes of /health /v1/models /props /status on
  8123-8126 and 8080, and the real /proc/<pid>/cmdline + cwd of any running engine.
- `loader.example.jsonc` drafted: listen / policy / engines / models / aliases. Every host-specific value
  is marked TODO-HOST rather than guessed. Git identity is set (Prime Time IT / admin@primetimeitmi.com).
- **Host probe (tbr-llm02, 2026-10-28) - the hardware assumption above is now VERIFIED:** Ubuntu 26.04.1,
  systemd 259 (manager `degraded`, still usable), 2x V620 (Navi 21 DID 0x73a1), /dev/kfd + 2 render nodes,
  ROCm at /opt/rocm, Xeon W-2133, MemTotal 64.5 GB. Everything runs as asrrin29 (uid 1000).
- **MemAvailable is only ~7.7 GB with Strata resident** -> engines cannot co-exist even briefly. Flat
  `memory_floor_mb` replaced by per-engine `required_mem_mb` + `reclaim_timeout_s` in the config; a swap
  must stop the old engine and poll for reclaim, never sleep a fixed interval.
- Strata live on 8123: `GET /health` needs **no api_key** and returns `{status, loaded, model,
  max_context:262144, service:"strata"}` -> readiness needs no secret. `/v1/models` `/props` `/status`
  return 401 without a key. Config `~/Strata/strata-iq3_s.json`: port 8123, api_key set (redacted in the
  probe file), `idle_unload_s: 0` -> the loader owns eviction, nothing evicts engine-side.
- Strata serve cmdline (from /proc): `.venv/bin/python serve/server.py --engine strata --config
  strata-iq3_s.json --port 8123 --open`, cwd ~/Strata; it spawns `engine/strata` + `engine/strata-vision`
  children, so stopping must take the whole cgroup and "parent exited" != memory released. `--open` must
  never appear in a service unit.
- Maya at `/mnt/ollama_storage/project-maya` (maya.py, maya.sh, build-hip/MAYA-BUILD.json) with configs
  `maya-ds4-hip.json` + `maya-maya-s-v2-iq2_xxs-hip.json`; no Maya process running. **Port 8080 is held by
  a service this user does not own** -> Maya binds 127.0.0.1 on 8125/8126 explicitly.
- `maya.sh` (upstream, fetched): cds to its own dir, bootstraps a Python 3.10+ venv in-tree, then
  `exec .venv/bin/python maya.py "$@"` -> Type=simple is right, SIGTERM reaches the server directly,
  WorkingDirectory is mandatory, and a unit must never hit the interactive first-run path (hence an
  ExecStartPre preflight). Options doc: docs/maya-as-a-service.md.
- Prior related project on this box: /home/user/rdna2-llama-cpp-localai. Its examples/qwen38-flash-next.yaml
  records a 33-shard load exceeding LocalAI's ~40 s readiness window (exitCode=120), needing 140 x 5 s
  attempts. Readiness budgets must be generous, not clever.

## Unknowns / Risks
- **`Restart=on-failure` on `strata.service` vs the loader's exclusive-engine rule.** Fine while Strata is
  the pinned home engine. But if Strata crash-loops while the loader has swapped to Maya, systemd will
  restart it and fight for RAM the loader just freed. Options: accept (home engine should always return),
  or set `Restart=no` and let the loader own it. Unresolved.
- **Does `setup.sh` open a browser?** The live Strata cmdline had `--open`, but the unit's ExecStart is
  bare `setup.sh` - so setup.sh adds it. Works today, but xdg-open under a service is a possible stall.
  Needs a look at setup.sh.
- **Strata's port must move 8123 -> 8124** in `strata-iq3_s.json` when the loader takes 8123. Required
  host edit, not yet done.
- **Strata logs to a file, not the journal** (`"log": ~/Strata/strata-iq3_s.log`). The loader must tail
  that on engine failure; `journalctl -u strata` only shows setup.sh stdout. Config carries `log_path`.
- **No GLM config on the host (T19):** probe found only `maya-ds4-hip.json` and
  `maya-maya-s-v2-iq2_xxs-hip.json`. GLM-5.3-flash is unconfirmed - made by `setup.sh --model` on first
  use, stored elsewhere, or now served through Strata. Blocks the model list and the second Maya unit.
- Strata's existing unit file not supplied yet (T18); it carries the env vars + engine flags. Use its real
  unit name in config rather than inventing `llm-engine@strata`.
- `required_mem_mb` values are estimates, not measurements. Ground truth = MemAvailable before/after a
  real load on the host.
- `maya.py` CLI flags unconfirmed (no `--help` captured, no Maya process to inspect). Do not trust the
  flags in the draft unit.
- Whether Maya on the V620 pair supports in-server unload at all, or only process restart.
- Whether deepseek vs glm should be two engine instances of one Maya install (assumed yes, matches
  `maya-<model>.json` + "switching restarts Maya") - needs confirmation (T11).
- Home-engine restore behaviour when a guest is evicted: "eagerly restore home" is my reading of the
  choice, not a stated one. If the user would rather the loader leave memory free after a guest, set
  `restore_home: eager|lazy` accordingly.
- polkit vs sudoers for letting the service user control `llm-engine@*` units - moot if T17 picks user
  services (a user manager controls its own sibling units); real if it picks system services.

## Resume Protocol
see .agent/PLAYBOOK.md
