
## 2026-10-28T11:58:37Z

- action: plan written to PLAN.md; verified Node 22 runs .ts directly (type stripping on) and ships fetch; confirmed via upstream docs that Strata has in-server load/unload control while Maya is process-level only
- next: get answers to PLAN.md section 9 (port owner, lifecycle owner, stack), then curl the real engine endpoints on the Ubuntu host (T03)

## 2026-10-28T11:58:37Z

- action: checkpoint (before any code)

## 2026-10-28T12:05:09Z

- action: ratified Q1-Q3 (loader owns 8123 / engines 8124-8126; engines as systemd templated units driven by systemctl; Node 22 + TS zero deps). Probed this container: no /dev/kfd or /dev/dri, no GPU tools, no strata/maya install, nothing on 8123/8080, systemctl reports offline - so the GPU host is elsewhere and both the engines and systemd integration must be faked for local tests.
- next: answer remaining questions (Maya granularity, idle/switch policy, git host), then write loader.config.jsonc and the fake-engine harness

## 2026-10-28T12:05:44Z

- action: closed T01: user chose: loader binds 127.0.0.1:8123; engines move to 8124 (strata) / 8125 (maya-deepseek) / 8126 (maya-glm)

## 2026-10-28T12:05:45Z

- action: closed T04: user chose Node 22 + TypeScript, zero runtime deps; verified node runs .ts with no build step and ships fetch

## 2026-10-28T12:12:44Z

- action: closed T05: user chose GitHub (open source); README will note engines are third-party MIT projects

## 2026-10-28T12:12:44Z

- action: closed T06: ratified: no idle eviction of the home engine; Strata pinned as 'home'; guests idle-evict and hand memory back to home. Cold policy: always wait, no 503-on-timeout (config ceiling available, default none)

## 2026-10-28T12:15:16Z

- action: closed T07: loader.example.jsonc drafted with listen/policy/engines/models/aliases; host-specific values marked TODO-HOST

## 2026-10-28T12:15:16Z

- action: checkpoint (design ratified end to end; fakes + front door are next and need no host facts)

## 2026-10-28T12:58:39Z

- action: host probe received (tbr-llm02): Ubuntu 26.04.1, systemd 259 (manager degraded but usable), 2x V620 confirmed (Navi21 DID 0x73a1), 64.5GB RAM with only 7.7GB MemAvailable while Strata resident, /dev/kfd present, ROCm OK. Strata live at 8123 via .venv/bin/python serve/server.py --engine strata --config strata-iq3_s.json --port 8123 --open (cwd ~/Strata), spawns child engine + strata-vision processes; config has port 8123, api_key set, idle_unload_s 0. Strata /health is UNAUTHENTICATED and returns loaded:true + model name + max_context 262144 - so readiness needs no engine API key. Maya lives at /mnt/ollama_storage/project-maya (maya.py, maya.sh, build-hip/MAYA-BUILD.json) with configs maya-ds4-hip.json and maya-maya-s-v2-iq2_xxs-hip.json - no glm-5.3-flash config found, and no maya process running; port 8080 is held by an unknown non-owning service. Redacted the live Strata api_key out of the probe file and gitignored *probe*.txt, .env, loader.config.jsonc. User: Maya is NOT yet a systemd service; Strata already is (unit file to be supplied).
- next: write the Maya-as-a-service options doc + draft llm-engine@maya@ template; ask user for the Strata unit file and which maya-*.json maps to which model

## 2026-10-28T13:01:38Z

- action: closed T02: probe captured real Strata cmdline (.venv/bin/python serve/server.py --engine strata --config ~/Strata/strata-iq3_s.json --port 8123 --open, cwd ~/Strata) + child engine/strata + strata-vision; Maya at /mnt/ollama_storage/project-maya with maya-ds4-hip.json + maya-maya-s-v2-iq2_xxs-hip.json

## 2026-10-28T13:01:38Z

- action: closed T03: live probes on 8123: /health unauthenticated -> {status:ok, loaded:true, model:qwen3.8-flash-next-iq3_s, max_context:262144, service:strata}; /v1/models /props /status -> 401 without key. Nothing on 8124-8126; 8080 held by a non-owned service.

## 2026-10-28T13:47:32Z

- action: drafted deploy/systemd/llm-engine@.service - safe Maya unit template: placeholders <MAYA_DIR> <MAYA_VENV_PY> <ENV_DIR> <SERVICE_USER>, per-instance EnvironmentFile engines/%i.env (MAYA_CONFIG/MAYA_PORT braced), ExecStartPre preflight, KillMode=control-group, Restart=no, StartLimitBurst=2, MemoryMax deliberately unset, no browser-open flag. Two ExecStart variants (maya.sh vs explicit venv python), flags marked UNCONFIRMED pending maya.py --help. Noted systemd has no trailing comments on value lines.
- next: user: supply Strata unit file + topology A/B + maya.py --help; meanwhile T08 fake-engine harness

## 2026-10-28T13:47:32Z

- action: closed T14: template drafted for Maya engines (deploy/systemd/llm-engine@.service); loader's own llm-loader.service unit still pending

## 2026-10-28T14:19:30Z

- action: closed T17: topology B (system units, User=asrrin29) adopted from the user's existing strata.service; user-services option withdrawn; sudoers grant drafted instead of polkit

## 2026-10-28T14:19:30Z

- action: closed T18: strata.service supplied: Type=simple, User=asrrin29, WorkingDirectory=/home/asrrin29/Strata, ExecStart=/home/asrrin29/Strata/setup.sh, Restart=on-failure, WantedBy=multi-user.target. strata-iq3_s.json carries exe/args/port 8123/api_key/env{STRATA_HIP_PROMPT_F16}/log/model_name qwen3.8-flash-next-iq3_s, max-context 262144, gpu [0,1], idle_unload_s 0

## 2026-10-28T14:19:30Z

- action: wrote deploy/systemd/maya-ds4.service (concrete unit mirroring strata.service, minus [Install], Restart=no, StartLimitBurst=2, KillMode=control-group, TimeoutStopSec=120) and deploy/systemd/llm-loader.sudoers (verb+unit-specific grant). Updated loader.example.jsonc: strata unit=strata.service scope=system, log_path, api_key_env required for /v1/chat, context_length 262144 verified. JSONC parses; all models/aliases resolve to declared engines.
- next: start T08 fake-engine harness + T09 front door; still need maya.py --help and the GLM-5.3 config question answered

## 2026-10-28T14:31:12Z

- action: added PLAN.md 5b (web UI passthrough): route /v1/* by model, loader owns /v1models + /health + /loader/*, everything else root-passthrough to the RESIDENT engine with Host/Origin/Referer rewritten. Rejected prefix mounting (absolute asset refs break it; base-path support unverified in both engines). Accepted consequences: dashboard = resident engine only (never swap 60GB to render a page), WebSocket proxying is a real extra component (fetch cannot proxy upgrades), and / serves the loader's own status page when nothing is resident. Extended probe-host.sh to fetch / and look for absolute asset refs, probe WS upgrade, and grep engine configs for base_path/root_path/url_prefix keys.
- next: user reruns probe on host (or checks a dashboard's devtools network tab) to settle absolute-refs + WS; then T08 harness

## 2026-10-28T17:33:01Z

- action: closed T19: RESOLVED by user: GLM-5.3 is served by run-maya-maya-s-v2-iq2_xxs-hip.sh (config maya-maya-s-v2-iq2_xxs-hip.json), launched as system service maya-glm. maya-ds4 = DeepSeek via maya-ds4-hip.json. Both follow the strata pattern: all config in the engine JSON, unit ExecStart is a launcher script - so no CLI flags in unit files and no EnvironmentFile needed.

## 2026-10-28T17:33:01Z

- action: closed T20: maya.py --help no longer needed: engine flags live in the JSON configs

## 2026-10-28T17:33:01Z

- action: closed T21: RESOLVED: maya-glm and maya-ds4 are system services with Restart=no and NOT enabled at boot; strata.service stays enabled. This matches the home/guest design exactly - no config change needed.

## 2026-10-28T17:33:01Z

- action: user created maya-glm + maya-ds4 system services (strata-shaped: launcher script + JSON config, Restart=no, not enabled at boot; strata stays enabled). GLM-5.3 = run-maya-maya-s-v2-iq2_xxs-hip.sh. User will retarget engine ports during testing. GREEN LIGHT to implement. Starting the code: package.json, src/log.ts, src/config.ts (JSONC + strict validation incl. engine-port-collides-with-listen-port check), tests.
- next: run config tests green, then systemd control + adapters, then scheduler, then front door/proxy

## 2026-10-28T17:38:56Z

- action: checkpoint (config + systemd + memory layers implemented and tested)

## 2026-10-28T17:38:56Z

- action: closed T16: systemctl boundary is an injectable ExecFn; 13 tests in test/systemd.test.ts exercise it with a fake runner - no systemd needed. isFullyStopped treats deactivating/activating as NOT stopped (they still hold GPU memory).

## 2026-10-28T17:38:56Z

- action: learned Node 22 strip-only TS constraints project-wide: no constructor parameter properties (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX), and a doc comment containing */ closes early (ERR_INVALID_TYPESCRIPT_SYNTAX). Recorded in .agent/NOTES.md. Wrote src/log.ts (journald-friendly key=value), src/systemd.ts (Systemctl over injectable ExecFn, sudo -n for system scope as non-root, short start timeout vs 180s stop timeout), src/mem.ts (MemAvailable MB parsing + waitForMemory polling with ok:false on timeout). 31 tests green.
- next: adapters: strata (POST /load, /unload 409-while-busy, /health loaded:true) + maya (unit-level only, ready_when reachable), with a fake fetch; then scheduler

## 2026-10-28T17:57:16Z

- action: checkpoint (scheduler done; 65 tests green)

## 2026-10-28T17:57:16Z

- action: closed T08: adapters implemented + 15 tests: strata loaded:true vs maya ready_when=reachable, 401 handling, /unload 409=busy, injectable probeTimeoutMs

## 2026-10-28T17:57:16Z

- action: closed T09: src/scheduler.ts: single-resident invariant, lifecycle mutex held only for transitions, in-flight refcount + drain, memory floor checked against the INCOMING engine's required_mem_mb, home-engine pinning, guest idle eviction, start retries, failed-start stops the unit

## 2026-10-28T17:57:16Z

- action: closed T10: 19 scheduler tests green incl. swap ordering, late memory reclaim, never-stop-a-busy-engine, model-slept-underneath reload, idle eviction of guests only

## 2026-10-28T17:57:16Z

- action: closed T11: max_wait_s implemented as queue-time bound (0=unbounded); PLAN.md 6 corrected to match. Two extra bounds documented: reclaim_timeout_s and busy-refusal.

## 2026-10-28T17:57:16Z

- action: Scheduler complete, 65 tests green (18 config, 13 systemd/mem, 15 adapters, 19 scheduler). Three real bugs found by tests and fixed: (1) memory floor was checked against the STOPPED engine's requirement instead of the INCOMING one - would have let a 340GB load start on 40GB free; (2) waitForMemory used its own real timer, ignoring the injected clock, so reclaim waits were untestable; (3) drain() mixed real timers with the injected clock and spun forever. Also fixed: stopEngine cleared resident before building the error, yielding 'null: stopped strata...'; and evictIdle now returns a decline REASON ('home engine stays warm', 'idle 40s of 60s') because 'why is this still loaded' is the first question the status page must answer. NODE22 LIMIT: no parameter properties - bit me twice, grep for 'constructor(.*readonly' before trusting a file.
- next: write src/http.ts front door: routing table from PLAN 5b, /v1/models with state field, /v1/chat/completions proxying with SSE + keepalive comments, LoaderError -> status/Retry-After mapping, then root passthrough proxy (Host/Origin rewrite + WS upgrade), then status page, then src/index.ts

## 2026-10-28T19:21:18Z

- action: deploy artifacts: llm-loader.service + sudoers.d grant + install README; chose sudoers over polkit per user
- next: on tbr-llm02: run probe-host.sh, confirm maya unit names, install sudoers + unit, foreground smoke test

## 2026-10-28T20:20:09Z

- action: fixed ERR_UNKNOWN_FILE_EXTENSION: host Node cannot run bare .ts; added bin/llm-loader version-detecting launcher, unit ExecStart now calls it; probe-host.sh gained a node section; test/launcher.test.ts covers the version matrix
- next: on tbr-llm02: node -v, then re-run probe-host.sh node section; prefer installing Node 22.18+; re-copy bin/ and the unit, daemon-reload, restart

## 2026-10-28T23:56:10Z

- action: git repo initialised on main; 48a08e2 tree + 6cb0862 LICENSE/README; 99 tests green from a fresh clone; remote decided as GitHub (open source) per the git-hosting rule, not pushed yet
- next: get explicit OK on host/account identifiers in 14 tracked files, then create asrrin29/llm-loader and push main
     M .agent/LOG.md

## 2026-10-29T00:27:12Z

- action: published to GitHub private; verified by cloning from github.com and running the suite there
- next: user reviews the 39 tracked files in GitHub's UI, then decides whether to flip the repo public (and whether to scrub tbr-llm02 / engine names / business email first)
     M .agent/LOG.md

## 2026-10-29T00:46:38Z

- action: closed T12: src/adapters.ts createAdapter() factory + resolveApiKey + warnOnAdapterGaps; strata reads loaded:true, maya ready_when=reachable, /unload 409=busy; 15 tests in test/adapters.test.ts
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T13: guest idle eviction + home pinning in src/scheduler.ts (guestIdleEvict, homeEngine); max_wait_s as queue bound with 503 + Retry-After in src/http.ts; start_retries and reclaim_timeout_s parsed in config.ts; covered by scheduler/e2e suites
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T15: RESOLVED by T19/T21 evidence: two separate system units, maya-glm.service and maya-ds4.service, each with its own maya-*.json config - not one reconfigured instance. Referenced in loader.example.jsonc:93,97,111 and test/e2e.test.ts:101
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T22: src/http.ts routes / and any non-/v1, non-loader path to the resident engine; src/proxy.ts handles WebSocket upgrade; loader status page served at / - covered by e2e tests
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T23: src/http.ts dispatches /v1/chat/completions, /v1/completions, /v1/embeddings, /v1/models, /health, /loader/{state,events,switch,evict}, bearer + alt-header auth, error mapping - verified in the routing table quoted in README.md
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T24: src/proxy.ts: Host stripped and rewritten, Origin/Referer rewritten to the loader origin, SSE streamed, WS upgrade proxied; 19 origin/referer sites, asserted in e2e tests
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T25: src/status-page.ts (248 lines) served at / showing engines, readiness, what is loaded and timers
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T00:46:38Z

- action: closed T26: src/index.ts: positional config path, --help/--log-level/--log-to-stdout, SIGTERM+SIGINT graceful shutdown, idle timers wired to the scheduler
     M .agent/LOG.md
     M .agent/TODO.md

## 2026-10-29T02:14:32Z

- action: launcher no longer trusts version strings; probes the interpreter for .ts support. Fixed a probe-dir leak caught by the new cleanup test. 92/92 pass, pushed e823551
- next: user must re-sync /opt/llm-loader and restart llm-loader; expect 'mode=flag' in the journal on tbr-llm02
     M .agent/LOG.md

## 2026-10-29T18:35:36Z

- action: src/systemd.ts args() never inserted the verb into argv; every systemctl call was malformed. Fixed, plus argv is now logged and carried in SystemdError, plus a cross-file guard tying loader.example.jsonc to deploy/sudoers.d/llm-loader. 100/100 pass, pushed e543b99
- next: user redeploys and tests an engine switch: expect debug line 'systemctl --no-pager start maya-glm.service' and the engine to start
     M .agent/LOG.md

## 2026-10-29T19:02:05Z

- action: Startup adoption reported an already-loaded engine but never set scheduler.resident, so acquire() skipped stopEngine - and with it the memory floor. Fixed via Scheduler.adoptResident() called before listen(). Also: maya-glm missing from required_mem_mb, tailLog swallowed unreadable logs, tailLog off-by-one. 107/107 pass, pushed 2115c1d
- next: user redeploys and switches engines: expect 'stopping engine ... reason=swap to <model>' BEFORE 'starting engine', and /loader/state to show resident flip
     M .agent/LOG.md

## 2026-10-29T20:10:26Z

- action: Engine log failure had two stacked causes: ~ not expanded by Node, and log_path declared twice in the example config (JSON silently kept the placeholder over the real path). Default is now the journal (log_path null); expandHome for leading ~; loadConfig rejects duplicate keys naming the line. Also fixed stripJsonComments collapsing block-comment lines. 118 pass, pushed ceb6f7c
- next: user redeploys and re-runs the swap; if the engine error now shows '(no journal entries ...)' the service user likely needs the adm group
     M .agent/LOG.md

## 2026-10-30T03:36:26Z

- action: audited all docs and code comments against the new documentation requirements: removed historical derivation from comments, replaced metaphors with plain terms, deleted deploy/systemd/llm-loader.sudoers (16 lines, no non-comment content), corrected two claims that were wrong not stale (set-memory-floors --set only fills gaps; Strata 409 not 401), reframed PLAN.md/docs as dated records, fixed STATE.md path to the deleted file
- next: redeploy on the host and run deploy/README.md section 5 (Check that it works); if an engine error shows '(no journal entries ...)' add the service user to the adm group
     M .agent/LOG.md


## 2026-11-09T01:55:47Z

- action: external-stop detection and manual controls. reconcile() reads unit state on the existing 30s tick (ActiveState/SubState/Result/ExecMainStatus/ExecMainStartTimestamp, unelevated, so no sudoers change). It reports a stop or a start made outside the loader, once per condition, and adopts an engine a person started. homeStopRequested keeps a hand-stopped home engine stopped until it is requested or started. New POST /loader/unload|stop|start accept JSON or a browser form, answering a form with a 303 to the status page. Plain HTML Unload/Stop forms are injected before </body> of a proxied engine dashboard when it is HTML, uncompressed and under 256KB, with content-length corrected. Two bugs found: README promised the home engine is started again but no code started it; content-encoding was missing from forwarded response headers, corrupting any compressed upstream body. 170 tests pass.
- next: redeploy, then: systemctl stop strata.service and expect one 'stopped outside the loader' line within 30s; press Unload/Stop on the engine dashboard and on /loader/status; start the home engine again from the page
    MM .agent/LOG.md
    MM .agent/STATE.md
    M  PLAN.md
    M  README.md
    M  deploy/README.md
    M  loader.example.jsonc
    M  src/http.ts
    M  src/index.ts

## 2026-11-09T21:09:54Z

- action: status page shows both memory pools. GPU memory read from /sys/class/drm/card*/device/mem_info_vram_{used,total} (amdgpu driver, no rocm-smi, no dependency, unelevated); cards with no VRAM files are skipped, no GPU bar when nothing reports VRAM. System memory bar now uses MemTotal instead of the previous hardcoded 64 GB divisor, and both bars fill with use. /loader/state adds memory.system and memory.gpu while keeping memory.availableMb. The injected dashboard block gains a third control, Loader status, as a GET form so it needs no style. Kept the swap gate's MemReader contract unchanged: a separate MemoryProbes interface answers display questions so a display probe cannot be mistaken for input to the load decision. Verified the reader against a real amdgpu card0 in this environment. 181 tests pass.
- next: redeploy and open /loader/status: expect a GPU memory bar and a System memory bar with this host's real totals, and a Loader status button on the engine dashboard
     M .agent/LOG.md

## 2026-11-09T22:04:09Z

- action: generalized for public use (commit a059255, 195 tests). Removed the adapter field and the AdapterName union: createAdapter never branched on it, it is one implementation driven by health.ready_when and whether load_path/unload_path exist, so those two fields carry every real difference between engines. Any OpenAI-compatible server running as a systemd unit can now be listed with no code change. Engine blocks are checked against ENGINE_KEYS and an unknown key is named; a config still carrying adapter is rejected with the message naming the fields that replace it. Added a duplicate-engine-address check keyed on new URL(baseUrl).host, so two engines on one port are rejected while the same port on different hosts is allowed; the loader-port collision check already existed. GPU memory now auto-detects vendor: readAmdMemoryMb (sysfs) then readNvidiaMemoryMb (nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits), because the NVIDIA proprietary driver writes no mem_info_vram_* file and registers no hwmon device. AMD is tried first as a file read, so an AMD host runs zero subprocesses - verified here with a spy exec that recorded no calls, and readGpuMemory({}) returned the real card0 figures. Status page bay-sub now shows the unit instead of the adapter name; scheduler.status drops adapter. README: replaced the false claims that a third engine needs an adapter and that this is not a general proxy for any OpenAI-compatible server; Requirements now states the two non-configurable invariants and the own-address rule; deploy/README gained the NVIDIA note. The user's own loader.jsonc must have its adapter line removed or startup fails with that named error.
- next: the user must delete the adapter line from /opt/llm-loader/loader.jsonc before restart, then verify: node --test, systemctl restart llm-loader, and that the status page still shows a GPU bar on this AMD host
     M .agent/LOG.md

## 2026-11-10T02:02:02Z

- action: fixed missing controls on one engine (commit 3b7c442, 200 tests). Root cause class: the loader declined to edit some engine pages and never said why. The likely specific cause is content-encoding: the loader required an uncompressed HTML body, and that rule was caution, not a constraint. Now gzip/x-gzip/deflate/br are decoded, the block inserted, and re-encoded with the same codec; decompression bounded by maxOutputLength. Insertion falls back to </html> when a document has no </body>, since SPA templates omit it; a page with neither tag is still left alone. injectionSkipReason() returns the reason (headersSent, non-HTML, 3xx with Location, 204/304, undecodable encoding) and it is logged at debug as 'controls not added to engine page' with content_type/content_encoding/status. tools/probe-host.sh gained the same three checks. Verified end to end over a real socket: gzipped page keeps engine content plus controls and still reports content-encoding: gzip; zstd-labelled page passes through untouched with its reason logged. Two of my own errors caught in testing: the probe searched for a closing tag in raw compressed bytes (always 'no'), fixed with curl --compressed; and a test named 'compressed or oversized page is returned exactly as the engine sent it' asserted the removed rule, renamed to the case it still covers. NOT reproduced against the live project-maya engine: no engines run in this sandbox and the recorded host probe was taken while they were down, so the specific trigger on that host is unconfirmed.
- next: on the host: redeploy, then confirm which case it was by running tools/probe-host.sh with maya running, or journalctl -u llm-loader | grep 'controls not added' while loading maya; if the reason is a 3xx with an absolute Location, the fix is different and needs a decision about following redirects
     M .agent/LOG.md

## 2026-11-10T13:07:15Z

- action: fixed the crash I introduced in 3b7c442 (commit 6104282, 201 tests). The error the user saw was two views of one event: the loader died with ERR_HTTP_HEADERS_SENT at proxy.ts:481, and the client saw TransferEncodingError because the stream was cut. Cause: my gate asked 'is there a reason to refuse' and read null as 'inject', so chat-completion requests (which request no block) entered the buffering path; past MAX_INJECT_BYTES that path calls writeHead, which had already been sent by the keepalive path. Reproduced exactly with /tmp/repro.ts before the fix. Now: wantsInject is checked first and separately; a response the loader will not edit is streamed, never buffered. Skip reasons moved from debug to info (default level) and are deduplicated per origin+reason; an oversized page now reports itself. Serious finding: 200 tests passed while production crashed because the fixture hardcoded keepaliveCommentS: 0, so the crashing path was unreachable in tests. Fixture accepts it now; new test streams 9000 SSE chunks, fails against the buggy code, passes against the fix. Verified the fix over a real socket: 534890 bytes streamed, no crash.
- next: the maya buttons are STILL unexplained and are a separate issue from the crash: after the user redeploys, run journalctl -u llm-loader | grep 'controls not added' while loading maya. If the reason is a 3xx with an absolute Location, following redirects is a decision to put to the user, not make silently
     M .agent/LOG.md

## 2026-11-11T15:45:20Z

- action: raised the request body cap to 100 MB (commit 3ecb806, 207 tests). The 1 MB limit was two copies of '1 << 20' as default parameters on readJsonBody and readFormOrJsonBody; now one exported constant MAX_REQUEST_BODY_BYTES. Oversized bodies now return 413 with code request_body_too_large naming the limit, instead of a 400 'could not read request body' indistinguishable from malformed JSON (new RequestBodyTooLargeError carries maxBytes). MEASURED, not guessed: a request body costs ~5x its size in RSS because the bytes, the decoded string, the parsed object and the re-encoded body exist at once - 95 MB body reached ~460 MB above a ~47 MB baseline (/tmp/mem-pipeline.mjs). That collided with the loader unit's MemoryMax=384M, which would have had systemd kill the service on a request the loader meant to accept; unit now MemoryHigh=768M MemoryMax=1G. test/source.test.ts has an invariant comparing the constant with the unit (fails against the old 384M with the numbers in the message). README gained a ## Request size section noting the coupling. Verified: new e2e test sends a ~2.5 MB prompt and asserts it arrives at the engine intact (fails with 413 against the old limit); 100 MB+1024 body gets 413.
- next: the user must redeploy AND re-install the unit (systemctl daemon-reload) or the new 100 MB limit will OOM-kill the service at 384M; the maya buttons remain unexplained and need journalctl -u llm-loader | grep 'controls not added' while maya is loaded
     M .agent/LOG.md

## 2026-12-02T20:26:15Z

- action: idle timeout for engine requests + named in-flight requests; 213 tests green
- next: confirm with user whether the 900s default is safe for their longest non-streamed generation
     M .agent/LOG.md
     M .agent/STATE.md
     M README.md
     M loader.example.jsonc
     M src/config.ts
     M src/http.ts
     M src/proxy.ts
     M src/scheduler.ts
