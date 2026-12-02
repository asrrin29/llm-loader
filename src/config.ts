// config.ts - load and strictly validate the loader configuration.
//
// Validation is deliberately strict and runs before the server binds: a typo in
// an engine name or a model pointing at a nonexistent engine should stop startup
// with a clear message, not surface as a confusing 500 later.
import { readFile } from "node:fs/promises";

export type ReadyWhen = "loaded" | "reachable";

export interface ListenConfig {
  host: string;
  port: number;
  apiKey: string | string[] | null;
}

export interface PolicyConfig {
  homeEngine: string | null;
  guestIdleEvictS: number;
  maxWaitS: number;
  keepaliveCommentS: number;
  readyPollS: number;
  readyTimeoutS: Record<string, number>;
  requiredMemMb: Record<string, number>;
  reclaimTimeoutS: number;
  engineIdleTimeoutS: number;
  startRetries: number;
}

/**
 * One inference engine on this host. Every field describes something observable:
 * a systemd unit, an address, and which endpoints answer which questions. No
 * field names a product, so an engine the loader has never heard of is described
 * the same way as one it has.
 *
 * Two fields carry the real differences between engines: `health.readyWhen`
 * answers whether a running server means a model is loaded, and the presence of
 * `loadPath`/`unloadPath` answers whether the engine can be told to load or
 * release one. An engine that is OpenAI-compatible but offers neither is still
 * usable; the loader simply treats a reachable server as a usable one.
 */
export interface EngineConfig {
  name: string;
  unit: string;
  unitScope: "system" | "user";
  baseUrl: string;
  apiKeyEnv: string | null;
  health: { stateUrl: string; modelsUrl: string; readyWhen: ReadyWhen };
  loadPath: string | null;
  unloadPath: string | null;
  logPath: string | null;
}

export interface ModelConfig {
  id: string;
  engine: string;
  upstreamModel: string;
  ownedBy: string;
  contextLength: number | null;
}

export interface LoaderConfig {
  listen: ListenConfig;
  policy: PolicyConfig;
  engines: EngineConfig[];
  models: ModelConfig[];
  aliases: Record<string, string>;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(`config: ${message}`);
    this.name = "ConfigError";
  }
}

// Remove line and block comments that sit outside string literals, so a .jsonc
// file can be handed straight to JSON.parse. Comments inside quoted values are
// left alone (a model id may legitimately contain slashes).
export function stripJsonComments(src: string): string {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  let escaped = false;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];

    if (inLine) {
      if (c === "\n") { inLine = false; out += c; }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") { inBlock = false; i++; continue; }
      // Preserve newlines inside a block comment. Without this a multi-line
      // comment collapses to nothing and every line number after it shifts, which
      // makes the "line N" in a config error point at the wrong place - and the
      // duplicate-key check reports lines an operator is told to open the file at.
      if (c === "\n") out += c;
      continue;
    }
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === "/" && next === "/") { inLine = true; i++; continue; }
    if (c === "/" && next === "*") { inBlock = true; i++; continue; }
    out += c;
  }
  return out;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function req(obj: Record<string, unknown>, key: string, where: string): unknown {
  if (!(key in obj) || obj[key] === undefined) throw new ConfigError(`${where}.${key} is required`);
  return obj[key];
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string" || v.length === 0) throw new ConfigError(`${where} must be a non-empty string`);
  return v;
}

/**
 * Expand a leading ~ to a home directory.
 *
 * A config value is not a shell word: Node's fs resolves "~/x.log" against a
 * directory literally named "~", so it fails with ENOENT. Expanding a leading ~
 * lets a path written the way it would be typed at a prompt work as intended.
 *
 * Only a leading ~ or ~/ is touched. A ~ anywhere else is part of a filename and
 * stays put.
 */
export function expandHome(p: string, env: NodeJS.ProcessEnv = process.env): string {
  if (p !== "~" && !p.startsWith("~/")) return p;
  const home = env.HOME || env.USERPROFILE;
  // Without a home to expand to, leave it alone: the caller's error will name the
  // path it tried, which beats inventing one.
  if (!home) return p;
  return p === "~" ? home : home + p.slice(1);
}

/**
 * Keys that appear twice inside the same object.
 *
 * JSON permits it and JSON.parse silently keeps the last one, so a hand-edited
 * config can lose a value with no error at all. That happened in this project's
 * own example: a strata block carried a real log path and, further down, a
 * TODO-HOST placeholder - the placeholder won, and the working path was gone.
 * Only the same key within the same object counts; the same key in different
 * objects in an array is normal and correct.
 */
export function duplicateKeys(stripped: string): Array<{ key: string; line: number }> {
  // key -> line where it was first written, per object scope.
  const scopes: Array<Map<string, number>> = [];
  const dupes: Array<{ key: string; line: number }> = [];
  let line = 1;
  const advance = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (stripped[k] === "\n") line++;
  };
  let i = 0;
  while (i < stripped.length) {
    const c = stripped[i];
    if (c === "{") {
      scopes.push(new Map());
      i++;
      continue;
    }
    if (c === "}") {
      scopes.pop();
      i++;
      continue;
    }
    if (c === "\n") {
      line++;
      i++;
      continue;
    }
    if (c !== '"') {
      i++;
      continue;
    }
    // Read the whole string token before deciding whether it is a key.
    let j = i + 1;
    let key = "";
    let escaped = false;
    while (j < stripped.length) {
      const d = stripped[j];
      if (escaped) {
        key += d;
        escaped = false;
      } else if (d === "\\") {
        escaped = true;
      } else if (d === '"') {
        break;
      } else {
        key += d;
      }
      j++;
    }
    let k = j + 1;
    while (k < stripped.length && /\s/.test(stripped[k])) k++;
    advance(j, k);
    if (stripped[k] === ":") {
      const top = scopes[scopes.length - 1];
      if (top) {
        if (top.has(key)) dupes.push({ key, line: top.get(key)! });
        else top.set(key, line);
      }
    }
    advance(i, j + 1);
    i = j + 1;
  }
  return dupes;
}

function int(v: unknown, where: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new ConfigError(`${where} must be an integer in [${min}, ${max}]`);
  }
  return v;
}

function port(v: unknown, where: string): number {
  return int(v, where, 1, 65535);
}

/**
 * Engines with no memory floor configured. Not a ConfigError: 0 is a legitimate
 * choice for an engine that holds no host RAM (a GPU-only or remote engine), and
 * refusing to start over it would break working setups.
 *
 * But it is worth saying out loud, because `required_mem_mb` is what makes the
 * loader wait for MemAvailable after stopping one engine before starting the
 * next. With no entry, that wait is skipped and the next engine starts against
 * memory its predecessor has not released yet - which on this hardware presents
 * as the new engine dying during startup, not as a loader error. An entry for
 * every engine is the default the shipped example intends; a name missing from
 * the map is more often a copy-paste omission than a decision.
 */
export function memoryFloorGaps(config: LoaderConfig): string[] {
  return config.engines
    .filter((e) => !(config.policy.requiredMemMb[e.name] > 0))
    .map((e) => e.name);
}

/** Parse a numeric map keyed by engine name; unknown keys are an error, not a warning. */
function engineNumberMap(
  raw: unknown,
  where: string,
  engineNames: Set<string>,
  min: number,
  max: number,
): Record<string, number> {
  if (raw === undefined) return {};
  if (!isObj(raw)) throw new ConfigError(`${where} must be an object`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!engineNames.has(k)) {
      throw new ConfigError(`${where} has key "${k}" which is not a declared engine`);
    }
    out[k] = int(v, `${where}.${k}`, min, max);
  }
  return out;
}

/**
 * Keys an engine block may contain. Unknown ones are rejected rather than
 * ignored: a misspelled `load_pat` would otherwise be discarded silently, and the
 * engine would then be treated as having no load endpoint.
 */
const ENGINE_KEYS = new Set([
  "name",
  "unit",
  "unit_scope",
  "base_url",
  "api_key_env",
  "health",
  "load_path",
  "unload_path",
  "log_path",
]);

function rejectUnknownKeys(raw: Record<string, unknown>, allowed: Set<string>, where: string): void {
  const unknown = Object.keys(raw).filter((k) => !allowed.has(k));
  if (unknown.length === 0) return;
  // "adapter" named a product rather than an observable, and changed nothing
  // about how an engine was reached, so it is gone. A config written for an
  // earlier version still has it, and that is the one mistake worth naming.
  const hint = unknown.includes("adapter")
    ? ' The "adapter" field is no longer used: describe an engine with health.ready_when, load_path and unload_path instead.'
    : "";
  throw new ConfigError(`${where} has unknown key(s): ${unknown.join(", ")}.${hint}`);
}

function parseEngine(raw: unknown, index: number): EngineConfig {
  const where = `engines[${index}]`;
  if (!isObj(raw)) throw new ConfigError(`${where} must be an object`);

  const name = str(req(raw, "name", where), `${where}.name`);
  rejectUnknownKeys(raw, ENGINE_KEYS, where);
  const unitScope = (raw.unit_scope ?? "system") as EngineConfig["unitScope"];
  if (unitScope !== "system" && unitScope !== "user") {
    throw new ConfigError(`${where}.unit_scope must be "system" or "user"`);
  }

  const baseUrlRaw = str(req(raw, "base_url", where), `${where}.base_url`);
  let url: URL;
  try {
    url = new URL(baseUrlRaw);
  } catch {
    throw new ConfigError(`${where}.base_url must be a valid URL, got "${baseUrlRaw}"`);
  }
  if (url.protocol !== "http:") {
    throw new ConfigError(`${where}.base_url must use http:// (loopback upstreams), got "${baseUrlRaw}"`);
  }

  const healthRaw = req(raw, "health", where);
  if (!isObj(healthRaw)) throw new ConfigError(`${where}.health must be an object`);
  const readyWhen = str(req(healthRaw, "ready_when", `${where}.health`), `${where}.health.ready_when`) as ReadyWhen;
  if (readyWhen !== "loaded" && readyWhen !== "reachable") {
    throw new ConfigError(`${where}.health.ready_when must be "loaded" or "reachable"`);
  }

  return {
    name,
    unit: str(req(raw, "unit", where), `${where}.unit`),
    unitScope,
    baseUrl: url.toString().replace(/\/$/, ""),
    apiKeyEnv: raw.api_key_env === null || raw.api_key_env === undefined ? null : str(raw.api_key_env, `${where}.api_key_env`),
    health: {
      stateUrl: str(req(healthRaw, "state_url", `${where}.health`), `${where}.health.state_url`),
      modelsUrl: str(req(healthRaw, "models_url", `${where}.health`), `${where}.health.models_url`),
      readyWhen,
    },
    loadPath: raw.load_path === null || raw.load_path === undefined ? null : str(raw.load_path, `${where}.load_path`),
    unloadPath: raw.unload_path === null || raw.unload_path === undefined ? null : str(raw.unload_path, `${where}.unload_path`),
    // expandHome because a config value is not a shell word: "~/x.log" is a path
    // literally named "~" to Node's fs, and the only symptom is an engine failure
    // with "could not read ~/x.log" where the file plainly exists in a terminal.
    logPath:
      raw.log_path === null || raw.log_path === undefined
        ? null
        : expandHome(str(raw.log_path, `${where}.log_path`)),
  };
}

function parseModel(raw: unknown, index: number): ModelConfig {
  const where = `models[${index}]`;
  if (!isObj(raw)) throw new ConfigError(`${where} must be an object`);
  const contextLength =
    raw.context_length === null || raw.context_length === undefined
      ? null
      : int(raw.context_length, `${where}.context_length`, 1);
  return {
    id: str(req(raw, "id", where), `${where}.id`),
    engine: str(req(raw, "engine", where), `${where}.engine`),
    upstreamModel: str(req(raw, "upstream_model", where), `${where}.upstream_model`),
    ownedBy: typeof raw.owned_by === "string" ? raw.owned_by : "local",
    contextLength,
  };
}

export function validateConfig(raw: unknown): LoaderConfig {
  if (!isObj(raw)) throw new ConfigError("top level must be an object");

  const listenRaw = req(raw, "listen", "config");
  if (!isObj(listenRaw)) throw new ConfigError("listen must be an object");
  const listen: ListenConfig = {
    host: str(req(listenRaw, "host", "listen"), "listen.host"),
    port: port(req(listenRaw, "port", "listen"), "listen.port"),
    apiKey:
      listenRaw.api_key === null || listenRaw.api_key === undefined
        ? null
        : Array.isArray(listenRaw.api_key)
          ? listenRaw.api_key.map((k, i) => str(k, `listen.api_key[${i}]`))
          : [str(listenRaw.api_key, "listen.api_key")],
  };

  const enginesRaw = req(raw, "engines", "config");
  if (!Array.isArray(enginesRaw) || enginesRaw.length === 0) throw new ConfigError("engines must be a non-empty array");
  const engines = enginesRaw.map(parseEngine);

  const engineNames = new Set<string>();
  // An address, not just a port: two engines can share a port on different hosts,
  // and that is legitimate.
  const engineAddresses = new Map<string, string>();
  for (const e of engines) {
    if (engineNames.has(e.name)) throw new ConfigError(`duplicate engine name "${e.name}"`);
    engineNames.add(e.name);

    // Two engines on one address cannot both answer on it. The symptom without
    // this check is one engine reporting "not reachable" forever, because the
    // other one owns the port, which reads as a broken engine rather than a
    // duplicated address.
    const address = new URL(e.baseUrl).host;
    const other = engineAddresses.get(address);
    if (other !== undefined) {
      throw new ConfigError(
        `engines "${other}" and "${e.name}" both use ${address}. Each engine needs its own address.`,
      );
    }
    engineAddresses.set(address, e.name);

    const ePort = new URL(e.baseUrl).port || "80";
    if (Number(ePort) === listen.port) {
      throw new ConfigError(
        `engine "${e.name}" listens on port ${ePort}, which is the port the loader itself binds. ` +
        `Move the engine to a different port (the loader owns ${listen.port}).`,
      );
    }
  }

  const modelsRaw = req(raw, "models", "config");
  if (!Array.isArray(modelsRaw) || modelsRaw.length === 0) throw new ConfigError("models must be a non-empty array");
  const models = modelsRaw.map(parseModel);
  const modelIds = new Set<string>();
  for (const m of models) {
    if (modelIds.has(m.id)) throw new ConfigError(`duplicate model id "${m.id}"`);
    modelIds.add(m.id);
    if (!engineNames.has(m.engine)) {
      throw new ConfigError(`model "${m.id}" references engine "${m.engine}" which is not declared`);
    }
  }

  const aliases: Record<string, string> = {};
  if (raw.aliases !== undefined) {
    if (!isObj(raw.aliases)) throw new ConfigError("aliases must be an object");
    for (const [alias, target] of Object.entries(raw.aliases)) {
      const to = str(target, `aliases.${alias}`);
      if (!modelIds.has(to)) throw new ConfigError(`alias "${alias}" points at unknown model "${to}"`);
      if (modelIds.has(alias)) throw new ConfigError(`alias "${alias}" collides with a model id`);
      aliases[alias] = to;
    }
  }

  const policyRaw = isObj(raw.policy) ? raw.policy : {};
  const homeEngine =
    policyRaw.home_engine === null || policyRaw.home_engine === undefined
      ? null
      : str(policyRaw.home_engine, "policy.home_engine");
  if (homeEngine !== null && !engineNames.has(homeEngine)) {
    throw new ConfigError(`policy.home_engine "${homeEngine}" is not a declared engine`);
  }

  const policy: PolicyConfig = {
    homeEngine,
    guestIdleEvictS: int(policyRaw.guest_idle_evict_s ?? 600, "policy.guest_idle_evict_s", 0),
    maxWaitS: int(policyRaw.max_wait_s ?? 0, "policy.max_wait_s", 0),
    keepaliveCommentS: int(policyRaw.keepalive_comment_s ?? 15, "policy.keepalive_comment_s", 0),
    readyPollS: int(policyRaw.ready_poll_s ?? 5, "policy.ready_poll_s", 1),
    readyTimeoutS: engineNumberMap(policyRaw.ready_timeout_s, "policy.ready_timeout_s", engineNames, 1, 86400),
    requiredMemMb: engineNumberMap(policyRaw.required_mem_mb, "policy.required_mem_mb", engineNames, 0, 1 << 22),
    reclaimTimeoutS: int(policyRaw.reclaim_timeout_s ?? 120, "policy.reclaim_timeout_s", 0),
    engineIdleTimeoutS: int(policyRaw.engine_idle_timeout_s ?? 900, "policy.engine_idle_timeout_s", 0),
    startRetries: int(policyRaw.start_retries ?? 1, "policy.start_retries", 0, 5),
  };

  return { listen, policy, engines, models, aliases };
}

/**
 * Where the config lives when no path was given on the command line, in the
 * order they are tried. `loader.jsonc` next to the working directory is the
 * development case; /etc/llm-loader/loader.jsonc is the installed case that
 * deploy/README.md tells operators to create.
 *
 * A relative name alone is not enough. It resolves against the process's working
 * directory, which under systemd is WorkingDirectory, so the installed path must
 * appear in this list. Do not work around a missing config by symlinking it into
 * the install tree: `rsync --delete` removes it at the next deploy.
 */
export const CONFIG_CANDIDATES = ["loader.jsonc", "/etc/llm-loader/loader.jsonc"];

/** `exists` is injected so the ordering is testable without touching the disk. */
export function resolveConfigPath(explicit: string, exists: (p: string) => boolean): string {
  if (explicit) return explicit;
  for (const candidate of CONFIG_CANDIDATES) {
    if (exists(candidate)) return candidate;
  }
  throw new ConfigError(
    `no config file given and none found. Tried:\n${CONFIG_CANDIDATES.map((c) => `  ${c}`).join(
      "\n",
    )}\nPass the path explicitly: llm-loader /etc/llm-loader/loader.jsonc`,
  );
}

export async function loadConfig(path: string): Promise<LoaderConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read ${path}: ${(err as Error).message}`);
  }
  const stripped = stripJsonComments(text);

  // Before parsing, not after: JSON.parse resolves a repeated key by keeping the
  // last value and saying nothing, so the earlier one is gone by the time there
  // is an object to inspect. This project's own example config lost a working
  // log path that way, to a placeholder written below it.
  const dupes = duplicateKeys(stripped);
  if (dupes.length) {
    const listed = dupes.map((d) => `  line ${d.line}: "${d.key}" is set twice`).join("\n");
    throw new ConfigError(
      `${path} has duplicate keys. JSON keeps only the last value and reports no error, ` +
        `so the earlier one is silently discarded:\n${listed}\n` +
        `Remove the copy you do not mean.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    throw new ConfigError(`${path} is not valid JSONC: ${(err as Error).message}`);
  }
  return validateConfig(parsed);
}
