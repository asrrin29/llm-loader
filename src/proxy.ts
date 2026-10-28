// proxy.ts - root passthrough for engine dashboards, plus the API forward path.
//
// Two things make root passthrough correct, and they are the whole trick:
//   - rewrite Host so the engine does not reject a request for a foreign host;
//   - rewrite Origin/Referer to the UPSTREAM origin, because a dashboard's own
//     fetch('/api/status') carries Origin: http://127.0.0.1:8123 to a server
//     that believes it is on :8124, and a same-origin check on the engine side
//     would reject it.
// Rewriting two request headers is safe. Rewriting HTML is not - absolute asset
// paths, hashed filenames and service workers all survive it badly - so we do not.
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { ServerResponse } from "node:http";
import net from "node:net";
import type { Socket } from "node:net";
import { Buffer } from "node:buffer";
import { debug, warn } from "./log.ts";

/** Hop-by-hop headers must not be forwarded (RFC 9110 7.6.1). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  // Set per-request by node's http client; forwarding the client's value breaks
  // chunked bodies and can produce a doubled Content-Length.
  "content-length",
  "host",
]);

/**
 * The loader owns upstream authentication. A client's Authorization is a
 * credential for the LOADER; forwarding it to an engine would either be
 * rejected (Strata validates its own key) or, worse, accepted by an engine that
 * happens to share the value. So it is always dropped and the engine's own key
 * is injected instead.
 */
const CLIENT_ONLY_AUTH = new Set(["authorization"]);

export interface ProxyOptions {
  /** Extra headers to set on the upstream request (auth, model rewrite, etc). */
  setHeaders?: Record<string, string>;
  /** Headers to drop entirely from the forwarded request. */
  dropHeaders?: string[];
  /**
   * Rewrite Origin/Referer to the upstream origin. True for dashboards, false
   * when forwarding an API call where the caller's origin is not the story.
   */
  rewriteOrigin?: boolean;
  /**
   * Send this instead of piping the client's request. Required whenever the
   * caller has already consumed the request stream (we buffer and rewrite JSON
   * bodies): piping an ended stream sends no body and no terminating chunk, so
   * the upstream waits for a request that will never finish.
   */
  body?: string | Buffer;
}

function buildUpstreamHeaders(req: IncomingMessage, target: URL, opts: ProxyOptions): Record<string, string> {
  const out: Record<string, string> = {};
  const drop = new Set((opts.dropHeaders ?? []).map((h) => h.toLowerCase()));

  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || CLIENT_ONLY_AUTH.has(lower) || drop.has(lower)) continue;
    if (Array.isArray(value)) out[name] = value.join(", ");
    else if (value !== undefined) out[name] = value;
  }

  out["host"] = target.host;
  if (opts.rewriteOrigin) {
    const origin = `${target.protocol}//${target.host}`;
    if (out["origin"]) out["origin"] = origin;
    if (out["referer"]) {
      try {
        const ref = new URL(out["referer"]);
        out["referer"] = `${origin}${ref.pathname}${ref.search}`;
      } catch {
        delete out["referer"];
      }
    }
    // A dashboard that enforces same-origin by Host alone also needs this off.
    if (out["sec-fetch-site"]) out["sec-fetch-site"] = "same-origin";
  }

  for (const [k, v] of Object.entries(opts.setHeaders ?? {})) out[k] = v;
  return out;
}

/** Copy selected response headers back. Used for both API and dashboard traffic. */
const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "cache-control",
  "retry-after",
  "www-authenticate",
  "location",
  "set-cookie",
  "x-request-id",
];

/**
 * Forward one HTTP request upstream and stream the reply back.
 * Returns the upstream status, or -1 if the upstream could not be reached.
 */
export async function proxyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  target: URL,
  opts: ProxyOptions = {},
): Promise<number> {
  const headers = buildUpstreamHeaders(req, target, opts);

  return new Promise((resolve) => {
    const upstream = httpRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers,
      },
      (upRes) => {
        // Headers may already be on the wire: for a streamed request the loader
        // starts the SSE response itself so intermediaries do not time out during
        // a cold load. In that case the body still has to be forwarded - an early
        // return here would silently discard the engine's answer.
        if (!res.headersSent) {
          const outHeaders: Record<string, string | string[]> = {};
          for (const h of FORWARD_RESPONSE_HEADERS) {
            const v = upRes.headers[h];
            if (v !== undefined) outHeaders[h] = v as string | string[];
          }
          res.writeHead(upRes.statusCode ?? 502, outHeaders);
        }
        upRes.pipe(res);
        upRes.on("end", () => resolve(upRes.statusCode ?? 502));
        upRes.on("error", (err) => {
          warn("upstream stream error", { url: target.href, error: err.message });
          resolve(-1);
        });
      },
    );

    upstream.on("error", (err) => {
      // Client gone, or engine not listening. Both are expected; neither is a crash.
      debug("upstream request failed", { url: target.href, error: err.message });
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `upstream unreachable: ${err.message}` } }));
      }
      resolve(-1);
    });

    // The client hanging up should cancel the upstream work, not orphan it.
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });

    // A caller that already buffered the body must hand it over explicitly;
    // req.pipe() on a consumed stream would stall the upstream forever.
    if (opts.body !== undefined) upstream.end(opts.body);
    else req.pipe(upstream);
  });
}

/**
 * WebSocket passthrough. fetch() cannot proxy an upgrade, so this is hand-built:
 * open a TCP connection to the upstream, replay the client's upgrade request
 * verbatim with rewritten Host/Origin, then pipe both directions raw.
 *
 * Piping raw bytes after the handshake is what makes it correct - no framing, no
 * re-encoding, so permessage-deflate, subprotocols and ping/pong all pass through
 * untouched without us understanding any of them.
 */
export function proxyWebSocket(
  req: IncomingMessage,
  client: Socket,
  head: Buffer,
  target: URL,
  onUpstreamError?: (err: Error) => void,
  authHeaders: Record<string, string> = {},
): void {
  const upstream = net.connect(Number(target.port), target.hostname);

  const cleanup = () => {
    client.destroy();
    upstream.destroy();
  };

  upstream.setTimeout(10_000, () => {
    warn("websocket upstream handshake timed out", { url: target.href });
    cleanup();
  });
  upstream.on("error", (err) => {
    debug("websocket upstream error", { url: target.href, error: err.message });
    onUpstreamError?.(err);
    cleanup();
  });
  client.on("error", cleanup);
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());

  upstream.on("connect", () => {
    const headers: string[] = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (lower === "host") continue; // rewritten below
      if (lower === "origin" || lower === "referer") continue; // rewritten below
      if (CLIENT_ONLY_AUTH.has(lower)) continue; // replaced by the engine's own key
      if (Array.isArray(value)) for (const v of value) headers.push(`${name}: ${v}`);
      else if (value !== undefined) headers.push(`${name}: ${value}`);
    }
    headers.push(`Host: ${target.host}`);
    for (const [k, v] of Object.entries(authHeaders)) headers.push(`${k}: ${v}`);
    const origin = `${target.protocol}//${target.host}`;
    if (req.headers.origin) headers.push(`Origin: ${origin}`);
    if (req.headers.referer) {
      try {
        headers.push(`Referer: ${origin}${new URL(req.headers.referer).pathname}`);
      } catch {
        /* drop a malformed referer rather than fail the handshake */
      }
    }
    headers.push("", "");

    // Anything already read off the socket belongs to the first frame.
    const preamble = headers.join("\r\n");
    upstream.write(head && head.length > 0 ? Buffer.concat([Buffer.from(preamble, "utf8"), head]) : preamble);

    // From here neither side interprets the bytes; both sides own their frames.
    client.pipe(upstream);
    upstream.pipe(client);
  });
}

/** Build the upstream URL for a proxied path. */
export function upstreamUrl(baseUrl: string, pathWithQuery: string): URL {
  return new URL(pathWithQuery, baseUrl);
}

/** Buffer a request body safely; oversized bodies are rejected, not swapped. */
export async function readJsonBody(req: IncomingMessage, maxBytes = 1 << 20): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error(`request body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}
