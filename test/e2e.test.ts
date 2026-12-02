// End-to-end tests: a real loader HTTP server in front of fake engine servers,
// over real sockets. Only systemctl is faked. Everything below the HTTP layer is
// the code that runs on the host.
import assert from "node:assert/strict";
import http from "node:http";
import { test, after } from "node:test";
import { Buffer } from "node:buffer";

import { handleRequest, handleUpgrade } from "../src/http.ts";
import { Scheduler } from "../src/scheduler.ts";
import { createAdapter } from "../src/adapters.ts";
import { injectionSkipReason, MAX_REQUEST_BODY_BYTES } from "../src/proxy.ts";
import type { Systemctl } from "../src/systemd.ts";
import type { LoaderConfig } from "../src/config.ts";
import type { MemReader, MemoryProbes } from "../src/mem.ts";
import { FakeEngine, rawWsProbe } from "./fake-engine.ts";

const STRATA_KEY = "strata-test-key";

class FakeUnit implements Partial<Systemctl> {
  active = false;
  started = 0;
  stopped = 0;
  /** What unitState() reports for ActiveState, when it differs from `active`. */
  reportedState: string | null = null;
  /** Why a unit that is not active stopped, as systemd's Result property. */
  result = "success";
  execMainStatus: number | null = null;
  /** Changed on every start, the way systemd's ExecMainStartTimestamp behaves. */
  startToken = "ts-0";
  private readonly engine: FakeEngine;
  private readonly opts: { failStart?: boolean };

  constructor(engine: FakeEngine, opts: { failStart?: boolean } = {}) {
    this.engine = engine;
    this.opts = opts;
  }
  async start(): Promise<void> {
    if (this.opts.failStart) throw new Error("Failed to start: Result: resources");
    this.started++;
    this.active = true;
    this.startToken = `ts-${this.started}`;
  }
  async stop(): Promise<void> {
    this.stopped++;
    this.active = false;
    this.engine.loaded = false;
  }
  /**
   * Stop the way the host does: change the unit without telling the loader. The
   * loader can only learn this by reading unit state.
   */
  stopExternally(reason: "clean" | "killed" = "clean"): void {
    this.active = false;
    this.engine.loaded = false;
    this.result = reason === "clean" ? "success" : "exit-code";
    this.execMainStatus = reason === "clean" ? null : 137;
  }
  async restart(): Promise<void> {}
  async status() {
    return {
      loadState: "loaded",
      activeState: this.active ? "active" : "inactive",
      subState: this.active ? "running" : "dead",
      unitFileState: "enabled",
      mainPid: this.active ? 42 : 0,
    };
  }
  async unitState() {
    const active = this.reportedState === null ? this.active : this.reportedState === "active";
    const activeState = this.reportedState ?? (this.active ? "active" : "inactive");
    return {
      loadState: "loaded",
      activeState,
      subState: active ? "running" : this.reportedState === "activating" ? "start-pre" : "dead",
      result: this.result,
      execMainStatus: this.execMainStatus,
      execMainStartTimestamp: this.startToken,
    };
  }
  async isFullyStopped(): Promise<boolean> {
    return !this.active;
  }
}

interface Fixture {
  loaderPort: number;
  request: (path: string, init?: RequestInit & { body?: string }) => Promise<{ status: number; body: string; headers: Headers }>;
  /** A submit from a browser: form encoding, and the headers a browser adds. */
  formPost: (path: string, fields?: string) => Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
  scheduler: Scheduler;
  strata: FakeEngine;
  maya: FakeEngine;
  units: { strata: FakeUnit; maya: FakeUnit };
  mem: { current: number; total: number };
  gpu: { usedMb: number; totalMb: number; cards: string[] };
}

async function startFixture(
  opts: {
    apiKey?: string | null;
    failMayaStart?: boolean;
    failMem?: boolean;
    /** Simulates a host with no readable GPU: the system bar must still appear. */
    noGpu?: boolean;
    /**
     * Start with strata already loaded and its unit active. This is the state when
     * the home engine's unit is enabled at boot. Adoption runs before the port
     * opens, as in src/index.ts.
     */
    residentAtBoot?: boolean;
    /**
     * Emit keepalive comments while an engine is loading. A streaming request
     * starts its own response before the engine answers, which is the only state
     * in which the loader holds headers it can no longer change.
     */
    keepaliveCommentS?: number;
    /**
     * Seconds an engine may go silent before its request is given up on. The
     * production default is used unless a test overrides it, so the fixture
     * stays representative and no existing test is affected.
     */
    engineIdleTimeoutS?: number;
  } = {},
): Promise<Fixture> {
  const strata = new FakeEngine({ modelLevel: true, modelName: "qwen-test", apiKey: STRATA_KEY, dashboard: true });
  const maya = new FakeEngine({ modelLevel: false, apiKey: null, dashboard: true });
  const strataPort = await strata.start();
  const mayaPort = await maya.start();

  const config: LoaderConfig = {
    listen: { host: "127.0.0.1", port: 0, apiKey: opts.apiKey === undefined ? null : [opts.apiKey] },
    policy: {
      homeEngine: "strata",
      guestIdleEvictS: 600,
      maxWaitS: 0,
      keepaliveCommentS: opts.keepaliveCommentS ?? 0,
      readyPollS: 1,
      readyTimeoutS: { strata: 5, maya: 5 },
      requiredMemMb: { strata: 1_000, maya: 1_000 },
      reclaimTimeoutS: 5,
      engineIdleTimeoutS: opts.engineIdleTimeoutS ?? 900,
      startRetries: 0,
    },
    engines: [
      {
        name: "strata",
        unit: "strata.service",
        unitScope: "system",
        baseUrl: `http://127.0.0.1:${strataPort}`,
        apiKeyEnv: null,
        health: { stateUrl: "/health", modelsUrl: "/v1/models", readyWhen: "loaded" },
        loadPath: "/load",
        unloadPath: "/unload",
        logPath: null,
      },
      {
        name: "maya",
        unit: "maya-ds4.service",
        unitScope: "system",
        baseUrl: `http://127.0.0.1:${mayaPort}`,
        apiKeyEnv: null,
        health: { stateUrl: "/health", modelsUrl: "/v1/models", readyWhen: "reachable" },
        loadPath: null,
        unloadPath: null,
        logPath: null,
      },
    ],
    models: [
      { id: "qwen-test", engine: "strata", upstreamModel: "qwen-test", ownedBy: "strata", contextLength: 262144 },
      { id: "deepseek", engine: "maya", upstreamModel: "deepseek-v4.1-flash", ownedBy: "maya", contextLength: null },
    ],
    aliases: { qwen: "qwen-test" },
  };

  // `total` is only used by the status page. `current` stays at the figure the
  // other tests rely on, so the bar reads 1.4 of 60.0 GB used.
  const mem = { current: 60_000, total: 61_440 };
  const gpu = { usedMb: 2_048, totalMb: 24_576, cards: ["card0"] };
  const memReader: MemReader = {
    availableMb: async () => {
      if (opts.failMem) throw new Error("cannot read /proc/meminfo");
      return mem.current;
    },
  };
  const memoryProbes: MemoryProbes = {
    system: async () => {
      if (opts.failMem) throw new Error("cannot read /proc/meminfo");
      return { availableMb: mem.current, totalMb: mem.total };
    },
    gpu: async () => {
      if (opts.noGpu) throw new Error("no /sys/class/drm");
      return gpu;
    },
  };
  const units = {
    strata: new FakeUnit(strata),
    maya: new FakeUnit(maya, { failStart: opts.failMayaStart }),
  };

  const scheduler = new Scheduler({
    config,
    mem: memReader,
    makeAdapter: (cfg) =>
      createAdapter(cfg, {
        fetchFn: (u, init) => fetch(u, init),
        apiKey: cfg.name === "strata" ? STRATA_KEY : null,
        probeTimeoutMs: 2_000,
        // With logPath null the adapter tails the journal, which would exec the
        // host's journalctl from the test suite. Injected so an engine failure in
        // e2e reports a log the fixture controls.
        runCommand: async () => ({ code: 0, stdout: "fake engine log line\n", stderr: "" }),
      }),
    makeSystemctl: (cfg) => (cfg.name === "strata" ? units.strata : units.maya) as unknown as Systemctl,
  });

  const events: Array<{ at: number; level: string; message: string }> = [];
  // Both are passed to the handler: /loader/status draws the same figures the
  // scheduler is deciding on, plus VRAM, and the fixture controls each.
  const deps = { config, scheduler, events, mem: memReader, memory: memoryProbes };
  const server = http.createServer((req, res) => void handleRequest(req, res, deps));
  server.on("upgrade", (req, socket, head) => handleUpgrade(req, socket, head, deps));
  // Same reason as FakeEngine.stop: the fixture's own fetch() sockets are
  // keep-alive, and server.close() would otherwise wait on them forever.

  if (opts.residentAtBoot) {
    strata.loaded = true;
    units.strata.active = true;
    await scheduler.adoptResident();
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const loaderPort = (server.address() as { port: number }).port;

  const request = async (path: string, init: RequestInit & { body?: string } = {}) => {
    const res = await fetch(`http://127.0.0.1:${loaderPort}${path}`, init);
    return { status: res.status, body: await res.text(), headers: res.headers };
  };

  // A form post, sent as a browser sends one. Node's fetch rewrites Sec-Fetch-Mode
  // to "cors" whatever the caller asks for, so the headers a browser sends can only
  // be produced with a raw request.
  const formPost = (path: string, fields = "") =>
    new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: loaderPort,
          path,
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "content-length": Buffer.byteLength(fields),
            // The two headers a browser sends when a form is submitted.
            "sec-fetch-mode": "navigate",
            accept: "text/html,application/xhtml+xml",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }),
          );
        },
      );
      req.on("error", reject);
      req.end(fields);
    });

  return {
    loaderPort,
    request,
    formPost,
    scheduler,
    strata,
    maya,
    units,
    mem,
    gpu,
    close: async () => {
      server.closeIdleConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await strata.stop();
      await maya.stop();
    },
  };
}

test("a request for a model that is not loaded waits, loads the engine, and is answered", async () => {
  const f = await startFixture();
  try {
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.choices[0].message.content, "hello from the fake engine");
    assert.equal(f.units.strata.started, 1);
    assert.equal(f.strata.chatCalls, 1);
  } finally {
    await f.close();
  }
});

test("the model name sent to the client is preserved, the upstream gets its own", async () => {
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen", messages: [] }), // alias
    });
    const chat = f.strata.seen.find((s) => s.url === "/v1/chat/completions");
    assert.ok(chat, "engine received the chat call");
    assert.equal((chat?.body as { model: string }).model, "qwen-test", "upstream model name forwarded");
  } finally {
    await f.close();
  }
});

test("a bad model name is a 400 and starts nothing", async () => {
  const f = await startFixture();
  try {
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-nope", messages: [] }),
    });
    assert.equal(res.status, 400);
    assert.match(res.body, /model_not_found/);
    assert.equal(f.units.strata.started, 0);
    assert.equal(f.units.maya.started, 0);
  } finally {
    await f.close();
  }
});

test("GET /v1/models lists every model with a state field and no engine is started", async () => {
  const f = await startFixture();
  try {
    const res = await f.request("/v1/models");
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.object, "list");
    assert.deepEqual(parsed.data.map((m: { id: string }) => m.id), ["qwen-test", "deepseek"]);
    assert.deepEqual(parsed.data.map((m: { state: string }) => m.state), ["stopped", "stopped"]);
    assert.equal(f.units.strata.started, 0, "listing models must not warm anything");
  } finally {
    await f.close();
  }
});

test("swap: a request for another model stops the resident engine first", async () => {
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(f.scheduler.status().resident, "strata");

    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(f.scheduler.status().resident, "maya");
    assert.equal(f.units.strata.stopped, 1, "the outgoing engine was stopped");
    assert.equal(f.maya.chatCalls, 1);
  } finally {
    await f.close();
  }
});

test("an engine that goes silent releases its request, and a later swap works", async () => {
  // The bug this exists for: a request the engine never finishes holds the engine
  // forever. Every later request for a different model is then refused with
  // "N request(s) still in flight", and the operator sees a count with no way to
  // end the request behind it.
  const f = await startFixture({ engineIdleTimeoutS: 1 });
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(f.scheduler.status().resident, "strata");

    // The engine accepts the request and answers nothing.
    f.strata.chatResponder = () => {};
    const stuck = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(stuck.status, 504, "the client is told the engine went quiet");
    assert.match(stuck.body, /stopped responding/);

    // The request is gone, so the engine is no longer held.
    assert.equal(f.scheduler.status().engines.find((e) => e.name === "strata")!.inFlight, 0);

    // The swap that was blocked now succeeds.
    f.strata.chatResponder = null;
    const swap = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(swap.status, 200);
    assert.equal(f.scheduler.status().resident, "maya");
    assert.equal(f.units.strata.stopped, 1, "the outgoing engine was stopped");
  } finally {
    await f.close();
  }
});

test("a stream that keeps producing is never cut by the idle timeout", async () => {
  // The other half of the rule: the timer measures silence, not duration. A long
  // generation that keeps sending must survive a timeout far shorter than the
  // generation, or the loader would break the answers it exists to serve.
  const f = await startFixture({ engineIdleTimeoutS: 1 });
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });

    let ticks = 0;
    f.strata.chatResponder = (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // A chunk every 400ms for ~4s: longer than the 1s idle timeout, but never
      // silent for as long as the timeout.
      const timer = setInterval(() => {
        res.write(`data: {"tick":${++ticks}}\n\n`);
        if (ticks >= 10) {
          clearInterval(timer);
          res.end();
        }
      }, 400);
    };

    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.ok(ticks >= 10, `the stream ran to completion past the idle timeout (got ${ticks} chunks)`);
    assert.match(res.body, /"tick":10/);
  } finally {
    await f.close();
  }
});

test("an in-flight request is named, not just counted", async () => {
  // A count tells an operator something is wrong. An id, a model and an age tell
  // them which request and how long, which is what makes the thing endable.
  const f = await startFixture();
  try {
    f.strata.chatResponder = () => {};
    // The client is still waiting, so the fixture must not be closed under it.
    const ctrl = new AbortController();
    const pending = fetch(`http://127.0.0.1:${f.loaderPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen", messages: [] }),
      signal: ctrl.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 500));

    const strata = f.scheduler.status().engines.find((e) => e.name === "strata")!;
    assert.equal(strata.inFlight, 1);
    assert.equal(strata.requests.length, 1);
    const [req] = strata.requests;
    assert.ok(/^[a-z0-9]{6,}$/.test(req.id), `request id is the loader's own: ${req.id}`);
    assert.equal(req.requested, "qwen", "the alias the client sent");
    assert.equal(req.model, "qwen-test", "the model it resolved to");
    assert.ok(req.seconds >= 0 && req.seconds < 30, `age is reported in seconds: ${req.seconds}`);

    // The status page has to show it, or the information stops at the JSON.
    const page = await f.request("/loader/status");
    assert.equal(page.status, 200);
    assert.match(page.body, /1 request in flight/);
    assert.match(page.body, new RegExp(req.id), "the request can be identified on the page");
    assert.match(page.body, /qwen/, "the name the client used appears on the page");

    ctrl.abort();
    await pending;
  } finally {
    await f.close();
  }
});

test("a stream that stalls mid-generation is released and reported", async () => {
  // The realistic version of the fault: the engine starts answering, then goes
  // quiet. Headers are already on the wire, so the client cannot be handed an
  // error - the truncated stream is the signal. The loader still has to release
  // the request, report it, and let the next swap happen.
  const f = await startFixture({ engineIdleTimeoutS: 1 });
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });

    f.strata.chatResponder = (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"partial":true}\n\n');
      // Then nothing: the response is never ended.
    };

    const stalled = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", stream: true, messages: [] }),
    });
    assert.match(stalled.body, /"partial":true/, "the client keeps the bytes it was given");

    const strata = f.scheduler.status().engines.find((e) => e.name === "strata")!;
    assert.equal(strata.inFlight, 0, "the stalled request no longer holds the engine");

    const status = await f.request("/loader/status");
    assert.match(status.body, /stopped responding/, "the page records why the request ended");

    f.strata.chatResponder = null;
    const swap = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(swap.status, 200, "the swap the stalled request used to block now runs");
  } finally {
    await f.close();
  }
});

test("a swap that cannot get memory is a 503 with Retry-After, naming the reason", async () => {
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    f.mem.current = 10; // nothing came back after the stop

    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(res.status, 503);
    assert.ok(res.headers.get("retry-after"), "client must be told when to retry");
    assert.match(res.body, /MemAvailable only reached 10MB/);
    assert.equal(f.units.maya.started, 0, "do not start an engine that will be OOM-killed");
  } finally {
    await f.close();
  }
});

// ---- routing table ---------------------------------------------------------

test("dashboard passthrough: /, assets and /api/* reach the resident engine", async () => {
  const f = await startFixture();
  try {
    // Nothing resident: the loader answers with its own page.
    const cold = await f.request("/", { headers: { accept: "text/html" } });
    assert.equal(cold.status, 200);
    assert.match(cold.body, /Nothing is loaded\. The GPUs are free\./);

    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });

    const warm = await f.request("/");
    assert.equal(warm.status, 200);
    assert.match(warm.body, /fake engine dashboard/);
    // Root-relative asset references survive untouched - the point of passthrough.
    const asset = await f.request("/app.js");
    assert.equal(asset.status, 200);
    assert.match(asset.body, /console\.log/);
  } finally {
    await f.close();
  }
});

test("passthrough rewrites Host and Origin to the upstream, so same-origin checks pass", async () => {
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });

    const res = await f.request("/api/status", {
      headers: { origin: `http://127.0.0.1:${f.loaderPort}`, referer: `http://127.0.0.1:${f.loaderPort}/dashboard` },
    });
    assert.equal(res.status, 200);
    const seen = JSON.parse(res.body) as { host: string; origin: string | null; referer: string | null };
    assert.equal(seen.host, `127.0.0.1:${f.strata.port}`, "Host rewritten to the engine");
    assert.equal(seen.origin, `http://127.0.0.1:${f.strata.port}`, "Origin rewritten or the engine would reject it");
    assert.equal(seen.referer, `http://127.0.0.1:${f.strata.port}/dashboard`);
  } finally {
    await f.close();
  }
});

test("WebSocket upgrades reach the resident engine; refused cleanly when none is", async () => {
  const f = await startFixture();
  try {
    // With nothing resident the loader must refuse the upgrade itself, with a
    // status the browser can act on - not open a socket and say nothing.
    const cold = await rawWsProbe(f.loaderPort, "/ws/stats");
    assert.match(cold.statusLine, /503 Service Unavailable/);

    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });

    const ws = await rawWsProbe(f.loaderPort, "/ws/stats", { Origin: `http://127.0.0.1:${f.loaderPort}` });
    assert.match(ws.statusLine, /101 Switching Protocols/, "handshake must reach the engine");
    // The engine's own key comes back, proving this is the engine's handshake and
    // not something the loader invented.
    assert.match(ws.body, /Sec-WebSocket-Accept: dGhlIHNhbXBsZSBub25jZQ==/);
  } finally {
    await f.close();
  }
});

test("loader-owned routes are served by the loader, not forwarded", async () => {
  const f = await startFixture();
  try {
    const health = await f.request("/health");
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).service, "llm-loader");

    const state = await f.request("/loader/state");
    const st = JSON.parse(state.body);
    assert.equal(st.resident, null);
    assert.ok(Array.isArray(st.engines) && st.engines.length === 2);

    const evict = await f.request("/loader/evict", { method: "POST", body: "{}" });
    assert.equal(evict.status, 200);
    assert.equal(JSON.parse(evict.body).evicted, null);
  } finally {
    await f.close();
  }
});

test("POST /loader/switch pre-warms a model deliberately", async () => {
  const f = await startFixture();
  try {
    const res = await f.request("/loader/switch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek" }),
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).engine, "maya");
    assert.equal(f.scheduler.status().resident, "maya");
    assert.equal(f.maya.chatCalls, 0, "warming is not a request to the model");
  } finally {
    await f.close();
  }
});

// ---- auth ------------------------------------------------------------------

test("with api_key configured, /v1/* requires it and /health does not", async () => {
  const f = await startFixture({ apiKey: "loader-key" });
  try {
    const anon = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(anon.status, 401);
    assert.match(anon.body, /missing bearer token/);

    const bad = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(bad.status, 401);
    assert.match(bad.body, /invalid API key/);

    const good = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer loader-key" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(good.status, 200);

    // The loader's own endpoints must still answer, or the 401 cannot be diagnosed.
    assert.equal((await f.request("/health")).status, 200);
    assert.equal((await f.request("/loader/state")).status, 200);
  } finally {
    await f.close();
  }
});

test("a browser can open the keyed surface: Basic auth and a login challenge", async () => {
  // Browsers cannot set an Authorization header by hand, so a Bearer-only
  // challenge makes the engine dashboard at / unreachable from a browser even
  // though it works from any API client. Basic is what opens the login box.
  const f = await startFixture({ apiKey: "loader-key" });
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer loader-key" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });

    const anon = await f.request("/");
    assert.equal(anon.status, 401);
    const challenge = anon.headers.get("www-authenticate") ?? "";
    assert.match(challenge, /Basic/, "must offer Basic so a browser shows a login prompt");
    assert.match(challenge, /Bearer/, "and still name Bearer for API clients");

    // What a browser sends after the user types the key into the password field.
    const basic = "Basic " + Buffer.from(`user:loader-key`).toString("base64");
    const viaBasic = await f.request("/", { headers: { authorization: basic } });
    assert.equal(viaBasic.status, 200, `expected the dashboard via Basic, got ${viaBasic.status}`);
    assert.match(viaBasic.body, /fake engine dashboard/);

    // A browser dialog does not indicate which field a key belongs in, so every
    // spelling a person might try has to work.
    const b64 = (s: string) => "Basic " + Buffer.from(s).toString("base64");
    for (const spelling of ["loader-key", "user:loader-key", "loader-key:", "loader-key:x"]) {
      const r = await f.request("/", { headers: { authorization: b64(spelling) } });
      assert.equal(r.status, 200, `expected 200 for Basic "${spelling}", got ${r.status}`);
    }

    const wrong = "Basic " + Buffer.from("user:nope").toString("base64");
    assert.equal((await f.request("/", { headers: { authorization: wrong } })).status, 401);

    // Not valid base64 - must be refused, not treated as a credential.
    assert.equal((await f.request("/", { headers: { authorization: "Basic !!!" } })).status, 401);
  } finally {
    await f.close();
  }
});

test("/loader/status is the loader's page even while an engine is resident", async () => {
  // `/` is the engine's dashboard while an engine is running. With a home engine
  // enabled at boot, that means `/` is almost always the engine's page, so the
  // loader's own page needs a fixed address of its own.
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    assert.equal(f.scheduler.status().resident, "strata", "fixture must have an engine resident");

    // `/` belongs to the engine; /loader/status belongs to the loader.
    const enginePage = await f.request("/");
    assert.match(enginePage.body, /fake engine dashboard/);

    const loaderPage = await f.request("/loader/status");
    assert.equal(loaderPage.status, 200);
    assert.match(loaderPage.headers.get("content-type") ?? "", /text\/html/);
    assert.match(loaderPage.body, /strata is holding the hardware/);
    assert.match(loaderPage.body, /Engine bays/);

    // The memory bars use the fixture's own controlled figures. Both pools fill
    // with use, against that host's real totals rather than an assumed size.
    assert.match(loaderPage.body, /System memory/);
    assert.match(loaderPage.body, /1\.4 of 60\.0 GB used/);
    assert.match(loaderPage.body, /GPU memory/);
    assert.match(loaderPage.body, /2\.0 of 24\.0 GB used/);

    // And the two surfaces link to each other, since neither can be guessed.
    assert.match(loaderPage.body, /href="\/"/);
  } finally {
    await f.close();
  }
});

test("/loader/status needs no key, and still renders when the memory probe fails", async () => {
  // Diagnostic surface: a page that 500s because /proc/meminfo was unreadable is
  // worse than one missing a bar.
  const keyed = await startFixture({ apiKey: "loader-key" });
  try {
    assert.equal((await keyed.request("/loader/status")).status, 200, "unauthenticated like the rest of /loader/*");
  } finally {
    await keyed.close();
  }

  const broken = await startFixture({ failMem: true });
  try {
    const page = await broken.request("/loader/status");
    assert.equal(page.status, 200, "a failed memory probe must not fail the page");
    assert.match(page.body, /Engine bays/, "the rest of the page must still render");
    assert.doesNotMatch(page.body, /System memory/, "the bar is omitted, not drawn with a bad number");
    assert.match(page.body, /GPU memory/, "one unreadable file does not hide the other pool");
  } finally {
    await broken.close();
  }
});

test("the loader's key and the engine's key are independent", async () => {
  const f = await startFixture({ apiKey: "loader-key" });
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer loader-key" },
      body: JSON.stringify({ model: "qwen-test", messages: [] }),
    });
    const chat = f.strata.seen.find((s) => s.url === "/v1/chat/completions");
    assert.equal(chat?.headers.authorization, `Bearer ${STRATA_KEY}`, "engine receives ITS key, not the client's");
  } finally {
    await f.close();
  }
});

test("an engine that refuses to start is a 503, not a hang or a crash", async () => {
  const f = await startFixture({ failMayaStart: true });
  try {
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(res.status, 503);
    assert.match(res.body, /could not start unit/);
  } finally {
    await f.close();
  }
});

test("unknown paths with nothing resident are a 404 that says so", async () => {
  const f = await startFixture();
  try {
    const res = await f.request("/some/thing");
    assert.equal(res.status, 404);
    assert.match(res.body, /no engine is resident/);
  } finally {
    await f.close();
  }
});

test("an engine already loaded at startup is still stopped when a swap needs it out", async () => {
  // When the home engine's unit is enabled at boot, the loader starts with a model
  // already loaded. Adoption must record it as resident, not only report it.
  // If resident stays null, acquire() reads "nothing running", skips stopEngine and
  // with it the memory floor check that lives inside stopEngine, and starts a second
  // engine beside the first. The second cannot allocate and exits: "unit exited
  // before becoming
  // ready (state=failed/failed)". The symptom pointed at the new engine; the
  // cause was the one that was never stopped.
  const f = await startFixture({ residentAtBoot: true });
  try {
    assert.equal(f.scheduler.status().resident, "strata", "startup adoption must record the resident engine");

    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(f.units.strata.stopped, 1, "the engine resident at startup must be stopped on swap");
    assert.equal(f.scheduler.status().resident, "maya");
  } finally {
    await f.close();
  }
});

test("adoption does not claim a resident engine when nothing is loaded", async () => {
  // The other half: adoption must not invent a resident engine. If it did, the
  // first request would try to stop an engine that was never running.
  const f = await startFixture();
  try {
    assert.equal(f.scheduler.status().resident, null);
    assert.equal(f.units.strata.stopped, 0);
  } finally {
    await f.close();
  }
});

test("a swap after adoption still enforces the memory floor", async () => {
  // The memory check lives inside stopEngine, so it only runs when the scheduler
  // knows something is resident. Before adoption recorded it, a swap from a
  // boot-loaded engine skipped the floor entirely and OOM-asked the kernel.
  const f = await startFixture({ residentAtBoot: true });
  try {
    f.mem.current = 500; // below requiredMemMb for either engine
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [] }),
    });
    assert.equal(res.status, 503, `expected the memory floor to refuse the swap, got ${res.status}: ${res.body}`);
    assert.match(res.body, /MemAvailable|memory/i, "the refusal must name memory as the reason");
    assert.equal(f.units.maya.started, 0, "must not start an engine the memory floor has refused");
  } finally {
    await f.close();
  }
});

test("/loader/state reports each engine's memory floor and the live MemAvailable", async () => {
  // The memory floor is the number that decides whether a swap proceeds. When it
  // refuses, the two values it compared have to be readable next to the refusal -
  // otherwise "it would not swap" is unanswerable without re-reading the config.
  const f = await startFixture({ residentAtBoot: true });
  try {
    const state = JSON.parse((await f.request("/loader/state")).body);
    assert.equal(state.resident, "strata");
    // Matches the fixture's requiredMemMb, not something invented here.
    for (const name of ["strata", "maya"]) {
      const engine = state.engines.find((e: { name: string }) => e.name === name);
      assert.ok(engine, `${name} should be listed`);
      assert.equal(engine.memoryFloorMb, 1_000, `${name} must report its configured floor`);
    }
    // The fixture controls this number; the endpoint must report it, not a guess.
    assert.equal(state.memory.availableMb, 60_000);

    // And it must move with the fixture rather than being cached.
    f.mem.current = 12_345;
    const again = JSON.parse((await f.request("/loader/state")).body);
    assert.equal(again.memory.availableMb, 12_345, "memory must be read per request, not cached");
  } finally {
    await f.close();
  }
});

// ---- controls on the page the user is looking at -----------------------------

test("an engine's dashboard receives both controls before </body>", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const page = await f.request("/");
    assert.equal(page.status, 200);
    assert.match(page.body, /fake engine dashboard/, "the engine's own page must still be there");
    assert.match(page.body, /<form method="post" action="\/loader\/unload">/);
    assert.match(page.body, /<form method="post" action="\/loader\/stop">/);
    // The controls must be inside the document, not appended after it.
    const controls = page.body.indexOf("llm-loader-controls");
    const closing = page.body.lastIndexOf("</body>");
    assert.ok(controls > 0 && controls < closing, "the block belongs before </body>");
  } finally {
    await f.close();
  }
});

test("an engine with no model-level unload is offered only Stop engine", async () => {
  const f = await startFixture();
  try {
    // maya has no unload_path, so asking for its model is not a real option.
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [{ role: "user", content: "x" }] }),
    });
    const page = await f.request("/");
    assert.match(page.body, /<form method="post" action="\/loader\/stop">/);
    assert.ok(!page.body.includes("/loader/unload"), "no button that cannot work");
  } finally {
    await f.close();
  }
});

test("an oversized page is returned exactly as the engine sent it", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const big = await f.request("/big");
    assert.ok(big.body.includes("xxx"), "the body still arrives");
    assert.ok(!big.body.includes("llm-loader-controls"), "a page too large to buffer is not edited");
  } finally {
    await f.close();
  }
});

test("a compressed dashboard still receives the controls", async () => {
  // A dashboard sent gzipped is the common case for a server that compresses by
  // default, and it was the reason one engine showed no buttons. The body is
  // decoded, the block inserted, and the result re-encoded with the same codec.
  const f = await startFixture({ residentAtBoot: true });
  try {
    for (const path of ["/compressed", "/brotli"]) {
      const page = await f.request(path);
      assert.equal(page.status, 200);
      assert.ok(page.body.includes("llm-loader-controls"), `${path} must carry the controls`);
      assert.ok(page.body.includes("dashboard"), `${path} must still carry the engine's own page`);
      const controls = page.body.indexOf("llm-loader-controls");
      const closing = page.body.lastIndexOf("</body>");
      assert.ok(controls < closing, `${path}: the block belongs inside the document`);
    }
    // The encoding header still describes what is sent.
    assert.equal((await f.request("/compressed")).headers.get("content-encoding"), "gzip");
    assert.equal((await f.request("/brotli")).headers.get("content-encoding"), "br");
  } finally {
    await f.close();
  }
});

test("a body in an encoding the loader cannot undo is passed through as is", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const page = await f.request("/unknown-encoding");
    assert.equal(page.headers.get("content-encoding"), "zstd");
    assert.ok(!page.body.includes("llm-loader-controls"), "nothing can be inserted into bytes that were not decoded");
  } finally {
    await f.close();
  }
});

test("a redirect is forwarded, and its reason is reported", async () => {
  // The page the browser lands on is proxied by its own request, so the controls
  // are not lost - but the redirect itself carries no document to edit.
  const f = await startFixture({ residentAtBoot: true });
  try {
    const page = await f.request("/redirect", { redirect: "manual" });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get("location"), "/dashboard", "the engine's redirect must survive the loader");
  } finally {
    await f.close();
  }
});

test("the reason a page was not edited is stated, not swallowed", () => {
  // An engine that gets no controls is otherwise invisible in the logs, and
  // "where did my buttons go" has no answer.
  const upRes = {
    statusCode: 200,
    headers: { "content-type": "text/html", "content-encoding": "zstd" },
  } as unknown as import("node:http").IncomingMessage;
  const res = { headersSent: false } as unknown as import("node:http").ServerResponse;
  assert.match(injectionSkipReason(res, upRes)!, /zstd/);

  const redirect = {
    statusCode: 302,
    headers: { "content-type": "text/html", location: "/dashboard" },
  } as unknown as import("node:http").IncomingMessage;
  assert.match(injectionSkipReason(res, redirect)!, /302 with Location \/dashboard/);

  const asset = {
    statusCode: 200,
    headers: { "content-type": "application/javascript" },
  } as unknown as import("node:http").IncomingMessage;
  assert.match(injectionSkipReason(res, asset)!, /content-type is/);

  // A gzipped page is editable now, so it reports no reason.
  const gzipped = {
    statusCode: 200,
    headers: { "content-type": "text/html", "content-encoding": "gzip" },
  } as unknown as import("node:http").IncomingMessage;
  assert.equal(injectionSkipReason(res, gzipped), null);
});

test("a large streamed API answer is not buffered, and does not crash the loader", async () => {
  // A streaming request starts its own response before the engine answers, so the
  // loader cannot hold the body back. Feeding it through the injection path used
  // to call writeHead after the headers were on the wire, which threw and took the
  // process down.
  const f = await startFixture({ residentAtBoot: true, keepaliveCommentS: 1 });
  try {
    f.strata.chatResponder = (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // More than the loader is willing to buffer.
      for (let i = 0; i < 9000; i++) res.write(`data: {"i":${i},"pad":"${"x".repeat(40)}"}\n\n`);
      res.end();
    };
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ model: "qwen-test", stream: true, messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.length > 256 * 1024, `the whole stream must arrive, got ${res.body.length}`);
    assert.ok(res.body.includes("data:"), "the engine's events must survive");
    assert.ok(!res.body.includes("llm-loader-controls"), "an API answer is not a page to edit");
  } finally {
    await f.close();
  }
});

test("a prompt larger than 1 MB is accepted", async () => {
  // A large context is ordinary use. The loader used to refuse anything over 1 MB,
  // which cut off a prompt the engine could have answered.
  const f = await startFixture({ residentAtBoot: true });
  try {
    const prompt = "the quick brown fox jumps over the lazy dog. ".repeat(60_000); // ~2.5 MB
    assert.ok(prompt.length > 1024 * 1024, "the test must exceed the old limit");
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [{ role: "user", content: prompt }] }),
    });
    assert.equal(res.status, 200, `a large prompt must be forwarded, got ${res.status}: ${res.body.slice(0, 200)}`);
    // The engine received the whole prompt, not a truncated one.
    const seen = f.strata.seen.filter((r) => r.url === "/v1/chat/completions").pop();
    const sent = seen?.body as { messages: Array<{ content: string }> };
    assert.equal(sent.messages[0].content.length, prompt.length, "the prompt must arrive intact");
  } finally {
    await f.close();
  }
});

test("a request body over the limit is refused with 413, not a parse error", async () => {
  // Over the limit and unparseable are different faults. The caller fixes one by
  // sending less and the other by sending valid JSON.
  const f = await startFixture({ residentAtBoot: true });
  try {
    const prompt = "x".repeat(MAX_REQUEST_BODY_BYTES + 1024);
    const res = await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen-test", messages: [{ role: "user", content: prompt }] }),
    });
    assert.equal(res.status, 413);
    const err = JSON.parse(res.body).error;
    assert.match(err.message, /request body exceeds \d+ bytes/, "the message must name the limit");
    assert.equal(err.code, "request_body_too_large");
    assert.equal(err.type, "invalid_request_error");
  } finally {
    await f.close();
  }
});

test("a non-HTML response is not touched", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const asset = await f.request("/app.js");
    assert.equal(asset.body, "console.log('asset');");
  } finally {
    await f.close();
  }
});

test("the content-length of an edited page is corrected", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const page = await f.request("/");
    const declared = Number(page.headers.get("content-length"));
    assert.ok(declared > 0, "the engine declared a length");
    assert.equal(declared, Buffer.byteLength(page.body), "the browser must be told the new size");
  } finally {
    await f.close();
  }
});

// ---- the control endpoints ---------------------------------------------------

test("POST /loader/stop drains and stops, and the home engine stays stopped", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const res = await f.request("/loader/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).stopped, true);
    assert.equal(f.units.strata.stopped, 1);
    assert.equal(f.scheduler.status().resident, null);

    // The point of the latch: an empty machine does not restart the home engine.
    await f.scheduler.restoreHomeEngine("test");
    assert.equal(f.units.strata.started, 0, "a stop the operator chose is respected");
  } finally {
    await f.close();
  }
});

test("POST /loader/unload releases the model and leaves the process running", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const res = await f.request("/loader/unload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).unloaded, "strata");
    assert.equal(f.units.strata.stopped, 0, "unloading is not stopping");
    assert.equal(f.strata.loaded, false, "the engine was asked to release the model");
  } finally {
    await f.close();
  }
});

test("unloading an engine that cannot unload says so plainly", async () => {
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek", messages: [{ role: "user", content: "x" }] }),
    });
    const res = await f.request("/loader/unload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error.message, /no model-level unload; stop the engine instead/);
  } finally {
    await f.close();
  }
});

test("a form post returns 303 to the loader's page, not JSON", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    const res = await f.formPost("/loader/stop");
    assert.equal(res.status, 303);
    assert.equal(res.headers["location"], "/loader/status");
    assert.equal(res.body, "");
  } finally {
    await f.close();
  }
});

test("POST /loader/start starts an engine named in the form", async () => {
  const f = await startFixture();
  try {
    const res = await f.request("/loader/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ engine: "strata" }),
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).started, "strata");
    assert.equal(f.scheduler.status().resident, "strata");
  } finally {
    await f.close();
  }
});

test("the status page offers Start for an engine that is stopped, as a form", async () => {
  const f = await startFixture();
  try {
    const page = await f.request("/loader/status");
    assert.match(page.body, /action="\/loader\/start"/);
    assert.match(page.body, /name="engine" value="strata"/);
    // No Stop button when nothing is running: there is nothing to stop.
    assert.ok(!page.body.includes('action="/loader/stop"'));
  } finally {
    await f.close();
  }
});

test("the status page says why a stopped home engine is staying stopped", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    await f.request("/loader/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const page = await f.request("/loader/status");
    assert.match(page.body, /stopped because you stopped it/);
    assert.match(page.body, /action="\/loader\/start"/, "and it offers the way back");

    // A machine that is merely idle is described differently.
    const g = await startFixture();
    try {
      const idle = await g.request("/loader/status");
      assert.ok(!idle.body.includes("stopped because you stopped it"));
    } finally {
      await g.close();
    }
  } finally {
    await f.close();
  }
});

test("a failed control records the reason where the operator will look", async () => {
  const f = await startFixture();
  try {
    // Nothing is resident, so there is nothing to unload.
    const res = await f.formPost("/loader/unload");
    assert.equal(res.status, 200, "a browser needs a page, not a JSON error");
    assert.match(res.body, /That did not work/);
    const events = await f.request("/loader/events");
    assert.match(events.body, /unload failed: no engine is resident/);
  } finally {
    await f.close();
  }
});

// ---- noticing a stop made on the host ---------------------------------------

test("a unit stopped on the host is reported and the loader stops claiming it", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    assert.equal(f.scheduler.status().resident, "strata");

    // `systemctl stop strata.service`, with no part played by the loader.
    f.units.strata.stopExternally();
    const changes = await f.scheduler.reconcile();
    assert.match(changes[0].message, /stopped outside the loader/);
    assert.equal(f.scheduler.status().resident, null);

    // The loader's own page now describes the machine as it is.
    const page = await f.request("/loader/status");
    assert.match(page.body, /Nothing is loaded/);
  } finally {
    await f.close();
  }
});

test("a start made on the host is taken over", async () => {
  const f = await startFixture({ residentAtBoot: true });
  try {
    f.units.strata.stopExternally();
    await f.scheduler.reconcile();
    assert.equal(f.scheduler.status().homeStopRequested, true);

    // Someone starts it again on the host, and its model comes up.
    f.units.strata.active = true;
    f.units.strata.startToken = "ts-by-hand";
    f.strata.loaded = true;
    const changes = await f.scheduler.reconcile();
    assert.match(changes[0].message, /reports a loaded model that the loader did not load/);
    assert.equal(f.scheduler.status().resident, "strata");
    assert.equal(f.scheduler.status().homeStopRequested, false);
  } finally {
    await f.close();
  }
});

test("the injected block also leads to the loader's own page", async () => {
  // The engine's page says nothing about which engine is loaded or what the loader
  // will do next, so the operator needs a way to get there from where they are.
  const f = await startFixture();
  try {
    await f.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen", messages: [{ role: "user", content: "x" }] }),
    });
    const page = await f.request("/");
    assert.equal(page.status, 200);
    const forms = page.body.match(/<form method="get" action="\/loader\/status">/g) ?? [];
    assert.equal(forms.length, 1, "exactly one link to the loader page");
    // A GET form, so it renders as a button like the other two without the block
    // needing any style of its own.
    assert.match(page.body, /<form method="get" action="\/loader\/status"><button[^>]*>Loader status<\/button>/);
  } finally {
    await f.close();
  }
});

test("the GPU bar is omitted on a host with no readable GPU, and the system bar is not", async () => {
  const f = await startFixture({ noGpu: true });
  try {
    const page = await f.request("/loader/status");
    assert.equal(page.status, 200, "a missing GPU figure must not fail the page");
    assert.match(page.body, /System memory/, "the pool that is readable is still shown");
    assert.doesNotMatch(page.body, /GPU memory/, "no bar is drawn for a pool that was not measured");

    const state = JSON.parse((await f.request("/loader/state")).body);
    assert.equal(state.memory.gpu, null);
    assert.equal(state.memory.system.totalMb, f.mem.total);
    assert.equal(state.memory.availableMb, f.mem.current, "the documented field is unchanged");
  } finally {
    await f.close();
  }
});
