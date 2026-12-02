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
import {
  brotliCompressSync,
  brotliDecompressSync,
  deflateSync,
  gunzipSync,
  inflateSync,
  gzipSync,
} from "node:zlib";
import { debug, info, warn } from "./log.ts";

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
  /**
   * Maximum time the upstream may go without sending or receiving anything before
   * the request is given up on. This is an inactivity timer, not a total
   * deadline: a stream that keeps producing bytes is never cut, however long it
   * runs. Without it an engine that accepts a request and then stops producing
   * output holds the loader's request open indefinitely. An open request holds
   * its engine, so no other engine can be started. 0 disables the timer.
   */
  idleTimeoutMs?: number;
  /**
   * Called when the upstream request is given up on, saying why. The proxy cannot
   * report this itself: the client needs an error body, and one proxy serves both
   * API traffic and engine dashboards. The caller decides what the client sees.
   */
  onUpstreamFailure?: (reason: "idle_timeout" | "error") => void;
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
 * Insert `block` at the end of an HTML document, matched case-insensitively.
 *
 * `</body>` is preferred. A page without one but with `</html>` still ends a
 * document, and inserting there is the same act; some single-page app templates
 * omit the body tag. A page with neither is a fragment, an error page, or a
 * truncated response, and nothing is added to it: the loader would be inventing
 * structure the engine did not send.
 *
 * The last occurrence is used: a page that mentions the tag inside a script or a
 * string should still receive the controls in the real document.
 */
export function insertBeforeClosingBody(html: string, block: string): string | null {
  for (const pattern of [/<\/body\s*>/gi, /<\/html\s*>/gi]) {
    const all = [...html.matchAll(pattern)];
    if (all.length === 0) continue;
    const last = all[all.length - 1];
    return html.slice(0, last.index) + block + html.slice(last.index);
  }
  return null;
}

/**
 * Content encodings the loader can undo. A body in any other encoding, or one it
 * fails to decode, is passed through untouched.
 */
const DECODABLE = new Set(["gzip", "x-gzip", "deflate", "br"]);

function decodeBody(body: Buffer, encoding: string): Buffer | null {
  // maxOutputLength bounds the decompressed size, so a small compressed body
  // cannot expand into an unbounded allocation.
  const limit = { maxOutputLength: MAX_INJECT_BYTES };
  try {
    if (encoding === "gzip" || encoding === "x-gzip") return gunzipSync(body, limit);
    if (encoding === "deflate") return inflateSync(body, limit);
    if (encoding === "br") return brotliDecompressSync(body, limit);
  } catch {
    return null;
  }
  return null;
}

function encodeBody(body: Buffer, encoding: string): Buffer | null {
  if (encoding === "") return body;
  try {
    if (encoding === "gzip" || encoding === "x-gzip") return gzipSync(body);
    if (encoding === "deflate") return deflateSync(body);
    if (encoding === "br") return brotliCompressSync(body);
  } catch {
    return null;
  }
  return null;
}

/**
 * Decide whether an upstream body may be edited, and say why not.
 *
 * Returning null means the loader may insert its controls. Any other value is the
 * reason it will not, which is reported rather than swallowed: an engine that
 * serves its dashboard compressed or behind a redirect gets no controls, and the
 * only symptom is buttons that are missing.
 */
export function injectionSkipReason(res: ServerResponse, upRes: IncomingMessage): string | null {
  if (res.headersSent) return "the response had already started before the engine answered";
  if (!isHtml(upRes.headers["content-type"])) return `content-type is ${upRes.headers["content-type"] ?? "absent"}`;

  const status = upRes.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    // A redirect carries no document to edit. A relative Location is not a
    // problem: the browser asks again through the loader, and that request is
    // where the controls get added.
    return `the engine answered ${status} with Location ${upRes.headers["location"] ?? "(absent)"}`;
  }
  if (status === 204 || status === 304) return `the engine answered ${status} with no body`;

  const encoding = normaliseEncoding(upRes.headers["content-encoding"]);
  if (encoding !== undefined && !DECODABLE.has(encoding)) return `content-encoding "${encoding}" cannot be decoded`;
  return null;
}

/** The response's content encoding, or undefined when the body is not encoded. */
function normaliseEncoding(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Report a page the loader could not add its controls to, once per address and
 * reason. A dashboard that fails the same check is requested on every page load,
 * and repeating the same line would bury the rest of the log.
 */
const reportedSkips = new Set<string>();

function reportInjectionSkip(
  url: string,
  reason: string,
  upRes: IncomingMessage,
): void {
  const key = `${new URL(url).origin} ${reason}`;
  if (reportedSkips.has(key)) return;
  // Bounded so a long-lived process cannot accumulate keys without limit.
  if (reportedSkips.size >= 64) reportedSkips.clear();
  reportedSkips.add(key);
  info("controls not added to engine page", {
    url,
    reason,
    content_type: upRes.headers["content-type"] ?? null,
    content_encoding: upRes.headers["content-encoding"] ?? null,
    status: upRes.statusCode ?? null,
  });
}

/** Clear the reported-skips memory. Exported for tests. */
export function resetInjectionSkipReports(): void {
  reportedSkips.clear();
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

    // The engine's socket carries an inactivity timer, not a total deadline. It
    // measures time since the last activity on the connection, so an engine that
    // keeps producing output is never cut however long it runs, and only silence
    // ends the request. The callback destroys the socket itself, which is why the
    // reason can be recorded here instead of inferred from the failure.
    // A non-finite value must not arm the timer: setTimeout treats NaN as 0 and
    // would cut every request immediately.
    const idleMs = Number.isFinite(opts.idleTimeoutMs) ? (opts.idleTimeoutMs as number) : 0;
    let idleFired = false;

    // Destroying the socket ends the response stream as well as the request, so an
    // engine that went quiet mid-answer is reported here rather than by the
    // response's own error event. Both mean the same thing and must be reported
    // the same way: "the engine stopped responding" and "the engine is
    // unreachable" are different problems for the reader to act on.
    const reportIdle = (): void => {
      warn("engine stopped responding", { url: target.href, idleTimeoutMs: idleMs });
      if (!res.headersSent) {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "the engine stopped responding", type: "loader_error" } }));
      }
      opts.onUpstreamFailure?.("idle_timeout");
    };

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
        // Inserting into a page means holding the whole body before sending any of
        // it, so it is limited to an HTML document and to a fixed number of bytes.
        // `content-length` is not required: most servers send HTML chunked, with no
        // declared length at all, and requiring one would skip the pages this is
        // meant for.
        // Buffering the body is only ever worth doing when there is a block to
        // insert, so that is checked first and separately. A response the loader
        // is not going to edit must be streamed, never buffered: an API answer can
        // be large and long-lived, and holding it costs the client every byte of
        // latency between the engine and the browser.
        const wantsInject = opts.injectHtml !== undefined;
        const skip = wantsInject ? injectionSkipReason(res, upRes) : null;
        if (skip !== null) {
          // The controls are absent from the page a person is looking at, and
          // nothing else in the loader would say why. Reported at info, once per
          // address and reason, because the only symptom is missing buttons and
          // finding the cause should not require changing the log level.
          reportInjectionSkip(target.href, skip, upRes);
        }

        if (wantsInject && skip === null) {
          const encoding = upRes.headers["content-encoding"];
          pipeWithInjection(
            upRes,
            res,
            opts.injectHtml!,
            () => resolve(upRes.statusCode ?? 502),
            typeof encoding === "string" ? encoding.trim().toLowerCase() : undefined,
            target.href,
          );
          upRes.on("error", (err) => {
            if (idleFired) reportIdle();
            else warn("upstream stream error", { url: target.href, error: err.message });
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
          if (idleFired) reportIdle();
          else warn("upstream stream error", { url: target.href, error: err.message });
          resolve(-1);
        });
      },
    );

    if (idleMs > 0) {
      upstream.setTimeout(idleMs, () => {
        idleFired = true;
        upstream.destroy();
      });
    }

    upstream.on("error", (err) => {
      if (idleFired) {
        reportIdle();
        resolve(-1);
        return;
      }
      // Client gone, or engine not listening. Both are expected; neither is a crash.
      debug("upstream request failed", { url: target.href, error: err.message });
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `upstream unreachable: ${err.message}` } }));
      }
      opts.onUpstreamFailure?.("error");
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
  encoding?: string,
  sourceUrl = "",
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
      if (block !== "") {
        reportInjectionSkip(sourceUrl, `the page is larger than ${MAX_INJECT_BYTES} bytes`, upRes);
      }
      writeHeaders(null);
      for (const c of chunks) res.write(c);
      chunks.length = 0;
    }
    res.write(chunk);
  });

  const sendUnchanged = (): void => {
    const body = Buffer.concat(chunks);
    writeHeaders(body.length);
    res.end(body);
    done();
  };

  upRes.on("end", () => {
    if (streaming) {
      res.end();
      done();
      return;
    }
    const raw = Buffer.concat(chunks);

    // An encoded body is decoded so the block can be inserted, then re-encoded
    // with the same codec. The bytes the browser receives differ from the
    // engine's, and that is allowed: content-encoding describes a transfer
    // encoding, not the document, and the header naming it is forwarded either
    // way. If the body cannot be decoded or re-encoded, the engine's bytes go out
    // untouched and no block is inserted.
    const encoded = encoding !== undefined && encoding !== "";
    const text = encoded ? decodeBody(raw, encoding!)?.toString("utf8") : raw.toString("utf8");
    if (text === undefined || text === null) {
      warn("could not decode engine page", { encoding, bytes: raw.length });
      sendUnchanged();
      return;
    }

    const injected = insertBeforeClosingBody(text, block);
    if (injected === null) {
      // Not a document the loader can add anything to. Sent unchanged.
      sendUnchanged();
      return;
    }
    const bytes = encodeBody(Buffer.from(injected, "utf8"), encoding ?? "");
    if (bytes === null) {
      sendUnchanged();
      return;
    }
    writeHeaders(bytes.length);
    res.end(bytes);
    done();
  });
}

/**
 * Largest request body the loader will accept.
 *
 * The loader reads a request body in full before forwarding it, because it has to
 * parse the JSON and rewrite the model name. A request costs more than its own
 * size at once: the received bytes, the decoded string, the parsed object, and the
 * re-encoded body. A 95 MB body was measured at about 460 MB of RSS above the
 * process baseline. The limit bounds that, and does not describe a model's
 * context: what an engine can hold is set by its own configuration.
 *
 * deploy/systemd/llm-loader.service has to allow the process this much room. A
 * test in test/source.test.ts compares the two so they cannot drift apart.
 */
export const MAX_REQUEST_BODY_BYTES = 100 * 1024 * 1024;

/** A request body over MAX_REQUEST_BODY_BYTES. Carries the limit it exceeded. */
export class RequestBodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`request body exceeds ${maxBytes} bytes`);
    this.name = "RequestBodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<unknown> {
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
export async function readFormOrJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<Record<string, string>> {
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
    if (size > maxBytes) throw new RequestBodyTooLargeError(maxBytes);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}
