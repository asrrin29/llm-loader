// A fake engine served over real HTTP, with the response shapes of Strata and
// Maya. The end-to-end tests use this so requests travel through an actual socket
// instead of a mock.
import http from "node:http";
import net from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { Buffer } from "node:buffer";

export interface FakeEngineOptions {
  /** Model-level state, as only Strata reports it. */
  modelLevel?: boolean;
  modelName?: string;
  apiKey?: string | null;
  /** Serve a dashboard at / that references root-relative assets and a WS. */
  dashboard?: boolean;
}

export class FakeEngine {
  readonly server: http.Server;
  port = 0;
  loaded = false;
  /** Requests the engine has received, for assertions about what got forwarded. */
  readonly seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body?: unknown }> = [];
  chatCalls = 0;
  /** Make /v1/chat/completions answer with this instead of the default. */
  chatResponder: ((body: unknown, res: http.ServerResponse) => void) | null = null;

  private readonly opts: FakeEngineOptions;

  constructor(opts: FakeEngineOptions = {}) {
    this.opts = opts;
    this.loaded = !opts.modelLevel; // a non-model-level engine is usable when up
    this.server = http.createServer((req, res) => this.handle(req, res));
    // A real dashboard keeps a WS open for live stats; so does this one.
    this.server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      // Minimal handshake acceptance; then send one text frame and close.
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${key ?? "x"}\r\n\r\n`,
      );
      // Valid final text frame ("hi"), masked by the server per RFC 6455 5.4.
      socket.write(Buffer.from([0x81, 0x02, 0x00, 0x00, 0x68, 0x69]));
      setTimeout(() => socket.end(), 50);
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
      const headers = req.headers;
      this.seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers,
        body: body ? safeParse(body) : undefined,
      });

      const url = (req.url ?? "").split("?")[0];
      const authed = !this.opts.apiKey || headers.authorization === `Bearer ${this.opts.apiKey}`;

      if (url === "/health") {
        if (this.opts.apiKey && !authed) {
          return json(res, 401, { error: { code: 401, message: "An authentication key is required" } });
        }
        if (this.opts.modelLevel) {
          return json(res, 200, {
            status: "ok",
            service: "strata",
            loaded: this.loaded,
            model: this.loaded ? this.opts.modelName ?? "model" : null,
            max_context: 262144,
          });
        }
        return json(res, 200, { status: "ok" });
      }

      if (url === "/load" && req.method === "POST") {
        this.loaded = true;
        return json(res, 200, { ok: true });
      }
      if (url === "/unload" && req.method === "POST") {
        this.loaded = false;
        return json(res, 200, { ok: true });
      }

      if (url === "/v1/chat/completions") {
        if (!authed) return json(res, 401, { error: { message: "unauthorized" } });
        if (!this.loaded) return json(res, 503, { error: { message: "no model loaded" } });
        this.chatCalls++;
        if (this.chatResponder) return this.chatResponder(safeParse(body), res);
        const parsed = safeParse(body) as { model?: string };
        return json(res, 200, {
          id: "chatcmpl-fake",
          object: "chat.completion",
          model: parsed?.model ?? "unknown",
          choices: [{ index: 0, message: { role: "assistant", content: "hello from the fake engine" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 },
        });
      }

      if (url === "/api/status") {
        // Used by the passthrough tests to observe header rewriting.
        return json(res, 200, {
          host: headers.host,
          origin: headers.origin ?? null,
          referer: headers.referer ?? null,
        });
      }

      if (url === "/" && this.opts.dashboard) {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<!doctype html><html><head><script src="/app.js"></script></head>
<body><div id="dash">fake engine dashboard</div>
<script>new WebSocket("ws://" + location.host + "/ws/stats");fetch("/api/status",{headers:{Origin:location.origin}});</script>
</body></html>`);
      }

      // A page sent compressed. The loader must not try to edit it: decoding a
      // body in order to insert a few bytes, then re-encoding it, risks producing
      // something the browser cannot read.
      if (url === "/compressed") {
        const gz = gzipSync(`<!doctype html><body><div id="dash">compressed dashboard</div></body>`);
        res.writeHead(200, {
          "content-type": "text/html",
          "content-encoding": "gzip",
          "content-length": String(gz.length),
        });
        return res.end(gz);
      }

      // A page sent with brotli, the other encoding a dashboard may use.
      if (url === "/brotli") {
        const br = brotliCompressSync(`<!doctype html><body><div id="dash">brotli dashboard</div></body>`);
        res.writeHead(200, {
          "content-type": "text/html",
          "content-encoding": "br",
          "content-length": String(br.length),
        });
        return res.end(br);
      }

      // A body in an encoding the loader cannot undo. It must reach the browser
      // as the engine sent it, with nothing added.
      if (url === "/unknown-encoding") {
        const body = Buffer.from("not really zstd, just bytes");
        res.writeHead(200, {
          "content-type": "text/html",
          "content-encoding": "zstd",
          "content-length": String(body.length),
        });
        return res.end(body);
      }

      // A dashboard that answers with a redirect, as a server serving a single-page
      // app from a subpath may do.
      if (url === "/redirect") {
        res.writeHead(302, { location: "/dashboard" });
        return res.end();
      }

      // A page larger than the loader will buffer. Passed through untouched.
      if (url === "/big") {
        const body = `<body>${"x".repeat(300_000)}</body>`;
        res.writeHead(200, { "content-type": "text/html", "content-length": String(Buffer.byteLength(body)) });
        return res.end(body);
      }

      if (url === "/app.js" && this.opts.dashboard) {
        res.writeHead(200, { "content-type": "application/javascript" });
        return res.end("console.log('asset');");
      }

      json(res, 404, { error: { message: `fake engine has no route ${url}` } });
    });
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return this.port;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    // Node holds keep-alive connections open after a response, so close() alone
    // would wait for clients that have already gone away. Drop idle sockets
    // first; genuinely in-flight requests are still allowed to finish.
    this.server.closeIdleConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

/** Open a raw WS handshake and return the status line plus any frame bytes. */
export function rawWsProbe(port: number, path: string, headers: Record<string, string> = {}): Promise<{ statusLine: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buf = "";
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error("ws probe timed out"));
    });
    socket.on("data", (d: Buffer) => {
      buf += d.toString("latin1");
      // Once the handshake block is complete, wait briefly for a frame then stop.
      if (buf.includes("\r\n\r\n")) {
        setTimeout(() => {
          socket.destroy();
          resolve({ statusLine: buf.split("\r\n")[0], body: buf });
        }, 150);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      if (!buf) reject(new Error("connection closed before responding"));
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
        Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n") +
        (Object.keys(headers).length ? "\r\n" : "") +
        "\r\n",
    );
  });
}
