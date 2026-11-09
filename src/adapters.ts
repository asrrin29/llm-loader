// adapters.ts - the per-engine differences that the scheduler must not know about.
//
// Strata and Maya differ in exactly one dimension that matters: Strata can be
// running with its model unloaded (and offers POST /load and /unload), while
// Maya's documented control is process-level only - if the unit is up and
// answering, the model is usable. Everything else is shared.
import type { EngineConfig } from "./config.ts";
import { debug, warn } from "./log.ts";

/** Injectable so tests can drive adapters with no network. */
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProbeResult {
  /** An HTTP response arrived at all. A refused connection or timeout is false. */
  reachable: boolean;
  /** Safe to proxy a request to this engine right now. */
  loaded: boolean;
  statusCode: number | null;
  /** Model name reported by the engine, when it reports one. */
  modelName: string | null;
  /** True when the engine answered 401 - the server is up but wants a key. */
  authRequired: boolean;
  error?: string;
}

export type LoadOutcome =
  | { kind: "loaded" }
  | { kind: "already-loaded" }
  | { kind: "unsupported" }
  | { kind: "error"; message: string };

export type UnloadOutcome =
  | { kind: "unloaded" }
  | { kind: "busy" } // Strata answers 409 while a request is in flight
  | { kind: "unsupported" }
  | { kind: "error"; message: string };

export interface EngineAdapter {
  readonly name: string;
  readonly config: EngineConfig;
  /**
   * Auth headers for ANY request the loader makes to this engine, including
   * proxied client traffic. The engine's key must never come from the client:
   * the loader authenticates the caller with its own key, then authenticates
   * itself to the engine with the engine's. Returning headers here keeps the
   * scheme (Bearer) and the key in one place, and lets a future engine use a
   * different scheme without touching the HTTP layer.
   */
  authHeaders(): Record<string, string>;
  probe(): Promise<ProbeResult>;
  requestLoad(): Promise<LoadOutcome>;
  requestUnload(): Promise<UnloadOutcome>;
  /** Read an engine's own log tail, for context when it dies. */
  tailLog(lines: number): Promise<string>;
}

/** Engine API keys live in the environment, never in the config file. */
export function resolveApiKey(engine: EngineConfig, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!engine.apiKeyEnv) return null;
  const v = env[engine.apiKeyEnv];
  return v && v.length > 0 ? v : null;
}

function notReachable(error: string): ProbeResult {
  return { reachable: false, loaded: false, statusCode: null, modelName: null, authRequired: false, error };
}

/** Parse a JSON body defensively - engines are not obliged to answer with JSON. */
async function safeJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = await res.text();
    return body ? (JSON.parse(body) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface AdapterDeps {
  fetchFn: FetchFn;
  apiKey?: string | null;
  /**
   * Run a command and return its output. Injectable so tests do not need a
   * journal; defaults to journalctl via execFile.
   */
  runCommand?: (file: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  /**
   * Budget for a single health probe. Readiness polling calls this repeatedly, so
   * a wedged engine must cost one short timeout per poll, not a long one; tests
   * use a small value to stay fast and non-flaky.
   */
  probeTimeoutMs?: number;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export function createAdapter(config: EngineConfig, deps: AdapterDeps): EngineAdapter {
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : resolveApiKey(config);
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  function headers(extra: Record<string, string> = {}): Record<string, string> {
    const h = { ...extra };
    if (apiKey) h["Authorization"] = `Bearer ${apiKey}`;
    return h;
  }

  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await deps.fetchFn(config.baseUrl + path, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function probe(): Promise<ProbeResult> {
    let res: Response;
    try {
      // Strata's /health needs no key and reports {status, loaded, model,
      // max_context}. Maya's /health requires one. Send it when configured; a 401
      // still proves the server is listening, which is what ready_when=reachable
      // needs.
      res = await call(config.health.stateUrl, { method: "GET", headers: headers() }, probeTimeoutMs);
    } catch (err) {
      return notReachable((err as Error).message);
    }

    const authRequired = res.status === 401;
    if (authRequired) {
      // Up and answering, just asking for a key. For ready_when=reachable that is
      // enough; for ready_when=loaded we cannot tell, so report not loaded.
      return {
        reachable: true,
        loaded: false,
        statusCode: 401,
        modelName: null,
        authRequired: true,
        error: apiKey ? "engine rejected its API key" : "engine requires an API key (set api_key_env)",
      };
    }
    if (!res.ok) {
      return { reachable: true, loaded: false, statusCode: res.status, modelName: null, authRequired: false };
    }

    const body = await safeJson(res);
    if (config.health.readyWhen === "reachable") {
      // Maya: no model-level state exists, so an answering server is a usable one.
      return { reachable: true, loaded: true, statusCode: res.status, modelName: null, authRequired: false };
    }

    // Strata: unit up is not the same as model loaded. Trust the explicit flag,
    // and fall back to "no flag but 200 on /health" only if the field is absent.
    const loaded = typeof body?.loaded === "boolean" ? body.loaded : true;
    const modelName = typeof body?.model === "string" ? body.model : null;
    return { reachable: true, loaded, statusCode: res.status, modelName, authRequired: false };
  }

  async function requestLoad(): Promise<LoadOutcome> {
    if (!config.loadPath) return { kind: "unsupported" };
    try {
      const res = await call(config.loadPath, { method: "POST", headers: headers() }, 15_000);
      if (res.ok) return { kind: "loaded" };
      const body = await safeJson(res);
      const detail = typeof body?.error?.message === "string" ? body.error.message : `HTTP ${res.status}`;
      return { kind: "error", message: detail };
    } catch (err) {
      return { kind: "error", message: (err as Error).message };
    }
  }

  async function requestUnload(): Promise<UnloadOutcome> {
    if (!config.unloadPath) return { kind: "unsupported" };
    try {
      const res = await call(config.unloadPath, { method: "POST", headers: headers() }, 30_000);
      if (res.status === 409) {
        // Documented Strata behaviour: a request is in flight. The scheduler must
        // wait for its own in-flight count to reach zero, not force-kill.
        return { kind: "busy" };
      }
      if (res.ok) return { kind: "unloaded" };
      const body = await safeJson(res);
      const detail = typeof body?.error?.message === "string" ? body.error.message : `HTTP ${res.status}`;
      return { kind: "error", message: detail };
    } catch (err) {
      return { kind: "error", message: (err as Error).message };
    }
  }

  /**
   * Read the engine's log, for context when it fails.
   *
   * With no log_path, read the journal with `journalctl -u <unit>`. An engine the
   * loader starts through systemctl writes its output there, and the journal is
   * already filtered to that unit. No path is involved, so a placeholder, a `~`
   * that Node does not expand, or a file the unit never writes cannot break this
   * path.
   *
   * An explicit log_path is still used. Some engines write a fuller log to their
   * own file than the journal carries. If that file cannot be read, report the
   * read failure and still return the journal: a wrong path is a configuration
   * error, and the engine's reason for failing is usually in the journal.
   */
  async function tailLog(lines: number): Promise<string> {
    if (!config.logPath) return await tailJournal(lines);
    try {
      const { readFile } = await import("node:fs/promises");
      const text = await readFile(config.logPath, "utf8");
      // Drop the trailing empty element a final newline produces. Without this,
      // tailLog(20) on a normal log file returns 19 lines - the newline is the
      // common case, not an edge case, and the whole point of the count is that
      // it is the number of log lines you get.
      const all = text.split("\n");
      while (all.length && all[all.length - 1] === "") all.pop();
      return all.slice(-lines).join("\n");
    } catch (err) {
      // Engine logs are a diagnostic nicety; never let them break error handling.
      // But do not swallow this silently. An engine that dies during startup is
      // the one moment its log matters, and a configured-but-unreadable path is
      // usually a placeholder left in the config - the operator otherwise sees an
      // error with no log and no hint that one was supposed to be there.
      debug("tailLog failed", { path: config.logPath, error: (err as Error).message });
      // Say what failed, then try the journal anyway. A wrong path is a
      // configuration mistake; the engine's actual failure is still in the
      // journal, and returning only "could not read X" throws away the one thing
      // the operator opened this error to find.
      const journal = await tailJournal(lines);
      return `(could not read ${config.logPath}: ${(err as Error).message})\n${journal}`;
    }
  }

  async function tailJournal(lines: number): Promise<string> {
    const run =
      deps.runCommand ??
      (async (file: string, args: string[], timeoutMs?: number) => {
        const { execFile } = await import("node:child_process");
        return new Promise((resolve) => {
          execFile(file, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
            // execFile reports failure through err; the exit code is what matters
            // here, and a missing journal should be described, not thrown.
            resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
          });
        });
      });
    const args = [
      ...(config.unitScope === "user" ? ["--user"] : []),
      "-u",
      config.unit,
      "-n",
      String(lines),
      "--no-pager",
      "-o",
      "short-iso",
    ];
    try {
      const res = await run("journalctl", args, 5_000);
      const out = res.stdout.trim();
      if (res.code !== 0) {
        const why = (res.stderr || res.stdout || `exit ${res.code}`).trim().split("\n")[0];
        return `(journalctl failed for ${config.unit}: ${why})`;
      }
      // "-- No entries --" is journalctl's sentinel for "this unit produced nothing",
      // returned with exit code 0. Echoing it verbatim would put a journal-internal
      // phrase where an operator expects engine output; naming the unit and the fact
      // is more useful, and points at the real question (did the unit ever run?).
      if (out === "" || out === "-- No entries --") {
        // journalctl exits 0 with "-- No entries --" for two very different
        // situations: the unit genuinely logged nothing, and the caller is not
        // permitted to read the journal it did write. The second one is easy to
        // hit here - the loader runs as an unprivileged user, and the system
        // journal is group-readable, not world-readable. journalctl says so on
        // stderr; passing that through is the difference between "this unit was
        // silent" and "go add the service user to the journal group".
        const hint = res.stderr.trim().split("\n").filter(Boolean)[0];
        return `(no journal entries for ${config.unit}${hint ? ` - journalctl says: ${hint}` : ""})`;
      }
      return out;
    } catch (err) {
      debug("journal tail failed", { unit: config.unit, error: (err as Error).message });
      return `(could not read journal for ${config.unit}: ${(err as Error).message})`;
    }
  }

  return {
    name: config.name,
    config,
    authHeaders: () => (apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    probe,
    requestLoad,
    requestUnload,
    tailLog,
  };
}

/** Warn once about a config that will behave oddly, rather than at request time. */
export function warnOnAdapterGaps(adapters: EngineAdapter[]): void {
  for (const a of adapters) {
    if (a.config.health.readyWhen === "loaded" && !a.config.loadPath) {
      warn("engine expects model-level readiness but defines no load_path", { engine: a.name });
    }
    if (a.config.health.readyWhen === "loaded" && !a.config.apiKeyEnv) {
      // Engines that report model-level readiness are the ones observed to require
      // a key on /v1 as well as on their own endpoints. Without one, every client
      // request is rejected upstream, which looks like a client fault.
      warn("engine has no api_key_env; /v1/chat/completions may be rejected upstream", {
        engine: a.name,
      });
    }
  }
}
