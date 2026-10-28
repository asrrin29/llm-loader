// End-to-end tests: a real loader HTTP server in front of real (fake) engine
// servers over real sockets. Only systemctl is faked - everything below the
// front door is the code that will actually run on the host.
import assert from "node:assert/strict";
import http from "node:http";
import { test, after } from "node:test";
import { Buffer } from "node:buffer";

import { handleRequest, handleUpgrade } from "../src/http.ts";
import { Scheduler } from "../src/scheduler.ts";
import { createAdapter } from "../src/adapters.ts";
import type { Systemctl } from "../src/systemd.ts";
import type { LoaderConfig } from "../src/config.ts";
import type { MemReader } from "../src/mem.ts";
import { FakeEngine, rawWsProbe } from "./fake-engine.ts";

const STRATA_KEY = "strata-test-key";

class FakeUnit implements Partial<Systemctl> {
  active = false;
  started = 0;
  stopped = 0;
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
  }
  async stop(): Promise<void> {
    this.stopped++;
    this.active = false;
    this.engine.loaded = false;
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
  async isFullyStopped(): Promise<boolean> {
    return !this.active;
  }
}

interface Fixture {
  loaderPort: number;
  request: (path: string, init?: RequestInit & { body?: string }) => Promise<{ status: number; body: string; headers: Headers }>;
  close: () => Promise<void>;
  scheduler: Scheduler;
  strata: FakeEngine;
  maya: FakeEngine;
  units: { strata: FakeUnit; maya: FakeUnit };
  mem: { current: number };
}

async function startFixture(opts: { apiKey?: string | null; failMayaStart?: boolean } = {}): Promise<Fixture> {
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
      keepaliveCommentS: 0,
      readyPollS: 1,
      readyTimeoutS: { strata: 5, maya: 5 },
      requiredMemMb: { strata: 1_000, maya: 1_000 },
      reclaimTimeoutS: 5,
      startRetries: 0,
    },
    engines: [
      {
        name: "strata",
        adapter: "strata",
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
        adapter: "maya",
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

  const mem = { current: 60_000 };
  const memReader: MemReader = { availableMb: async () => mem.current };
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
      }),
    makeSystemctl: (cfg) => (cfg.name === "strata" ? units.strata : units.maya) as unknown as Systemctl,
  });

  const events: Array<{ at: number; level: string; message: string }> = [];
  const server = http.createServer((req, res) => void handleRequest(req, res, { config, scheduler, events }));
  server.on("upgrade", (req, socket, head) => handleUpgrade(req, socket, head, { config, scheduler, events }));
  // Same reason as FakeEngine.stop: the fixture's own fetch() sockets are
  // keep-alive, and server.close() would otherwise wait on them forever.

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const loaderPort = (server.address() as { port: number }).port;

  const request = async (path: string, init: RequestInit & { body?: string } = {}) => {
    const res = await fetch(`http://127.0.0.1:${loaderPort}${path}`, init);
    return { status: res.status, body: await res.text(), headers: res.headers };
  };

  return {
    loaderPort,
    request,
    scheduler,
    strata,
    maya,
    units,
    mem,
    close: async () => {
      server.closeIdleConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await strata.stop();
      await maya.stop();
    },
  };
}

test("cold start through the front door: request waits, engine loads, answer arrives", async () => {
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

    // The control surface has to stay readable, or you cannot diagnose the 401.
    assert.equal((await f.request("/health")).status, 200);
    assert.equal((await f.request("/loader/state")).status, 200);
  } finally {
    await f.close();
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
