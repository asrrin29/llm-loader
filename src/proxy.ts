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
  /**
   * Insert this into an HTML response before `</body>`. Used to add the loader's
   * controls to an engine's own dashboard, which the loader did not write. The
   * proxy does not decide what is inserted; it only decides whether it is safe
   * to touch the body at all.
   */
  injectHtml?: string;
}

/**
 * Largest HTML body the loader will buffer in order to insert something into it.
 * A dashboard page is small; anything larger is a download or a data endpoint and
 * is passed through untouched.
 */
const MAX_INJECT_BYTES = 256 * 1024;

function isHtml(contentType: string | string[] | undefined): boolean {
  const value = Array.isArray(contentType) ? contentType[0] : contentType;
  return typeof value === "string" && value.toLowerCase().startsWith("text/html");
}

/**
 * The loader's controls, as plain HTML forms.
 *
 * No script and no stylesheet. An engine's page may send a Content-Security-Policy
 * that refuses inline scripts and inline styles; a form with a method and an action
 * is not affected by either, so the controls work on a page the loader does not
 * control. The form posts to the loader, not to the engine: the response reached
 * the browser from the loader's origin, so it is a same-origin post and needs no
 * cross-origin handling.
 */
export function controlForms(supportsUnload: boolean): string {
  const unload = supportsUnload
    ? '<form method="post" action="/loader/unload"><button type="submit">Unload model</button></form>'
    : "";
  // The third control opens the loader's own page. It is a GET form rather than a
  // link so it looks like the other two: the block carries no stylesheet, because
  // an engine's Content-Security-Policy can refuse inline styles.
  return `
<div id="llm-loader-controls">${unload}
<form method="post" action="/loader/stop"><button type="submit">Stop engine</button></form>
<form method="get" action="/loader/status"><button type="submit">Loader status</button></form>
</div>`;
}

/**
 * Insert `block` immediately before the closing body tag, matched
 * case-insensitively. Returns null when there is no such tag, which means the
 * page is not a document the loader should add anything to.
 *
 * The last occurrence is used: a page that mentions `</body>` inside a script or
 * a string should still receive the controls in the real document.
 */
export function insertBeforeClosingBody(html: string, block: string): string | null {
  const all = [...html.matchAll(/<\/body\s*>/gi)];
  if (all.length === 0) return null;
  const last = all[all.length - 1];
  return html.slice(0, last.index) + block + html.slice(last.index);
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
  // A compressed body is streamed through undecoded, so this header has to travel
  // with it. Dropping it leaves the browser holding bytes it is not told are
  // compressed.
  "content-encoding",
  // A response that varies by Accept-Encoding is cached per encoding; without this
  // a shared cache can serve a gzipped body to a client that cannot decode it.
  "vary",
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
        // Inserting into a page means holding the whole body before sending any
        // of it, so it is limited to an uncompressed HTML document and to a fixed
        // number of bytes. A body larger than that is streamed through unchanged.
        // `content-length` is not required: most servers send HTML chunked, with no
        // declared length at all, and requiring one would skip the pages this is
        // meant for.
        const canInject =
          opts.injectHtml !== undefined &&
          !res.headersSent &&
          isHtml(upRes.headers["content-type"]) &&
          upRes.headers["content-encoding"] === undefined;

        if (canInject) {
          pipeWithInjection(upRes, res, opts.injectHtml!, () => resolve(upRes.statusCode ?? 502));
          upRes.on("error", (err) => {
            warn("upstream stream error", { url: target.href, error: err.message });
            resolve(-1);
          });
          return;
        }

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
/**
 * Copy an HTML response through, inserting `block` before its closing body tag.
 *
 * The body is buffered only while it stays under MAX_INJECT_BYTES. A page that
 * turns out to be larger is not rejected: the bytes already buffered are written
 * out and the rest is streamed as it arrives, so the client receives the engine's
 * page exactly as the engine sent it, minus the insertion. That keeps the size
 * limit a memory bound on the loader rather than a rule the engine has to obey.
 *
 * Headers are held back until the size is known, because inserting changes the
 * content length and the response must not be committed before then.
 */
function pipeWithInjection(
  upRes: http.IncomingMessage,
  res: ServerResponse,
  block: string,
  done: () => void,
): void {
  const chunks: Buffer[] = [];
  let received = 0;
  let streaming = false;

  const writeHeaders = (bodyLength: number | null): void => {
    const outHeaders: Record<string, string | string[]> = {};
    for (const h of FORWARD_RESPONSE_HEADERS) {
      const v = upRes.headers[h];
      if (v !== undefined) outHeaders[h] = v as string | string[];
    }
    // A declared length no longer describes the body once bytes are added, and a
    // body that grew past the limit is passed through with chunked transfer
    // instead. Either way the header must not be a number that is wrong.
    if (bodyLength !== null) outHeaders["content-length"] = String(bodyLength);
    else delete outHeaders["content-length"];
    res.writeHead(upRes.statusCode ?? 502, outHeaders);
  };

  upRes.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received <= MAX_INJECT_BYTES) {
      chunks.push(chunk);
      return;
    }
    if (!streaming) {
      streaming = true;
      writeHeaders(null);
      for (const c of chunks) res.write(c);
      chunks.length = 0;
    }
    res.write(chunk);
  });

  upRes.on("end", () => {
    if (streaming) {
      res.end();
      done();
      return;
    }
    const body = Buffer.concat(chunks);
    const text = body.toString("utf8");
    const injected = insertBeforeClosingBody(text, block);
    if (injected === null) {
      // Not a document the loader can add anything to. Sent unchanged.
      writeHeaders(body.length);
      res.end(body);
      done();
      return;
    }
    const out = Buffer.from(injected, "utf8");
    writeHeaders(out.length);
    res.end(out);
    done();
  });
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 1 << 20): Promise<unknown> {
  const text = await readBodyText(req, maxBytes);
  return text ? JSON.parse(text) : {};
}

/**
 * Read a body sent by a browser form or by a script.
 *
 * A form with no fields posts an empty body, and a form with fields posts
 * `application/x-www-form-urlencoded`. JSON is what a scripted client sends. Both
 * arrive at the same endpoints, so both are parsed here; an empty body is an
 * object with no keys either way.
 */
export async function readFormOrJsonBody(req: IncomingMessage, maxBytes = 1 << 20): Promise<Record<string, string>> {
  const text = await readBodyText(req, maxBytes);
  if (!text) return {};
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/x-www-form-urlencoded") {
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(text)) out[k] = v;
    return out;
  }
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

async function readBodyText(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error(`request body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}
