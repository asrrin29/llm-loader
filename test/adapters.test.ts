// Tests for the engine adapters, driven by a fake fetch: no network, no engines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAdapter, resolveApiKey, type FetchFn } from "../src/adapters.ts";
import type { EngineConfig } from "../src/config.ts";

const STRATA: EngineConfig = {
  name: "strata",
  adapter: "strata",
  unit: "strata.service",
  unitScope: "system",
  baseUrl: "http://127.0.0.1:8124",
  apiKeyEnv: "LOADER_STRATA_API_KEY",
  health: { stateUrl: "/health", modelsUrl: "/v1/models", readyWhen: "loaded" },
  loadPath: "/load",
  unloadPath: "/unload",
  logPath: null,
};

const MAYA: EngineConfig = {
  name: "maya-ds4",
  adapter: "maya",
  unit: "maya-ds4.service",
  unitScope: "system",
  baseUrl: "http://127.0.0.1:8125",
  apiKeyEnv: "LOADER_MAYA_API_KEY",
  health: { stateUrl: "/health", modelsUrl: "/v1/models", readyWhen: "reachable" },
  loadPath: null,
  unloadPath: null,
  logPath: null,
};

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetchFn: FetchFn;
  calls: Array<{ url: string; init: RequestInit }>;
} {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn: FetchFn = async (url, init = {}) => {
    calls.push({ url: url as string, init });
    return handler(url as string, init);
  };
  return { fetchFn, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Response shapes taken from a real Strata and a real Maya. Keep them matching
// what the engines actually return: an adapter written against an invented shape
// passes here and fails on the host.
const STRATA_HEALTH_LOADED = {
  status: "ok",
  max_context: 262144,
  model: "qwen3.8-flash-next-iq3_s",
  images: true,
  api_key: true,
  image_generation: false,
  loaded: true,
  service: "strata",
};

test("strata /health loaded:true means ready to serve", async () => {
  const { fetchFn } = fakeFetch(() => json(200, STRATA_HEALTH_LOADED));
  const a = createAdapter(STRATA, { fetchFn, apiKey: null });
  const p = await a.probe();
  assert.equal(p.reachable, true);
  assert.equal(p.loaded, true);
  assert.equal(p.modelName, "qwen3.8-flash-next-iq3_s");
});

test("strata unit up but model asleep is NOT ready", async () => {
  // This is the state Strata is designed to sit in; the scheduler must call
  // requestLoad rather than proxy the request.
  const { fetchFn } = fakeFetch(() => json(200, { ...STRATA_HEALTH_LOADED, loaded: false }));
  const p = await createAdapter(STRATA, { fetchFn, apiKey: null }).probe();
  assert.equal(p.reachable, true);
  assert.equal(p.loaded, false);
});

test("a refused connection is unreachable, not an exception", async () => {
  const { fetchFn } = fakeFetch(() => Promise.reject(new Error("ECONNREFUSED")));
  const p = await createAdapter(MAYA, { fetchFn, apiKey: null }).probe();
  assert.equal(p.reachable, false);
  assert.match(p.error ?? "", /ECONNREFUSED/);
});

test("strata /health works with no API key", async () => {
  const { fetchFn, calls } = fakeFetch(() => json(200, STRATA_HEALTH_LOADED));
  const a = createAdapter(STRATA, { fetchFn, apiKey: null });
  const p = await a.probe();
  assert.equal(p.loaded, true);
  const headers = calls[0].init.headers as Record<string, string>;
  assert.ok(!("Authorization" in headers), "must not send an Authorization header we do not have");
});

test("maya 401 proves the server is up but is not ready", async () => {
  // Live on 8080: {"error":{"code":401,"message":"An authentication key is required"}}
  const { fetchFn } = fakeFetch(() =>
    json(401, { error: { code: 401, message: "An authentication key is required", type: "invalid_request_error" } }),
  );
  const p = await createAdapter(MAYA, { fetchFn, apiKey: null }).probe();
  assert.equal(p.reachable, true);
  assert.equal(p.loaded, false);
  assert.equal(p.authRequired, true);
  assert.match(p.error ?? "", /requires an API key/);
});

test("maya ready_when=reachable: a 200 with no model state is usable", async () => {
  const { fetchFn } = fakeFetch(() => json(200, { status: "ok" }));
  const p = await createAdapter(MAYA, { fetchFn, apiKey: "k" }).probe();
  assert.equal(p.loaded, true, "Maya has no model-level state; up == usable");
});

test("a non-2xx health response is reachable but not ready", async () => {
  const { fetchFn } = fakeFetch(() => new Response("loading", { status: 503 }));
  const p = await createAdapter(MAYA, { fetchFn, apiKey: "k" }).probe();
  assert.equal(p.reachable, true);
  assert.equal(p.loaded, false);
  assert.equal(p.statusCode, 503);
});

test("non-JSON health body does not crash the probe", async () => {
  const { fetchFn } = fakeFetch(() => new Response("<html>gateway</html>", { status: 200 }));
  const p = await createAdapter(STRATA, { fetchFn, apiKey: null }).probe();
  assert.equal(p.reachable, true);
});

test("requestLoad is a no-op for maya and posts to strata", async () => {
  const maya = createAdapter(MAYA, { fetchFn: fakeFetch(() => json(200, {})).fetchFn, apiKey: null });
  assert.deepEqual(await maya.requestLoad(), { kind: "unsupported" });

  const { fetchFn, calls } = fakeFetch(() => json(200, { ok: true }));
  const strata = createAdapter(STRATA, { fetchFn, apiKey: "k" });
  assert.deepEqual(await strata.requestLoad(), { kind: "loaded" });
  assert.match(calls[0].url, /http:\/\/127\.0\.0\.1:8124\/load$/);
  assert.equal(calls[0].init.method, "POST");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer k");
});

test("requestLoad surfaces the engine's own error message", async () => {
  const { fetchFn } = fakeFetch(() => json(500, { error: { message: "not enough free vram" } }));
  const r = await createAdapter(STRATA, { fetchFn, apiKey: null }).requestLoad();
  assert.equal(r.kind, "error");
  assert.match((r as { message: string }).message, /not enough free vram/);
});

test("unload 409 means busy - the scheduler must drain, not force-kill", async () => {
  const { fetchFn } = fakeFetch(() => json(409, { error: { message: "request in flight" } }));
  const r = await createAdapter(STRATA, { fetchFn, apiKey: null }).requestUnload();
  assert.deepEqual(r, { kind: "busy" });
});

test("unload is unsupported for maya, so the scheduler stops the unit instead", async () => {
  const maya = createAdapter(MAYA, { fetchFn: fakeFetch(() => json(200, {})).fetchFn, apiKey: null });
  assert.deepEqual(await maya.requestUnload(), { kind: "unsupported" });
});

test("resolveApiKey reads api_key_env from the environment", () => {
  assert.equal(resolveApiKey(STRATA, { LOADER_STRATA_API_KEY: "sekrit" } as NodeJS.ProcessEnv), "sekrit");
  assert.equal(resolveApiKey(STRATA, {} as NodeJS.ProcessEnv), null);
  assert.equal(resolveApiKey(STRATA, { LOADER_STRATA_API_KEY: "" } as NodeJS.ProcessEnv), null);
  const noKey: EngineConfig = { ...STRATA, apiKeyEnv: null };
  assert.equal(resolveApiKey(noKey, { LOADER_STRATA_API_KEY: "x" } as NodeJS.ProcessEnv), null);
});

test("health probes are time-bounded so a wedged engine cannot hang startup", async () => {
  const { fetchFn } = fakeFetch((_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      // Never resolve; only an abort (via signal) can end this.
      (init.signal as AbortSignal).addEventListener("abort", () => reject(new Error("aborted")));
    }),
  );
  const started = Date.now();
  const p = await createAdapter(STRATA, { fetchFn, apiKey: null, probeTimeoutMs: 50 }).probe();
  assert.equal(p.reachable, false);
  assert.match(p.error ?? "", /abort/i);
  assert.ok(Date.now() - started < 2_000, "probe must give up rather than wait forever");
});

test("probe hits the configured state_url, not a hardcoded path", async () => {
  const custom: EngineConfig = { ...MAYA, health: { ...MAYA.health, stateUrl: "/status" } };
  const { fetchFn, calls } = fakeFetch(() => json(200, { ok: true }));
  await createAdapter(custom, { fetchFn, apiKey: null }).probe();
  assert.match(calls[0].url, /\/status$/);
});

test("tailLog falls back to the journal when no log path is configured", async () => {
  // An engine the loader starts with systemctl already has its output in the
  // journal. Requiring a path to tail there invited every failure mode of a path:
  // a TODO-HOST placeholder, a ~ Node will not expand, a file the unit never
  // writes. journalctl -u <unit> needs none of them and is pre-filtered to the
  // right process, so it is the default; an explicit log_path still wins.
  const calls: string[][] = [];
  const runCommand = async (_file: string, args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: "maya: CUDA OOM\n", stderr: "" };
  };
  const adapter = createAdapter(STRATA, { fetchFn: async () => json(200, {}), runCommand });
  const tail = await adapter.tailLog(20);
  assert.equal(tail, "maya: CUDA OOM");
  assert.deepEqual(calls[0], [
    "-u", "strata.service", "-n", "20", "--no-pager", "-o", "short-iso",
  ]);
});

test("journal fallback uses --user for user-scope units", async () => {
  // Without --user, journalctl reads the system journal and finds nothing for a
  // user unit - a silently empty log for a unit that logged plenty.
  const calls: string[][] = [];
  const runCommand = async (_f: string, args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: "x\n", stderr: "" };
  };
  const adapter = createAdapter({ ...MAYA, unitScope: "user" }, {
    fetchFn: async () => json(200, {}),
    runCommand,
  });
  await adapter.tailLog(5);
  assert.equal(calls[0][0], "--user");
  assert.ok(calls[0].includes(MAYA.unit), "must still name the unit");
});

test("journal fallback explains an empty journal instead of echoing its sentinel", async () => {
  // journalctl prints "-- No entries --" with exit code 0. That is a journal-
  // internal phrase; an operator opening an engine error expects engine output,
  // and "no entries for <unit>" points at the real question (did it ever start?).
  const runCommand = async () => ({ code: 0, stdout: "-- No entries --\n", stderr: "" });
  const adapter = createAdapter(MAYA, { fetchFn: async () => json(200, {}), runCommand });
  const tail = await adapter.tailLog(20);
  assert.ok(
    tail.includes(`no journal entries for ${MAYA.unit}`),
    `must name the unit it looked for; got: ${tail}`,
  );
});

test("a bad log_path names the file AND still returns the journal", async () => {
  // A wrong path is a configuration mistake; the engine's actual failure is very
  // likely still in the journal. Returning only "could not read X" throws away
  // the one thing the operator opened this error to find.
  const missing = `/nonexistent/llm-loader-taillog-${process.pid}.log`;
  const cfg: EngineConfig = { ...STRATA, logPath: missing };
  const runCommand = async () => ({ code: 0, stdout: "the real error\n", stderr: "" });
  const adapter = createAdapter(cfg, { fetchFn: async () => json(200, {}), runCommand });
  const tail = await adapter.tailLog(20);
  assert.match(tail, /could not read/);
  assert.match(tail, new RegExp(missing.replace(/[\/\-]/g, "\\$&")), "must name the path it tried");
  assert.match(tail, /the real error/, "must not stop at the path error");
});

test("tailLog returns the last N lines of a real file", async () => {
  const { writeFile, rm } = await import("node:fs/promises");
  const path = join(tmpdir(), `llm-loader-taillog-${process.pid}.log`);
  try {
    await writeFile(path, "line1\nline2\nline3\nline4\n");
    const cfg: EngineConfig = { ...STRATA, logPath: path };
    const adapter = createAdapter(cfg, { fetchFn: async () => json(200, {}) });
    const tail = await adapter.tailLog(2);
    assert.equal(tail.split("\n").filter(Boolean).join("|"), "line3|line4");
  } finally {
    await rm(path, { force: true });
  }
});
