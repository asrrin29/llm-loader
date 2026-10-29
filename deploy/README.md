# Deploying llm-loader

Topology B from PLAN.md: the loader is one system service; the engines stay as their
own system units (`strata.service`, `maya-glm.service`, `maya-ds4.service`) and the
loader controls them with `systemctl`. systemd keeps the cgroups, the ROCm
environment and the per-unit journal, and stopping the loader can never kill an
engine mid-generation because the engines are not in the loader's cgroup.

Everything below runs on the GPU host as a user with sudo. Paths assume the tree is
installed at `/opt/llm-loader`; change `WorkingDirectory`/`ExecStart` and
`Documentation` together if you install elsewhere.

The concrete values throughout - `asrrin29` as the service user, the unit names, the
memory figures, the paths under `/mnt` - are from **one specific AMD ROCm box**
(`tbr-llm02`) that this was deployed onto, not defaults to copy blindly. Where a value
is host-specific it is marked, and `tools/probe-host.sh` exists to replace the guess
with a measurement. The procedure itself is not host-specific.

## What is in this directory

| File | Installs to | Status |
|---|---|---|
| `systemd/llm-loader.service` | `/etc/systemd/system/llm-loader.service` | the loader's own unit |
| `sudoers.d/llm-loader` | `/etc/sudoers.d/llm-loader` | the grant |
| `systemd/maya-ds4.service` | reference only | draft, predates the units you created on the host |
| `systemd/llm-engine@.service` | not installed | superseded template, kept for reference |
| `systemd/llm-loader.sudoers` | not installed | superseded grant; see the stub for why it was wrong |

The engine units on tbr-llm02 are authoritative - `strata.service`, `maya-glm.service`
and `maya-ds4.service` already exist there, with engine flags living in each engine's
own JSON. Do not install the drafts in this directory over them.

## 0. Check the host first

```sh
bash tools/probe-host.sh > /tmp/host-probe.txt   # node, ports, units, MemAvailable, engine configs

# Whether .ts loads is the single most important fact about this host, and the probe
# above already answers it for every node binary it can find.
node -v
```

The loader's entrypoint is TypeScript, so the fact that matters about a host is whether
its Node can load a `.ts` file, and with what flag. **A version number does not answer
that.** Type stripping arrived in 22.6 behind `--experimental-strip-types` and was later
enabled by default, but *which* builds have it on depends on how the build was configured:
two binaries reporting the same version can disagree.

This host is the proof. `/usr/bin/node` at **v22.22.1 refuses a bare `.ts` file**, while a
v22.23.3 elsewhere in the same project line accepts one unflagged. A launcher that inferred
the flag from the version got this wrong, the unit died with `ERR_UNKNOWN_FILE_EXTENSION`,
and the test suite stayed green because it ran on an interpreter that happened to support
it. Ask the interpreter instead:

```sh
printf 'const n: number = 1\n' > /tmp/p.ts
node /tmp/p.ts >/dev/null 2>&1 && echo "loads .ts unflagged"
node --experimental-strip-types /tmp/p.ts >/dev/null 2>&1 && echo "needs the flag"
node -e 'console.log(process.features.typescript)'   # informational only, not decisive
```

`bin/llm-loader` does exactly this at start-up, for the interpreter it is about to use, and
logs `interpreter <path> (<version>), mode=<none|flag|unsupported>` before exec'ing. An
interpreter that cannot load `.ts` at all exits with a journal line naming it rather than a
cryptic extension error.

```sh
# The loader only works if the unit names in loader.jsonc match units that exist.
systemctl list-unit-files 'strata.service' 'maya-glm.service' 'maya-ds4.service'
systemctl show maya-ds4.service -p LoadState,UnitFileState,MainPID
```

Expect `LoadState=loaded` and `UnitFileState=disabled` for the two maya units - they
must **not** be enabled, or they start at boot on their own and take the RAM the
loader is meant to hand back to Strata. Strata is the one unit that is enabled.

Any value in `loader.example.jsonc` marked `TODO-HOST` must be replaced with what
that probe actually reports. Do not ship the placeholders.

## 1. Install the tree

```sh
sudo mkdir -p /opt/llm-loader /etc/llm-loader
# --delete is deliberate: a stale src/*.ts left in the install tree keeps running
# after a deploy that removed it upstream. It also means anything you place by
# hand inside /opt/llm-loader is removed on the next deploy - do not put the
# config, or a symlink to it, there. The config belongs in /etc/llm-loader.
sudo rsync -a --delete --exclude '.agent' --exclude 'node_modules' ./ /opt/llm-loader/
ls -l /opt/llm-loader/bin/llm-loader    # MUST be -rwxr-xr-x - see below
node --version          # >= 22.6 to run at all; probe-host.sh gives the real answer
```

Check that exec bit before anything else. If it is missing, bash, `sudo` and systemd all
fail with the same unhelpful `Permission denied`, and it looks like a Node or sandboxing
problem when it is a file mode:

```
-bash: /opt/llm-loader/bin/llm-loader: Permission denied
sudo: cannot execute '/opt/llm-loader/bin/llm-loader': Permission denied (os error 13)
llm-loader.service: Command /opt/llm-loader/bin/llm-loader is not executable: Permission denied
```

The repository tracks the file as mode `100755`, and `test/launcher.test.ts` execs the shim
directly (`spawnSync`), so a missing bit in the repo fails the suite. That is why this failure
can only come from a transfer that did not preserve modes. `rsync -a` preserves it; a plain
copy, an sftp/editor upload, or a tar extract without `-p` does not. Fix it in place:
`sudo chmod 755 /opt/llm-loader/bin/llm-loader`.

To tell a missing exec bit from a `noexec` mount, run the shim through the interpreter, which
succeeds either way:

```sh
sh /opt/llm-loader/bin/llm-loader /etc/llm-loader/loader.jsonc --log-level debug
findmnt -T /opt -o TARGET,FSTYPE,OPTIONS
```

If `sh ...` works but direct execution does not, the bit is missing. If neither works and
`findmnt` shows `noexec`, `/opt` is mounted that way - move the tree to `/usr/local/lib/llm-loader`
and update `WorkingDirectory`/`ExecStart`.

No `npm install` and no build step: zero runtime dependencies. `bin/llm-loader` is a
small POSIX sh launcher that probes the interpreter it is about to use and adds
`--experimental-strip-types` only if that interpreter needs it. It exists so the systemd
unit cannot be wrong about the host's Node - and so an interpreter that cannot load `.ts`
fails in the journal with a message naming it, rather than as `ERR_UNKNOWN_FILE_EXTENSION`.

## 2. Secrets and config

Engine API keys are read from the environment, never stored in the config file.

```sh
sudo install -m 600 /dev/null /etc/llm-loader/env
sudoedit /etc/llm-loader/env        # LOADER_STRATA_API_KEY=...  LOADER_MAYA_API_KEY=...
sudo install -m 640 -g asrrin29 loader.example.jsonc /etc/llm-loader/loader.jsonc
sudoedit /etc/llm-loader/loader.jsonc
```

The `-g` is not cosmetic. The service runs as `User=asrrin29`, and a root-owned `640` file
is unreadable to it - the loader then dies at startup with `cannot read /etc/llm-loader/loader.jsonc`
and the unit looks broken in a way that has nothing to do with the config's contents. The
config holds no secrets (keys come from the environment), so group-readability costs nothing.
`/etc/llm-loader/env` is the one file that stays root-only `600`: it is read by systemd,
which runs as root, and never by the loader process.

If you already installed it without `-g`, repair it in place rather than re-running `install`
from the example - that would overwrite your edits:

```sh
sudo chgrp asrrin29 /etc/llm-loader/loader.jsonc
```

Then confirm no placeholders survived the edit. They parse as ordinary strings, so the loader
starts happily with a fake log path and a wrong port and fails later, far from the cause.

Check for placeholders in a **value** position, not for the string anywhere: the comments
that explain each field say `TODO-HOST` themselves, and they survive a copy, so a bare
grep always matches and tells you nothing.

```sh
grep -nE ':[[:space:]]*"[^"]*TODO-HOST' /etc/llm-loader/loader.jsonc   # must print nothing
```

Also confirm no key appears twice in one block. JSON keeps the last value and reports
nothing, so an earlier one is discarded silently - and this project's own example config
had exactly that, a real log path overwritten by a placeholder written below it. The
loader now rejects such a config at startup and names the line; to see it before starting:

```sh
/opt/llm-loader/bin/llm-loader /etc/llm-loader/loader.jsonc --log-level debug
```

That foreground run is the check that catches everything else too: an unreadable config,
a bad port, a missing memory floor. It exits before binding the port.

Use `bin/llm-loader` for every manual run, not `node src/index.ts` - the two are not
the same command on a host whose Node needs the flag.

`--log-level debug` on the foreground run is deliberate: it prints the engine
probes, so you can see which engine the loader adopted as resident before it ever
owns the port.

Port handover: clients keep using **8123**. Strata must move to 8124 in
`strata-iq3_s.json` before the loader binds 8123, or the first start fails with
`EADDRINUSE`.

### Memory floors

`policy.required_mem_mb` is the MemAvailable an engine must have before the loader
will start it. It is the setting that decides whether a swap between engines
succeeds, and it is the one most likely to be incomplete after a copy of the
example config, because an engine that is **missing** from the map is treated as
needing 0 MB - the loader then starts it against memory the outgoing engine has
not released yet, and the failure appears as the new engine dying during startup
rather than as a loader error.

Check the live config:

```sh
python3 tools/set-memory-floors.py /etc/llm-loader/loader.jsonc --dry-run
```

It lists what is set, adds nothing without `--dry-run`, and inserts only engines
that are missing - it does not rewrite the block, so the comments explaining where
the numbers came from survive. The loader also warns at startup naming any engine
with no floor, so this is visible in the journal without running anything.

To replace the defaults with measured values, load one engine alone and read what
it actually costs:

```sh
grep MemAvailable /proc/meminfo        # before loading
# ... load the model, then:
grep MemAvailable /proc/meminfo        # after
python3 tools/set-memory-floors.py /etc/llm-loader/loader.jsonc --set maya-glm=<MemTotal-minus-that>
```

A floor above MemTotal can never be satisfied, so every **swap** to that engine is
refused after `reclaim_timeout_s`. Erring high is the safer mistake: a 503 that
names memory beats an OOM-kill.

One asymmetry to know when reading a failure: the floor is checked while stopping
the outgoing engine, because that is the moment memory is being freed. With
nothing resident there is nothing to reclaim, so no floor check happens and an
over-high floor shows up as `not ready after <ready_timeout_s>` instead of a
clean refusal. Same misconfiguration, two different errors - the swap case is the
one that names memory.

## 3. Sudoers grant

The loader runs unprivileged as `asrrin29` and raises itself per call with
`sudo -n systemctl ...`. Chosen over polkit because it is one inspectable file and
needs no session bus - a system service has no login session, which is exactly the
case polkit handles worst.

```sh
sudo visudo -cf deploy/sudoers.d/llm-loader          # syntax check, never skip
sudo install -m 0440 deploy/sudoers.d/llm-loader /etc/sudoers.d/llm-loader
```

The grant is verb-and-unit specific (`start`/`stop` for the three named units, no
`NOPASSWD:ALL`, no wildcards). Two details that break silently if changed:

* The loader always passes `--no-pager`, so it is part of the sudoers pattern. A
  line written as `systemctl start strata.service` will not match, and every engine
  start fails with "sudo: a password is required".
* Reads (`systemctl show`) are **not** elevated - any user can query unit state -
  which is what lets this file stay wildcard-free.

Verify as the service user, not as root:

```sh
sudo -l -U asrrin29                                   # prints exactly the permitted commands
sudo -u asrrin29 systemctl --no-pager show strata.service --property=ActiveState
```

The second command has **no inner `sudo`** on purpose: reads are not elevated, so
this is the real code path. If you add `sudo` to it, it will fail with "a password
is required" - not because the grant is broken, but because `show` is deliberately
not in it. To confirm a mutating verb end to end, run
`sudo -u asrrin29 sudo -n systemctl --no-pager start maya-glm.service` only when you
are ready to pay for a real model load, then stop it again.

## 4. The service

```sh
sudo install -m 644 deploy/systemd/llm-loader.service /etc/systemd/system/llm-loader.service
sudo systemd-analyze verify /etc/systemd/system/llm-loader.service   # expect no errors
sudo systemctl daemon-reload
sudo systemctl enable --now llm-loader
```

`systemd-analyze verify` is not decoration - it is what caught `StartLimitIntervalSec`
sitting in `[Service]`, where systemd ignores it and the crash-loop cap does nothing.

Watch it come up:

```sh
journalctl -u llm-loader -f
curl -s localhost:8123/health | jq
curl -s localhost:8123/loader/state | jq
```

## 5. Smoke test

```sh
curl -s localhost:8123/v1/models | jq '.data[].id'
curl -s localhost:8123/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"<a cold model>","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

The second call is the one that matters: it should sit in `warming`, emit SSE
comment lines while the engine loads, then answer. A cold DeepSeek-class load takes
minutes; that is expected, and `max_wait_s: 0` means the request waits for it
rather than returning 503. Judge it by the journal, not by how long `curl` hangs.

### Verifying a swap between engines

The order of the journal lines is the whole test. `stopping` must come **before**
`starting`:

```sh
journalctl -u llm-loader -f
```

```
msg="engine already resident at startup" engine=strata model=...   # boot-loaded engine adopted
msg="stopping engine" engine=strata reason="swap to <model>" inFlight=0
msg="engine ready" engine=maya-glm ms=...
```

Confirm what the loader believes, including the memory numbers it compares when it
decides whether a swap may proceed:

```sh
curl -s localhost:8123/loader/state | jq '{resident, memory, engines: [.engines[] | {name, state, memoryFloorMb}]}'
```

And at the unit level, which needs no elevation:

```sh
systemctl is-active strata.service maya-glm.service maya-ds4.service
```

Reading a failure: the error names whichever engine is *failing to start*, which is
not necessarily the one at fault. A unit left in `failed` after `StartLimitBurst`
attempts will not start again until the counter is cleared - a real trap when
retesting after fixing a config:

```sh
systemctl reset-failed maya-glm.service maya-ds4.service
```

Then the dashboard passthrough: `http://<host>:8123/` serves the resident engine's
UI. Which UI you see depends on which engine holds the GPUs, by design.

The loader's **own** status page is `http://<host>:8123/loader/status` — engine bays,
available memory, models, and the decisions behind recent starts and evictions. It has a
permanent address precisely because `/` does not: when an engine is resident `/` belongs to
that engine. `/loader/*` needs no API key.

If you set `listen.api_key` and want the engine dashboard in a browser, the browser cannot
send a `Bearer` header, so it will be refused at `/`. It will then show a login prompt —
paste the key into either field. That is HTTP Basic, which the loader accepts alongside
Bearer for exactly this case.

## Rolling back

```sh
sudo systemctl disable --now llm-loader
```

The engines are independent units, so disabling the loader leaves strata running and
nothing is orphaned. To restore the pre-loader setup, put port 8123 back in
`strata-iq3_s.json` and restart `strata.service`.

## Logs

```sh
journalctl -u llm-loader              # the loader (SyslogIdentifier=llm-loader)
journalctl -u strata -u maya-ds4      # engines, via systemd
tail -f ~/Strata/strata-iq3_s.log     # engine's own log file
```

On a failed start the loader attaches an engine log to the error it returns. Where
it reads that log from depends on `log_path`:

- **`log_path: null` (the default for the Maya engines)** - the journal,
  `journalctl -u <unit> -n 20`. An engine the loader starts with systemctl has
  its output there already, filtered to the right unit, with no path to mistype.
- **`log_path: "/abs/path"`** - that file, because some engines (Strata) write a
  fuller log to their own file than the journal carries. If the file cannot be
  read, the loader says so *and* still returns the journal, since the engine's
  actual failure is usually still in it.

A leading `~` is expanded to the service user's home. It is expanded because a
config value is not a shell word and Node does not expand `~` - `readFile("~/x")`
looks for a directory literally named `~`. `$HOME` is set for the service because
`User=` implies `SetLoginEnvironment=` (systemd.exec; default true), so it does
resolve under systemd - an absolute path is still clearer.

Two failure modes worth recognising in that output:

- `(no journal entries for <unit>)` can mean the unit never logged, *or* that the
  service user cannot read the journal. The system journal is group-readable, not
  world-readable, and the loader runs as an unprivileged user. `journalctl` says
  which it is on stderr and the loader passes that through. If it is permissions:
  `sudo usermod -aG adm asrrin29`, then restart the service - group membership is
  fixed at exec, so a running process will not pick it up.
- A config file with the same key twice is now rejected at startup, naming the
  line. JSON keeps only the last value and reports nothing, so an earlier one is
  discarded silently: this project's own example config had `log_path` twice in
  one engine block, and the working path lost to a placeholder written below it.
