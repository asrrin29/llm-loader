# Running Project Maya as a systemd service

This document records the options considered before the Maya engine units existed, and the
reasons for the choice made. Both Maya units now exist on the host and are managed by the
loader. Read [`deploy/README.md`](../deploy/README.md) for the current setup; where this
document and the units on the host disagree, the host is correct.

The situation it was written against: Strata ran as a system service; Maya ran at
`/mnt/ollama_storage/project-maya` (`maya.py`, `maya.sh`, `build-hip/MAYA-BUILD.json`)
and was started by hand.

## What `maya.sh` actually is

From upstream `maya.sh` [1]: it `cd`s to its own directory, ensures a Python 3.10+ venv exists inside
that folder (rebuilding a half-failed one), then `exec .venv/bin/python maya.py "$@"`. The first run
also checks the PC, compiles the engine, and **asks before downloading the model**.

That gives the service requirements:

1. **Setup must already be done.** A unit must never hit the interactive first-run path (venv creation,
   compile, "download the model?" prompt). Verify `.venv/bin/python`, `build-hip/`, and the model files
   exist before the unit is startable.
2. **`exec` matters.** `maya.sh` ends in `exec`, so the unit's main PID becomes the Python server and
   SIGTERM reaches it directly. No `KillMode=mixed` gymnastics needed, unlike Strata.
3. **`WorkingDirectory` is mandatory.** The script resolves paths relative to its own directory and
   `maya.py` almost certainly resolves `maya-<model>.json` and `build-hip/` relative to cwd.

## The topology fork (decide this first)

The probe shows everything running as `asrrin29` (uid 1000) from `/home/asrrin29` and
`/mnt/ollama_storage`, with GPU access via `/dev/dri` render nodes. That means the engines are
**not** root services today. Two coherent topologies:

### A. User services (`systemctl --user`) + linger — matches how you already run things
- `loginctl enable-linger asrrin29` makes the user's manager start at boot, so user services start
  without anyone logging in.
- The loader runs as a user service too, and **a user manager can start/stop its own sibling units with
  no polkit rule and no sudoers entry** — the whole permission question in PLAN.md §9 disappears.
- Inherits today's file ownership, venv paths, ROCm environment and `render`-group GPU access for free.
- Costs: the manager must be up before `systemctl --user` works, so boot-time start depends on linger;
  and controlling it from a root shell needs `XDG_RUNTIME_DIR=/run/user/1000 systemctl --user ...`.

### B. System services under a dedicated `llm` user — the conventional "server" shape
- `systemctl start llm-loader` behaves exactly as you described, at boot, no login or linger needed.
- Costs: `llm` must be given read/execute on `/home/asrrin29/Strata`, the venvs, `/mnt/ollama_storage`,
  **and** membership of the `render`/`video` groups for `/dev/dri`. Then a polkit rule or sudoers entry
  so the loader may control `llm-engine@*`. Chowning or ACL-ing a working install is where things break.

**Recommendation: A.** It matches the probe (everything already user-owned and user-run), it removes the
permission work entirely, and "start at boot, control with systemctl" is satisfied via linger. The only
real cost is the `XDG_RUNTIME_DIR` prefix when you drive it from a root shell — which I can hide behind
`systemctl --user` wrappers in `Makefile`/`scripts/`. If you would rather have a conventional root-level
service, that is decision B and the price is the ownership/group/polkit work.

## Unit granularity

The two Maya instances are the *same* program differing only in config file and port, so a **template**
unit fits them exactly. Strata already has its own working unit, so leave it alone. The loader's config
carries a `unit` field per engine, so mixed naming costs nothing.

| Engine | Unit | Notes |
|---|---|---|
| Strata | your existing unit, unchanged | loader just calls `systemctl start/stop <that unit>` |
| Maya / DeepSeek | `llm-engine@maya-ds4.service` | instance = the loader's engine name |
| Maya / GLM | `llm-engine@maya-glm.service` | once the config exists (see open question) |

### Draft template (user instance, Maya only)

`~/.config/systemd/user/llm-engine@.service`

```ini
# One unit per Maya instance: llm-engine@maya-ds4, llm-engine@maya-glm.
# Setup (venv, build-hip, model files) is expected to already exist; this unit must
# never hit maya.sh's interactive first-run path.
[Unit]
Description=Project Maya engine (%i)
After=network.target
# A failed load is not something to hammer: the box is out of RAM, not out of luck.
StartLimitBurst=2
StartLimitIntervalSec=600

[Service]
Type=simple
WorkingDirectory=/mnt/ollama_storage/project-maya
ExecStartPre=/mnt/ollama_storage/project-maya/scripts/maya-preflight %i
ExecStart=/usr/local/lib/llm-loader/engine-launch %i
EnvironmentFile=-%h/.config/llm-loader/engines/%i.env
# The engine is the unit; killing it must not leave a second server holding the GPUs.
KillMode=control-group
TimeoutStopSec=120
# Let the loader's SIGTERM drain in-flight requests before the kill.
TimeoutStopSig=TERM
Restart=no

[Install]
WantedBy=default.target
```

Notes on the parts that are load-bearing:

- **`ExecStartPre` preflight** is the guard against the interactive first-run path. It checks
  `.venv/bin/python`, `build-hip/MAYA-BUILD.json`, and that the referenced model files exist, and fails
  with a clear message instead of hanging on a prompt a service can never answer.
- **`Restart=no`** is deliberate. A restart-on-failure would fight the loader: the loader is the thing
  that decides when an engine may exist, and a systemd auto-restart would re-grab GPU memory the loader
  just released for the other engine. `StartLimitBurst` keeps a crash-loop from thrashing 60 GB.
- **`TimeoutStopSec=120`** because stopping a resident MoE cleanly takes time; the loader drains first,
  but the unit needs room for the engine's own teardown.
- **Per-instance env file** (`engines/%i.env`) holds the ROCm bits and the API key, out of the unit file
  and out of git: `HSA_OVERRIDE_GFX_VERSION`, `HIP_VISIBLE_DEVICES` if you ever pin a GPU per engine, and
  the loader's key. Values, not names, stay off GitHub.

> Neither `scripts/maya-preflight` nor `engine-launch` exists yet - they are proposed in this draft.
> Do not assume they are on disk.

### Why a launcher script instead of a long `ExecStart`

`engine-launch <instance>` reads the instance's env file and execs `maya.sh` with the right
`--config`/`--port`. One place for host-specific flags, `--help`-able by hand, and testable without
systemd. If you prefer everything visible in the unit, the alternative is one concrete unit per instance
with the flags inline — no worse, just duplicated.

**Confirm the exact Maya CLI flags on the host before writing the real ExecStart** — the probe will
capture `maya.py --help`. Do not trust the flags in the draft above.

## Things the probe told us to design around

- **Port 8080 is taken by something you do not own** (listening on `0.0.0.0:8080`, no process info as
  non-root). Maya's default port is therefore unusable; 8125/8126 stay correct, and Maya must be bound
  to `127.0.0.1` explicitly rather than inheriting a `0.0.0.0` default.
- **`--open` must not appear in any service unit.** Your running Strata command line includes `--open`,
  which opens a browser — harmless interactively, meaningless in a service and a possible failure source.
- **Strata spawns children** (`serve/server.py` → `engine/strata` and `engine/strata-vision`). Stopping
  the unit must take the whole cgroup down, and the loader must not treat "the python parent exited" as
  "memory released". Readiness and release are both confirmed via `/health` plus `MemAvailable`.
- **Memory gate must be per engine.** With Strata resident, `MemAvailable` is ~7.7 GB of 64.5 GB. Starting
  Maya without a full Strata stop is not slow, it is impossible. The loader needs `required_mem_mb` per
  engine and must poll for reclaim after stopping, not sleep a fixed time.
- **`systemctl is-system-running` returns `degraded`** on this box (some unit is failing) — still a fully
  usable manager. Fixed in `probe-host.sh`, which had wrongly skipped the units section because of it.

## Open question raised by the probe

Maya's config files on the host are `maya-ds4-hip.json` and `maya-maya-s-v2-iq2_xxs-hip.json`.
There is **no GLM-5.3-Flash config** in the searched paths, and no Maya process was running. So the
"GLM-5.3-flash via Maya" engine may be a config that lives elsewhere, one that is created by
`setup.sh --model <id>` on first use, or GLM may now be served through Strata instead. This needs your
answer before the model list and the second Maya unit can be written.

---
[1] `maya.sh` from `mw00/project-maya` (fetched 2026-10-28): venv bootstrap, then
`exec .venv/bin/python maya.py "$@"`.
