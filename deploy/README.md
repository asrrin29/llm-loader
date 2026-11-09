# Deploying llm-loader

llm-loader runs as one system service. The engines keep their own system units
(`strata.service`, `maya-glm.service`, `maya-ds4.service`), and llm-loader controls them
with `systemctl`. This arrangement is called "topology B" in [`PLAN.md`](../PLAN.md).

systemd keeps each engine's control group, its ROCm environment, and its own journal. The
engines are not in llm-loader's control group, so stopping llm-loader cannot stop an
engine in the middle of generating a response.

Every command here runs on the GPU host, as a user with sudo. Paths assume the tree is
installed at `/opt/llm-loader`. If you install it elsewhere, change `WorkingDirectory`,
`ExecStart`, and `Documentation` together.

The specific values in this document — the service user `asrrin29`, the unit names, the
memory figures, and the paths under `/mnt` — come from one AMD ROCm host named
`tbr-llm02`. They are not defaults. The steps are the same on any host; the values are
not. Use `tools/probe-host.sh` to collect your own.

## What is in this directory

| File | Installs to | Status |
|---|---|---|
| `systemd/llm-loader.service` | `/etc/systemd/system/llm-loader.service` | the service unit |
| `sudoers.d/llm-loader` | `/etc/sudoers.d/llm-loader` | the sudo grant |
| `systemd/maya-ds4.service` | not installed | example only; write your own from the unit on the host |
| `systemd/llm-engine@.service` | not installed | the templated alternative; a concrete unit per engine is the usual choice |

The engine units on the host are the ones to use. Each engine's flags live in that
engine's own JSON file, not in the unit. Do not install the examples in this directory
over units that already work.

## 0. Check the host first

```sh
bash tools/probe-host.sh > /tmp/host-probe.txt
```

The probe reports the Node versions present, ports in use, systemd units, memory, and
engine configuration. Keep the output out of git; `.gitignore` excludes `*probe*.txt`
because it describes one machine.

The most important fact about a host is whether its Node can run a `.ts` file, and which
flag it needs. A version number does not tell you. Type stripping was added in 22.6 behind
`--experimental-strip-types` and is enabled by default in later builds, but whether a build
enables it depends on how it was compiled. Two binaries with close version numbers can
behave differently: on the host described above, `/usr/bin/node` at v22.22.1 refuses a bare
`.ts` file, while v22.23.3 accepts one without a flag.

Test the interpreter instead of reading its version:

```sh
printf 'const n: number = 1\n' > /tmp/p.ts
node /tmp/p.ts >/dev/null 2>&1 && echo "loads .ts unflagged"
node --experimental-strip-types /tmp/p.ts >/dev/null 2>&1 && echo "needs the flag"
node -e 'console.log(process.features.typescript)'   # informational, not decisive
```

`bin/llm-loader` performs this test on the interpreter it is about to use. It logs
`interpreter <path> (<version>), mode=<none|flag|unsupported>` before starting the process.
An interpreter that cannot run `.ts` at all produces a journal line naming it, instead of
`ERR_UNKNOWN_FILE_EXTENSION`.

Confirm the units in the config exist:

```sh
systemctl list-unit-files 'strata.service' 'maya-glm.service' 'maya-ds4.service'
systemctl show maya-ds4.service -p LoadState,UnitFileState,MainPID
```

For the two Maya units, expect `LoadState=loaded` and `UnitFileState=disabled`. They must
not be enabled. An enabled engine unit starts at boot, takes the memory, and the
home engine cannot load. Strata is the one unit that is enabled, because it is the home
engine.

Replace every value in `loader.example.jsonc` marked `TODO-HOST` with what the probe
reports.

## 1. Install the tree

```sh
sudo mkdir -p /opt/llm-loader /etc/llm-loader
sudo rsync -a --delete --exclude '.agent' --exclude 'node_modules' ./ /opt/llm-loader/
ls -l /opt/llm-loader/bin/llm-loader    # must be -rwxr-xr-x
node --version                          # 22.6 or newer; probe-host.sh gives the real answer
```

`--delete` removes files that no longer belong to a version. A `src/*.ts` left behind by an
older deploy keeps running. The same flag removes anything you place by hand inside
`/opt/llm-loader`, so do not put the config, or a link to it, there. The config belongs in
`/etc/llm-loader`.

Check the executable bit before anything else. When it is missing, bash, `sudo`, and
systemd each report `Permission denied`, which looks like a Node or sandboxing problem:

```
-bash: /opt/llm-loader/bin/llm-loader: Permission denied
sudo: cannot execute '/opt/llm-loader/bin/llm-loader': Permission denied (os error 13)
llm-loader.service: Command /opt/llm-loader/bin/llm-loader is not executable: Permission denied
```

The repository stores this file with mode `100755`, and `test/launcher.test.ts` runs it
directly, so a missing bit in the repository fails the test suite. A failure on the host
therefore comes from a transfer that did not preserve modes. `rsync -a` preserves it. A
plain copy, an editor or sftp upload, or a tar extract without `-p` does not. To correct
it:

```sh
sudo chmod 755 /opt/llm-loader/bin/llm-loader
```

A missing executable bit and a `noexec` mount produce the same error. Running the file
through the interpreter succeeds in both cases, so it separates them:

```sh
sh /opt/llm-loader/bin/llm-loader /etc/llm-loader/loader.jsonc --log-level debug
findmnt -T /opt -o TARGET,FSTYPE,OPTIONS
```

If `sh ...` works and direct execution does not, the bit is missing. If neither works and
`findmnt` shows `noexec`, `/opt` is mounted that way. Move the tree to
`/usr/local/lib/llm-loader` and update `WorkingDirectory` and `ExecStart`.

There is no `npm install` and no build step; there are no runtime dependencies.
`bin/llm-loader` is a POSIX sh launcher that tests the interpreter and adds
`--experimental-strip-types` only when that interpreter needs it. The unit therefore does
not have to be correct about the host's Node.

## 2. Secrets and config

Engine API keys are read from the environment. They are never stored in the config file.

```sh
sudo install -m 600 /dev/null /etc/llm-loader/env
sudoedit /etc/llm-loader/env        # LOADER_STRATA_API_KEY=...  LOADER_MAYA_API_KEY=...
sudo install -m 640 -g asrrin29 loader.example.jsonc /etc/llm-loader/loader.jsonc
sudoedit /etc/llm-loader/loader.jsonc
```

The `-g` matters. The service runs as `User=asrrin29`. A root-owned file with mode `640`
is not readable by it, and the service exits at startup with
`cannot read /etc/llm-loader/loader.jsonc`. That looks like a fault in the unit rather than
a file permission. The config holds no secrets, so making it group-readable costs nothing.
`/etc/llm-loader/env` stays `600` and root-owned: systemd reads it as root, and the
llm-loader process never opens it.

To correct a config installed without `-g`, change the group in place. Re-running `install`
from the example would overwrite your edits:

```sh
sudo chgrp asrrin29 /etc/llm-loader/loader.jsonc
```

Then confirm no placeholder survived the edit. A placeholder parses as an ordinary string,
so the service starts with a wrong port or a false log path and fails later, far from the
cause.

Search for placeholders in a **value** position, not for the string anywhere. The comments
that describe each field contain the word `TODO-HOST` themselves, and a copy carries them
over, so a plain search always matches and tells you nothing.

```sh
grep -nE ':[[:space:]]*"[^"]*TODO-HOST' /etc/llm-loader/loader.jsonc   # must print nothing
```

Also confirm no key appears twice inside one object. JSON keeps the last value and reports
no error, so the earlier one is discarded without warning. llm-loader rejects such a config
and names the line.

Run the config in the foreground before starting the service:

```sh
/opt/llm-loader/bin/llm-loader /etc/llm-loader/loader.jsonc --log-level debug
```

This reports a duplicate key, an unreadable config, a bad port, and an engine with no
memory floor. It exits before it opens the port. Use `bin/llm-loader` for every manual run,
not `node src/index.ts`: on a host whose Node needs the flag, they are not the same
command. The `--log-level debug` run also shows each engine probe, so you can see which
engine was adopted before the service opens the port.

Clients keep using port 8123. Strata must move to 8124 in `strata-iq3_s.json` before
llm-loader binds 8123, or the first start fails with `EADDRINUSE`.

### Memory floors

`policy.required_mem_mb` is the `MemAvailable` value an engine needs before llm-loader will
start it. This setting decides whether a switch between engines succeeds.

An engine that is **missing** from the map is treated as needing 0 MB. llm-loader then starts
it while the outgoing engine still holds its memory, and the failure appears as the new
engine dying during startup rather than as a refusal from llm-loader.

Check the live config:

```sh
python3 tools/set-memory-floors.py /etc/llm-loader/loader.jsonc --dry-run
```

`--dry-run` prints what is set and writes nothing. Without it, the tool adds an entry for
every declared engine that has none. It does not change a value that is already there, and
it does not rewrite the block, so the comments describing where the numbers came from are
kept. To change a value that exists, edit that line.

llm-loader also logs the name of any engine with no floor when it starts.

To find a value, load one engine alone and read the change:

```sh
grep MemAvailable /proc/meminfo        # before loading
# load the model, then:
grep MemAvailable /proc/meminfo        # after
```

The difference is what that engine uses. Enter `MemTotal` minus that figure in the config.
`--set maya-glm=<value>` applies only when that engine has no entry yet.

A floor above `MemTotal` can never be met, so every switch to that engine is refused after
`reclaim_timeout_s`. A floor that is too high is the safer mistake: a 503 that names memory
is better than an out-of-memory kill.

One asymmetry matters when you read a failure. The floor is checked while the outgoing
engine is being stopped, because that is when memory is being released. When nothing is
running, there is nothing to reclaim and no floor check happens. The same wrong value then
appears as `not ready after <ready_timeout_s>` instead of a clear refusal. Only the switch
case names memory.

## 3. Sudoers grant

llm-loader runs unprivileged as `asrrin29` and raises itself for each call with
`sudo -n systemctl ...`. A sudoers file is used rather than polkit because it is one file
that can be read, and it needs no session bus. A system service has no login session, which
is the case polkit handles worst.

```sh
sudo visudo -cf deploy/sudoers.d/llm-loader          # syntax check; do not skip it
sudo install -m 0440 deploy/sudoers.d/llm-loader /etc/sudoers.d/llm-loader
```

The grant names each verb and each unit (`start` and `stop` for the three named units). It
has no `NOPASSWD: ALL` and no wildcards. Two details fail silently if changed:

* llm-loader always passes `--no-pager`, so `--no-pager` is part of the sudoers pattern. A
  line written as `systemctl start strata.service` does not match, and every engine start
  fails with "sudo: a password is required".
* Read commands (`systemctl show`) are not elevated, because any user can query unit state.
  That is what allows the file to stay free of wildcards. The check that notices a unit
  stopped or started on the host is one of these reads, so it needs no new grant.

Check it as the service user, not as root:

```sh
sudo -l -U asrrin29                                   # prints exactly the permitted commands
sudo -u asrrin29 systemctl --no-pager show strata.service --property=ActiveState
```

The second command has no inner `sudo` because reads are not elevated; this is the path the
code takes. Adding `sudo` to it produces "a password is required" — not because the grant is
wrong, but because `show` is deliberately not in it. To confirm a verb that changes state,
run `sudo -u asrrin29 sudo -n systemctl --no-pager start maya-glm.service`, then stop it
again. That command loads a real model, so run it only when you want that to happen.

## 4. The service

```sh
sudo install -m 644 deploy/systemd/llm-loader.service /etc/systemd/system/llm-loader.service
sudo systemd-analyze verify /etc/systemd/system/llm-loader.service   # expect no output
sudo systemctl daemon-reload
sudo systemctl enable --now llm-loader
```

`systemd-analyze verify` reports settings placed in the wrong section.
`StartLimitIntervalSec` belongs in `[Unit]`. In `[Service]` systemd ignores it, and the
limit on restarts does nothing.

Watch it start:

```sh
journalctl -u llm-loader -f
curl -s localhost:8123/health | jq
curl -s localhost:8123/loader/state | jq
```

## 5. Check that it works

```sh
curl -s localhost:8123/v1/models | jq '.data[].id'
curl -s localhost:8123/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"<a model that is not loaded>","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

The second call is the one that tests the design. It should stay open, send SSE comment
lines while the engine loads, and then answer. A large model takes minutes to load. That is
expected, and `max_wait_s: 0` means the request waits rather than returning 503. Read the
journal to judge it, not the duration of the `curl` call.

### Checking a switch between engines

The order of the journal lines is the test. `stopping` must come before `starting`:

```sh
journalctl -u llm-loader -f
```

```
msg="engine already resident at startup" engine=strata model=...   # an engine started at boot was adopted
msg="stopping engine" engine=strata reason="swap to <model>" inFlight=0
msg="engine ready" engine=maya-glm ms=...
```

### Checking that a change made on the host is noticed

Stop an engine the loader did not start, and watch the journal:

```sh
journalctl -u llm-loader -f &
systemctl stop strata.service
```

Within one timer interval (30 seconds) the journal shows:

```
message="strata is inactive/dead (success); it was stopped outside the loader"
```

An engine killed for memory reads `exit-code (exit status 137)` instead. A unit whose name
is not in systemd reads `is not-found, not a running service`, which points at the config
rather than at the engine. A state read that fails is reported once and changes nothing.

Then start it by hand and expect the opposite line:

```
message="strata was started outside the loader; no model is loaded in it, so nothing was assumed"
```

If that unit also reports a loaded model, llm-loader uses it. A model it did not load is
never assumed to be absent.

A stop you made to the home engine is remembered. The loader does not start it again when a
guest is evicted. It starts again when a model on it is requested, or when **Start engine**
is pressed on the status page. The page says the home engine "is stopped because you
stopped it", because an empty machine after your own stop is the intended state.

### Checking the controls

The status page and the running engine's own page both carry **Unload model** and **Stop
engine** as plain HTML forms. The same actions are available over HTTP:

```sh
curl -s -X POST localhost:8123/loader/stop | jq
curl -s -X POST localhost:8123/loader/unload | jq
curl -s -X POST localhost:8123/loader/start -H 'content-type: application/json' \
  -d '{"engine":"strata"}' | jq
```

`unload` releases the model and leaves the process running, so the next load does not pay
for startup. It is refused for an engine with no `unload_path`, and refused while a request
is in flight; the response says which. A form post from a browser is answered with a
redirect to `/loader/status`.

The buttons reach the loader through `/loader/*`, which needs no API key. The page they sit
on still does.

Check what llm-loader believes, including the memory values it compares when it decides
whether a switch may start:

```sh
curl -s localhost:8123/loader/state | jq '{resident, memory, engines: [.engines[] | {name, state, memoryFloorMb}]}'
```

`memory.system` is the pair the system bar is drawn from, and `memory.availableMb` is the
value `policy.required_mem_mb` is compared against. `memory.gpu` is VRAM, reported for the
operator and never used in that comparison. It is `null` when no driver on the host reports
VRAM.

On an AMD host, the figures come from the driver's own files. To read them directly, which
needs no elevation:

```sh
cat /sys/class/drm/card0/device/mem_info_vram_used
cat /sys/class/drm/card0/device/mem_info_vram_total
```

Those two numbers, in bytes, are what the GPU bar shows. A card with no such files is
skipped, so an integrated GPU does not add a zero to the total.

The NVIDIA proprietary driver writes no such files. There, the figures come from
`nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits`, which
reports the same two numbers in MiB.

At the unit level, which needs no elevation:

```sh
systemctl is-active strata.service maya-glm.service maya-ds4.service
```

When you read a failure: the error names the engine that failed to start, which is not
always the one at fault. A unit that reached its `StartLimitBurst` count stays in `failed`
and will not start again until the counter is cleared. Clear it before testing again after a
config change:

```sh
systemctl reset-failed maya-glm.service maya-ds4.service
```

`http://<host>:8123/` serves the dashboard of the engine that is running. Which dashboard
appears depends on which engine holds the GPUs. That is intended.

llm-loader's own page is `http://<host>:8123/loader/status`: which engine is running, GPU
and system memory in use, the model list, and the decisions behind recent starts and stops.
It has
a fixed address because `/` does not. When an engine is running, `/` belongs to that engine.
`/loader/*` needs no API key.

If you set `listen.api_key` and want the engine dashboard in a browser, the browser cannot
send a `Bearer` header, so it is refused at `/` and shows a login prompt. Type the key into
either field. That is HTTP Basic, which llm-loader accepts alongside Bearer for this case.

## Rolling back

```sh
sudo systemctl disable --now llm-loader
```

The engines are separate units, so disabling llm-loader leaves Strata running and no unit is
left unmanaged. To return to the setup before llm-loader, put port 8123 back in
`strata-iq3_s.json` and restart `strata.service`.

## Logs

```sh
journalctl -u llm-loader              # llm-loader (SyslogIdentifier=llm-loader)
journalctl -u strata -u maya-ds4      # engines, through systemd
tail -f ~/Strata/strata-iq3_s.log     # an engine's own log file
```

When an engine fails to start, llm-loader attaches that engine's log to the error it
returns. Which log it reads depends on `log_path`:

- **`log_path: null`** (the default for the Maya engines) reads the journal with
  `journalctl -u <unit> -n 20`. An engine llm-loader starts through systemctl writes its
  output there, already filtered to that unit, and no path has to be correct.
- **`log_path: "/abs/path"`** reads that file. Some engines, Strata among them, write more
  to their own file than the journal carries. If the file cannot be read, llm-loader says
  so and still returns the journal, because the engine's reason for failing is usually in
  the journal.

A leading `~` is expanded to the service user's home directory. A config value is not a
shell word, and Node does not expand `~`: `readFile("~/x")` looks for a directory literally
named `~`. `$HOME` is set for the service because `User=` implies `SetLoginEnvironment=`
(systemd.exec, default true), so `~` does resolve under systemd. An absolute path is still
clearer.

Two results in that output need interpreting:

- `(no journal entries for <unit>)` can mean the unit wrote nothing, or that the service
  user cannot read the journal. The system journal is group-readable, not world-readable,
  and llm-loader runs unprivileged. `journalctl` reports which case it is on stderr, and
  llm-loader passes that through. If it is a permission problem:
  `sudo usermod -aG adm asrrin29`, then restart the service. Group membership is fixed when
  a process starts, so a running process will not pick it up.
- A config file with the same key twice is rejected at startup, and the line is named. JSON
  keeps only the last value and reports nothing, so the earlier value is discarded without
  warning.
