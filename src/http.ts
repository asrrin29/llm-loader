// http.ts - request handling: routing, authentication, error responses.
//
// Routing table (PLAN.md 5b):
//   /v1/* except /v1/models        -> the engine that owns the requested model
//   /v1/models, /health, /loader/* -> the loader itself
//   everything else, incl. WS      -> the resident engine, or the status page if none
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import type { LoaderConfig } from "./config.ts";
import type { GpuMemory, MemoryProbes, MemSnapshot } from "./mem.ts";
import { Scheduler, LoaderError, UnknownModelError } from "./scheduler.ts";
import { faviconSvg } from "./icons.ts";
import {
  proxyHttp,
  proxyWebSocket,
  upstreamUrl,
  readJsonBody,
  RequestBodyTooLargeError,
  readFormOrJsonBody,
  controlForms,
} from "./proxy.ts";
import { statusPage } from "./status-page.ts";
import { info, warn, debug } from "./log.ts";

export interface RequestDeps {
  config: LoaderConfig;
  scheduler: Scheduler;
  /**
   * Read-only memory probe, used only to draw the memory rail on the status
   * page. Optional so a caller with no /proc access still gets a page: the rail
   * is omitted rather than the request failing.
   */
  mem?: { availableMb(): Promise<number> };
  /**
   * System and GPU memory, for the bars on the status page and the figures in
   * /loader/state. Separate from `mem`, which is the swap gate's reader: the gate
   * only needs MemAvailable, and a display probe must not be mistaken for input to
   * that decision. Optional, so a host without /proc still gets a page.
   */
  memory?: MemoryProbes;
  /** Recent lifecycle decisions, newest first, for /loader/events. */
  events: Array<{ at: number; level: string; message: string; fields?: Record<string, unknown> }>;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "host"]);

/** Constant-time compare, so a wrong key does not leak its position by timing. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Decode the credential out of an `Authorization: Basic` header.
 *
 * Browsers cannot set an Authorization header by hand, so without Basic the
 * loader's keyed surface (notably `/`, the engine dashboard) is unreachable from
 * a browser at all. Basic is no weaker than Bearer here: both send the key in
 * cleartext over plain HTTP, and the deployment is loopback by default.
 *
 * A browser sends `user:pass`, and its dialog gives no hint which half a bare
 * API key belongs in. Both halves are returned as candidates, so a key entered
 * in either field works. Choosing one half fails: reading only the part after the
 * colon rejects `user:`, and preferring the second half rejects `user:junk`.
 *
 * Returning candidates rather than deciding here also keeps this function free of
 * the configured keys; the caller compares each candidate against them.
 */
function basicCandidates(headerValue: string): string[] {
  const encoded = headerValue.slice(6).trim();
  if (!encoded) return [];
  // No try/catch: Node's base64 decoding is lenient rather than strict - it
  // ignores invalid characters and yields an empty or mojibake string (checked:
  // "!!!" -> "", "not base64!!" -> bytes that match nothing). So malformed input
  // cannot throw here; it either filters out below or simply fails to match a
  // key. Both end in the same 401.
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  const parts = colon === -1 ? [decoded] : [decoded.slice(0, colon), decoded.slice(colon + 1)];
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * One WWW-Authenticate field-line may list several schemes (RFC 9110 permits a
 * comma-separated list), so both challenges are sent together. Bearer keeps API
 * clients on the scheme this service is designed around; Basic is what makes a
 * browser open a login box.
 */
const AUTH_CHALLENGE = 'Basic realm="llm-loader", Bearer';

export function authorize(req: IncomingMessage, config: LoaderConfig): { ok: boolean; reason?: string } {
  const keys = config.listen.apiKey;
  if (!keys || keys.length === 0) return { ok: true };

  const header = req.headers.authorization ?? "";
  let supplied = "";
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) {
    supplied = header.slice(7).trim();
  } else if (typeof header === "string" && header.toLowerCase().startsWith("basic ")) {
    const candidates = basicCandidates(header);
    if (candidates.some((c) => keys.some((k) => timingSafeEqualStr(c, k)))) return { ok: true };
    return { ok: false, reason: candidates.length ? "invalid API key" : "malformed Basic credential" };
  }
  if (!supplied) {
    // Some clients send x-api-key (Anthropic convention) - accept it too.
    const alt = req.headers["x-api-key"];
    if (typeof alt === "string") supplied = alt.trim();
  }
  if (!supplied) return { ok: false, reason: "missing bearer token" };
  const match = keys.some((k) => timingSafeEqualStr(supplied, k));
  return match ? { ok: true } : { ok: false, reason: "invalid API key" };
}

function json(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function errorBody(message: string, type = "loader_error"): unknown {
  return { error: { message, type, code: null } };
}

/**
 * Map a scheduler failure to an OpenAI-shaped error. The status and Retry-After
 * matter: an engine that is not loaded is a 503 the client should retry, while a bad model name
 * is a 400 it should never retry.
 */
function respondError(res: ServerResponse, err: unknown, requestId: string): void {
  if (err instanceof UnknownModelError) {
    json(res, 400, { error: { message: err.message, type: "invalid_request_error", code: "model_not_found" } });
    return;
  }
  if (err instanceof LoaderError) {
    const headers: Record<string, string> = {};
    if (err.retryAfterS) headers["retry-after"] = String(err.retryAfterS);
    json(res, err.status, errorBody(err.message), headers);
    return;
  }
  warn("unhandled request error", { error: (err as Error).message, stack: (err as Error).stack, request_id: requestId });
  json(res, 500, errorBody(`internal loader error: ${(err as Error).message}`));
}

/**
 * Read both memory pools for display. Each figure is reported on its own: a host
 * with no readable GPU still gets a system bar, and a host that cannot read
 * /proc still gets a GPU bar. A page that fails because one file was unreadable is
 * worse than a page missing one bar.
 */
async function readMemory(deps: RequestDeps): Promise<{ system: MemSnapshot | null; gpu: GpuMemory | null }> {
  if (!deps.memory) return { system: null, gpu: null };
  const [sysRes, gpuRes] = await Promise.allSettled([deps.memory.system(), deps.memory.gpu()]);
  if (sysRes.status === "rejected") {
    warn("memory probe failed", { probe: "system", error: (sysRes.reason as Error).message });
  }
  if (gpuRes.status === "rejected") {
    warn("memory probe failed", { probe: "gpu", error: (gpuRes.reason as Error).message });
  }
  return {
    system: sysRes.status === "fulfilled" ? sysRes.value : null,
    gpu: gpuRes.status === "fulfilled" ? gpuRes.value : null,
  };
}

/**
 * The three manual controls: unload, stop, start.
 *
 * Each is reachable two ways. A browser form posts `application/x-www-form-urlencoded`
 * or nothing at all; a script posts JSON. The answer differs for the same reason:
 * a browser gets a 303 back to the page it came from, so the browser does not
 * re-post when it is reloaded, and a script gets JSON describing what happened.
 *
 * The `engine` field is honoured by "start" only. Unload and stop always act on
 * the resident engine, because that is the only engine either action applies to.
 */
async function handleControl(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RequestDeps,
  action: "unload" | "stop" | "start",
): Promise<void> {
  const fields = await readFormOrJsonBody(req);
  // A browser form post is a navigation, so its answer has to be a page. A script
  // posts with an explicit content type and wants JSON. The header that records
  // this is set by the browser itself, so the distinction does not depend on the
  // request having a body or on a content type being present.
  const fromBrowser =
    String(req.headers["sec-fetch-mode"] ?? "") === "navigate" ||
    String(req.headers["accept"] ?? "").includes("text/html");

  let result: Record<string, unknown>;
  try {
    if (action === "unload") {
      const done = await deps.scheduler.unloadModel();
      deps.events.unshift({ at: Date.now(), level: "info", message: `unloaded the model on ${done.engine} (requested from the page)` });
      result = { unloaded: done.engine };
    } else if (action === "stop") {
      const stopped = await deps.scheduler.stopByRequest();
      const resident = deps.scheduler.status().resident;
      deps.events.unshift({
        at: Date.now(),
        level: stopped.ok ? "info" : "warn",
        message: stopped.ok ? "stopped the resident engine (requested from the page)" : `stop refused: ${stopped.detail}`,
      });
      result = { stopped: stopped.ok, resident, ...(stopped.ok ? {} : { detail: stopped.detail }) };
    } else {
      const status = deps.scheduler.status();
      const engine = fields.engine ?? status.homeEngine;
      if (!engine) {
        json(res, 400, errorBody("no engine named and no home engine configured", "invalid_request_error"));
        return;
      }
      await deps.scheduler.startEngine(engine);
      deps.events.unshift({ at: Date.now(), level: "info", message: `started ${engine} (requested from the page)` });
      result = { started: engine };
    }
  } catch (err) {
    // Recorded either way, because the page a person reads after a failed control
    // is the status page, and its event list is where the reason belongs.
    deps.events.unshift({
      at: Date.now(),
      level: "warn",
      message: `${action} failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    if (fromBrowser) {
      respondControlError(res, err);
      return;
    }
    throw err;
  }

  if (fromBrowser) {
    // Return the browser to the loader's own page rather than the engine's: after
    // a stop the engine has no page to show, and after an unload the loader's page
    // is the one that says what happened. 303 so a reload does not repeat the post.
    res.writeHead(303, { location: "/loader/status" });
    res.end();
    return;
  }
  json(res, 200, result);
}

/**
 * A browser has no way to show a JSON error body, so a failed control answers with
 * the loader's own page. The reason is in the event list the page already renders,
 * which is where a person looks for "why didn't that work".
 */
function respondControlError(res: ServerResponse, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  const body = `<!doctype html><meta charset=utf-8><title>llm-loader</title>
<body style="font:16px system-ui;margin:2rem;max-width:44rem">
<p><strong>That did not work.</strong> ${escapeText(message)}</p>
<p><a href="/loader/status">Back to the engine page</a></p>
</body>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function escapeText(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string);
}

function shortRequestId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Rewrite the model field to what the upstream actually calls it. Returns a
 * string so callers can measure it and forward it verbatim. */
function rewriteModelBody(body: unknown, upstreamModel: string): string {
  const parsed =
    typeof body === "string" ? (JSON.parse(body) as Record<string, unknown>) : (body as Record<string, unknown>);
  parsed.model = upstreamModel;
  return JSON.stringify(parsed);
}

/**
 * /v1/models with a non-standard `state` field so a client can see which models
 * are not loaded before paying for a switch. Standard fields stay standard.
 */
function renderModels(scheduler: Scheduler): unknown {
  const status = scheduler.status();
  return {
    object: "list",
    data: status.models.map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: m.ownedBy,
      // Non-standard, additive: clients that ignore unknown fields are unaffected.
      state: m.state,
      engine: m.engine,
      context_length: m.contextLength,
    })),
  };
}

async function handleChatCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RequestDeps,
  requestId: string,
  path: string,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    // A body over the limit is a different fault from a body that cannot be
    // parsed, and the caller needs to know which: one is fixed by sending less,
    // the other by sending valid JSON. 413 names the limit it exceeded.
    if (err instanceof RequestBodyTooLargeError) {
      // `type` is the OpenAI category a client library switches on; `code` names
      // this specific limit. Both follow the shape used for other loader errors.
      json(res, 413, {
        error: {
          message: `request body exceeds ${err.maxBytes} bytes`,
          type: "invalid_request_error",
          code: "request_body_too_large",
        },
      });
      return;
    }
    json(res, 400, errorBody(`could not read request body: ${(err as Error).message}`));
    return;
  }
  const asked = (body as Record<string, unknown>)?.model;
  if (typeof asked !== "string" || !asked) {
    json(res, 400, { error: { message: "a 'model' is required", type: "invalid_request_error", param: "model", code: null } });
    return;
  }

  const wantsStream = Boolean((body as Record<string, unknown>)?.stream);
  info("chat request", { model: asked, stream: wantsStream, request_id: requestId });

  // Resolve first, so the alias/lookup is decided BEFORE the engine may be
  // swapped: a bad model name must never pay for a swap on the way to a 400.
  const model = deps.scheduler.resolveModel(asked);
  if (!model) throw new UnknownModelError(asked, deps.scheduler.modelList().map((m) => m.id));

  const handle = await deps.scheduler.acquire(asked, { id: requestId, requested: asked });
  const target = upstreamUrl(handle.config.baseUrl, path);
  const upstreamBody = rewriteModelBody(body, model.upstreamModel);

  // Keepalive: while the loader holds the request for a model that is loading, emit SSE
  // comments so intermediaries do not time out. fetch() cannot send 102, so this
  // is the portable version of the same idea.
  let keepalive: NodeJS.Timeout | undefined;
  if (wantsStream && deps.config.policy.keepaliveCommentS > 0) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-request-id": requestId });
    keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(": loading\n\n");
    }, deps.config.policy.keepaliveCommentS * 1000);
  }

  let status = 0;
  try {
    status = await proxyHttp(req, res, target, {
      // We buffered and rewrote the body, so send that: the request stream is
      // already consumed and cannot be piped a second time.
      body: upstreamBody,
      setHeaders: {
        ...handle.adapter.authHeaders(),
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(upstreamBody)),
      },
      dropHeaders: ["content-length", "content-type"],
      // An engine that stops producing output must eventually give the request
      // back. The request is what holds the engine, so a request that never ends
      // prevents every other engine from being started.
      idleTimeoutMs: deps.config.policy.engineIdleTimeoutS * 1000,
      onUpstreamFailure: (reason) => {
        if (reason !== "idle_timeout") return;
        deps.events.unshift({
          at: Date.now(),
          level: "warn",
          message: `${handle.config.name} stopped responding to request ${requestId}; the request was released`,
        });
      },
    });
  } finally {
    if (keepalive) clearInterval(keepalive);
    // release() is synchronous, so it belongs in finally: an upstream error must
    // never leave a phantom request holding an engine open forever.
    deps.scheduler.release(handle.config.name, requestId);
  }

  if (status === -1) {
    // Upstream died mid-request. If nothing was written yet, say so plainly;
    // if a stream was already open, the truncation IS the signal.
    if (!res.headersSent) {
      json(res, 502, errorBody(`engine ${handle.config.name} did not answer; it may have crashed under load`), {
        "retry-after": "30",
      });
    } else {
      res.end();
    }
  }

  // Idle policy runs after the request completes, never during it.
  const evicted = await deps.scheduler.evictIdle();
  if (evicted.evicted) {
    info("idle eviction", { engine: evicted.evicted });
    deps.events.unshift({ at: Date.now(), level: "info", message: `evicted ${evicted.evicted} on idle` });
  }
}

/** Which engine's dashboard owns `/` right now. */
function residentBaseUrl(deps: RequestDeps): string | null {
  const name = residentName(deps);
  if (!name) return null;
  return deps.scheduler.engines.get(name)?.config.baseUrl ?? null;
}

function residentName(deps: RequestDeps): string | null {
  return deps.scheduler.status().resident;
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RequestDeps,
): Promise<void> {
  const requestId = shortRequestId();
  const rawUrl = req.url ?? "/";
  const url = new URL(rawUrl, `http://${req.headers.host ?? "127.0.0.1"}`);
  const path = url.pathname;

  const isLoaderOwned =
    path === "/v1/models" || path === "/health" || path.startsWith("/loader/") || path === "/favicon.ico";

  // The loader's own endpoints need no key; /loader/* is where you find
  // out why something is refusing to load, so gating it would defeat the point.
  if (!isLoaderOwned) {
    const auth = authorize(req, deps.config);
    if (!auth.ok) {
      json(res, 401, errorBody(`unauthorized: ${auth.reason}`), { "www-authenticate": AUTH_CHALLENGE });
      return;
    }
  }

  try {
    if (path === "/health") {
      const st = deps.scheduler.status();
      json(res, 200, { status: "ok", service: "llm-loader", resident: st.resident, engines: st.engines.length });
      return;
    }

    if (path === "/v1/models") {
      json(res, 200, renderModels(deps.scheduler));
      return;
    }

    if (path === "/loader/state") {
      // The scheduler's own view, plus the live MemAvailable it would compare
      // against. Each engine carries the floor it needs; this is the number it is
      // measured against. Reading memory cannot make the status endpoint fail:
      // a status page that 500s because /proc/meminfo was unreadable is worse
      // than one missing a number.
      const { system, gpu } = await readMemory(deps);
      // `availableMb` stays at the top level next to the fuller `system` object.
      // It is the figure the docs and existing scripts read, and renaming it would
      // break them for no gain.
      json(res, 200, {
        ...deps.scheduler.status(),
        memory: { availableMb: system?.availableMb ?? null, system, gpu },
      });
      return;
    }

    if (path === "/loader/events") {
      json(res, 200, { events: deps.events.slice(0, 100) });
      return;
    }

    if (path === "/loader/icon.svg" && req.method === "GET") {
      // A permanent address, for the same reason /loader/status has one: `/` is
      // the running engine's address, so an icon there cannot be relied on. An
      // engine's own page declares its own icon, and a browser uses that first.
      res.writeHead(200, {
        "content-type": "image/svg+xml",
        "content-length": Buffer.byteLength(faviconSvg),
        // The bytes never change, and this page is opened repeatedly.
        "cache-control": "public, max-age=86400",
      });
      res.end(faviconSvg);
      return;
    }

    if (path === "/loader/status") {
      // The loader's own page, at a permanent address. `/` cannot be that
      // address: when an engine is resident `/` is *that engine's* dashboard, so
      // with a home engine enabled at boot the loader's page was unreachable in
      // practice - it only appeared while nothing was loaded. Under the /loader/
      // prefix it is also unauthenticated, like the rest of the diagnostic
      // surface (see the note above the auth gate), which is what makes it
      // reachable from a browser with no key at all.
      const { system, gpu } = await readMemory(deps);
      const html = statusPage(deps.scheduler, deps.events, system, gpu);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }

    if (path === "/loader/switch" && req.method === "POST") {
      const body = (await readJsonBody(req)) as { model?: string };
      if (!body?.model) {
        json(res, 400, errorBody("expected {\"model\": \"...\"}", "invalid_request_error"));
        return;
      }
      const handle = await deps.scheduler.warm(body.model);
      deps.events.unshift({ at: Date.now(), level: "info", message: `pre-warmed ${body.model} on ${handle.config.name}` });
      json(res, 200, { warmed: body.model, engine: handle.config.name });
      return;
    }

    if (path === "/loader/evict" && req.method === "POST") {
      const res2 = await deps.scheduler.evict("manual");
      if (res2.evicted) deps.events.unshift({ at: Date.now(), level: "info", message: `evicted ${res2.evicted} (manual)` });
      json(res, 200, { evicted: res2.evicted, stopped: res2.stopped });
      return;
    }

    if (path === "/loader/unload" && req.method === "POST") {
      await handleControl(req, res, deps, "unload");
      return;
    }

    if (path === "/loader/stop" && req.method === "POST") {
      await handleControl(req, res, deps, "stop");
      return;
    }

    if (path === "/loader/start" && req.method === "POST") {
      await handleControl(req, res, deps, "start");
      return;
    }

    if (path === "/v1/chat/completions" || path === "/v1/completions" || path === "/v1/embeddings") {
      await handleChatCompletion(req, res, deps, requestId, path);
      return;
    }

    // Anything else is the engine's own surface (dashboard, /api/*, docs).
    const base = residentBaseUrl(deps);
    if (base) {
      const handle = deps.scheduler.engines.get(residentName(deps)!);
      const status = await proxyHttp(req, res, upstreamUrl(base, rawUrl), {
        rewriteOrigin: true,
        // Dashboards call the engine's own authenticated endpoints, so the
        // engine's key has to be supplied here too.
        setHeaders: handle?.adapter.authHeaders() ?? {},
        // The engine's dashboard is the page a person is looking at when the model
        // is loaded, so that is where the controls to release it belong.
        injectHtml: controlForms(handle?.config.unloadPath != null),
      });
      if (status === -1) {
        json(res, 502, errorBody(`resident engine did not answer on ${base}`), { "retry-after": "10" });
      }
      return;
    }

    if (path === "/" || req.headers.accept?.includes("text/html")) {
      // The same page as /loader/status, reached at `/` because nothing is
      // resident to take that address.
      const { system, gpu } = await readMemory(deps);
      const html = statusPage(deps.scheduler, deps.events, system, gpu);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }

    json(res, 404, errorBody(`no engine is resident and the loader has no route for ${path}`, "not_found_error"));
  } catch (err) {
    respondError(res, err, requestId);
  }
}

/**
 * A WS upgrade is a dashboard's live data. Route it by the same rule as `/`:
 * to the resident engine, or reject cleanly when nothing is resident.
 */
export function handleUpgrade(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  deps: RequestDeps,
): void {
  const path = (req.url ?? "/").split("?")[0];
  const base = residentBaseUrl(deps);
  if (!base) {
    debug("websocket rejected: nothing resident", { path });
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  proxyWebSocket(
    req,
    socket,
    head,
    upstreamUrl(base, req.url ?? "/"),
    (err) => warn("websocket proxy failed", { path, error: err.message }),
    deps.scheduler.engines.get(residentName(deps)!)?.adapter.authHeaders() ?? {},
  );
}
