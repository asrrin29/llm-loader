// http.ts - the front door: routing, auth, error mapping.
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
import { Scheduler, LoaderError, UnknownModelError } from "./scheduler.ts";
import { proxyHttp, proxyWebSocket, upstreamUrl, readJsonBody } from "./proxy.ts";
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
 * Which half of the credential is the key? A browser always sends `user:pass`,
 * and the dialog gives no hint which half this key belongs in, so BOTH halves
 * are offered as candidates. Observed on a running server rather than assumed:
 * taking only the part after the colon made `-u key:` a 401 while `-u :key`
 * worked, and preferring the password half made `-u key:junk` a 401 too.
 *
 * Returning every candidate rather than guessing one also keeps the choice out
 * of this function: the caller compares each against the configured keys.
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
 * Both challenges in one field-line is valid HTTP (RFC 9110 permits a
 * comma-separated list of auth-schemes), and Node joins an array header to this
 * same form - verified locally rather than assumed. Bearer keeps API clients
 * pointed at the scheme this service is designed around; Basic is what makes a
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
 * matter: a cold engine is a 503 the client should retry, while a bad model name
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
 * are cold before paying for a swap. Standard fields stay standard.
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

  const handle = await deps.scheduler.acquire(asked);
  const target = upstreamUrl(handle.config.baseUrl, path);
  const upstreamBody = rewriteModelBody(body, model.upstreamModel);

  // Keepalive: while the loader holds the request for a cold load, emit SSE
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
    });
  } finally {
    if (keepalive) clearInterval(keepalive);
    // release() is synchronous, so it belongs in finally: an upstream error must
    // never leave a phantom request holding an engine open forever.
    deps.scheduler.release(handle.config.name);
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

  // The loader's own control surface needs no key; /loader/* is where you find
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
      let availableMb: number | null = null;
      try {
        availableMb = (await deps.mem?.availableMb()) ?? null;
      } catch (err) {
        debug("state: memory probe failed", { error: (err as Error).message });
      }
      json(res, 200, { ...deps.scheduler.status(), memory: { availableMb } });
      return;
    }

    if (path === "/loader/events") {
      json(res, 200, { events: deps.events.slice(0, 100) });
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
      let memAvailableMb: number | null = null;
      try {
        memAvailableMb = (await deps.mem?.availableMb()) ?? null;
      } catch (err) {
        // A status page that 500s because it could not read /proc/meminfo is
        // worse than one missing a bar. Log it, serve the page.
        warn("status page: memory probe failed", { error: (err as Error).message });
      }
      const html = statusPage(deps.scheduler, deps.events, memAvailableMb);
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
      });
      if (status === -1) {
        json(res, 502, errorBody(`resident engine did not answer on ${base}`), { "retry-after": "10" });
      }
      return;
    }

    if (path === "/" || req.headers.accept?.includes("text/html")) {
      const html = statusPage(deps.scheduler, deps.events);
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
