// Tests for config loading and validation. Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  stripJsonComments,
  validateConfig,
  loadConfig,
  resolveConfigPath,
  memoryFloorGaps,
  ConfigError,
} from "../src/config.ts";

// A minimal but complete config, used as a base for mutation tests.
function baseConfig() {
  return {
    listen: { host: "127.0.0.1", port: 8123, api_key: null },
    policy: {
      home_engine: "strata",
      guest_idle_evict_s: 600,
      max_wait_s: 0,
      ready_timeout_s: { strata: 600, "maya-ds4": 1800 },
      required_mem_mb: { strata: 40000, "maya-ds4": 45000 },
    },
    engines: [
      {
        name: "strata",
        adapter: "strata",
        unit: "strata.service",
        unit_scope: "system",
        base_url: "http://127.0.0.1:8124",
        api_key_env: "LOADER_STRATA_API_KEY",
        health: { state_url: "/health", models_url: "/v1/models", ready_when: "loaded" },
        load_path: "/load",
        unload_path: "/unload",
        log_path: "/home/u/Strata/strata.log",
      },
      {
        name: "maya-ds4",
        adapter: "maya",
        unit: "maya-ds4.service",
        unit_scope: "system",
        base_url: "http://127.0.0.1:8125",
        api_key_env: null,
        health: { state_url: "/health", models_url: "/v1/models", ready_when: "reachable" },
        load_path: null,
        unload_path: null,
        log_path: null,
      },
    ],
    models: [
      {
        id: "qwen3.8-flash-next-iq3_s",
        engine: "strata",
        upstream_model: "qwen3.8-flash-next-iq3_s",
        owned_by: "strata",
        context_length: 262144,
      },
      {
        id: "deepseek-v4.1-flash",
        engine: "maya-ds4",
        upstream_model: "deepseek-v4.1-flash",
        owned_by: "project-maya",
        context_length: null,
      },
    ],
    aliases: { qwen: "qwen3.8-flash-next-iq3_s" },
  };
}

test("stripJsonComments removes // and block comments but not inside strings", () => {
  const src = `{
    // line comment
    "a": "has // slashes and /* stars */ inside",
    /* block
       comment */
    "b": 1 // trailing
  }`;
  const out = stripJsonComments(src);
  const parsed = JSON.parse(out);
  assert.equal(parsed.a, "has // slashes and /* stars */ inside");
  assert.equal(parsed.b, 1);
});

test("stripJsonComments keeps escaped quotes inside strings", () => {
  const parsed = JSON.parse(stripJsonComments(`{"a": "quote \\" then // not a comment"}`));
  assert.equal(parsed.a, 'quote " then // not a comment');
});

test("a valid config parses and applies documented defaults", () => {
  const cfg = validateConfig(baseConfig());
  assert.equal(cfg.listen.port, 8123);
  assert.deepEqual(cfg.listen.apiKey, null);
  assert.equal(cfg.policy.homeEngine, "strata");
  assert.equal(cfg.policy.reclaimTimeoutS, 120, "default reclaim timeout");
  assert.equal(cfg.policy.startRetries, 1, "default start retries");
  assert.equal(cfg.policy.keepaliveCommentS, 15, "default keepalive");
  assert.equal(cfg.engines.length, 2);
  assert.equal(cfg.engines[1].loadPath, null, "maya has no load hook");
  assert.equal(cfg.models[0].contextLength, 262144);
});

test("the shipped example config is itself valid", async () => {
  const cfg = await loadConfig(new URL("../loader.example.jsonc", import.meta.url).pathname);
  assert.ok(cfg.engines.length >= 2, "example declares engines");
  assert.ok(cfg.models.length >= 2, "example declares models");
});

test("engine on the loader's own port is rejected with an actionable message", () => {
  const bad = baseConfig();
  bad.engines[0].base_url = "http://127.0.0.1:8123";
  assert.throws(() => validateConfig(bad), (err: Error) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /loader owns 8123/);
    return true;
  });
});

test("model pointing at an undeclared engine is rejected", () => {
  const bad = baseConfig();
  bad.models[1].engine = "maya-glm";
  assert.throws(() => validateConfig(bad), /references engine "maya-glm" which is not declared/);
});

test("alias pointing at an unknown model is rejected", () => {
  const bad = baseConfig();
  bad.aliases.glm = "glm-5.3-flash";
  assert.throws(() => validateConfig(bad), /alias "glm" points at unknown model/);
});

test("alias colliding with a model id is rejected", () => {
  const bad = baseConfig();
  bad.aliases.qwen = "deepseek-v4.1-flash";
  bad.models.push({ ...bad.models[0], id: "qwen" });
  assert.throws(() => validateConfig(bad), /alias "qwen" collides with a model id/);
});

test("policy maps keyed by unknown engine are rejected, not ignored", () => {
  const bad = baseConfig();
  bad.policy.ready_timeout_s = { strata: 600, typo_engine: 900 };
  assert.throws(() => validateConfig(bad), /ready_timeout_s has key "typo_engine" which is not a declared engine/);
});

test("home_engine must name a declared engine", () => {
  const bad = baseConfig();
  bad.policy.home_engine = "nope";
  assert.throws(() => validateConfig(bad), /home_engine "nope" is not a declared engine/);
});

test("home_engine may be null to disable pinning", () => {
  const ok = baseConfig();
  ok.policy.home_engine = null;
  assert.equal(validateConfig(ok).policy.homeEngine, null);
});

test("duplicate engine and model names are rejected", () => {
  const dupEngine = baseConfig();
  dupEngine.engines.push({ ...dupEngine.engines[0] });
  assert.throws(() => validateConfig(dupEngine), /duplicate engine name "strata"/);

  const dupModel = baseConfig();
  dupModel.models.push({ ...dupModel.models[0] });
  assert.throws(() => validateConfig(dupModel), /duplicate model id "qwen3.8-flash-next-iq3_s"/);
});

test("unknown adapter is rejected", () => {
  const bad = baseConfig();
  bad.engines[0].adapter = "llama.cpp";
  assert.throws(() => validateConfig(bad), /adapter must be "strata" or "maya"/);
});

test("https upstreams are rejected (loopback engines speak http)", () => {
  const bad = baseConfig();
  bad.engines[0].base_url = "https://example.com";
  assert.throws(() => validateConfig(bad), /must use http:/);
});

test("api_key may be a string or an array; both normalize to an array", () => {
  const single = baseConfig();
  single.listen.api_key = "secret";
  assert.deepEqual(validateConfig(single).listen.apiKey, ["secret"]);

  const multi = baseConfig();
  multi.listen.api_key = ["a", "b"];
  assert.deepEqual(validateConfig(multi).listen.apiKey, ["a", "b"]);
});

test("out-of-range and non-integer policy values are rejected", () => {
  const badPort = baseConfig();
  badPort.listen.port = 99999;
  assert.throws(() => validateConfig(badPort), /listen.port must be an integer/);

  const badRetry = baseConfig();
  badRetry.policy = { ...badRetry.policy, start_retries: 99 };
  assert.throws(() => validateConfig(badRetry), /start_retries must be an integer in \[0, 5\]/);

  const badFloat = baseConfig();
  badFloat.policy.guest_idle_evict_s = 1.5;
  assert.throws(() => validateConfig(badFloat), /guest_idle_evict_s must be an integer/);
});

test("missing required fields name the exact path", () => {
  const bad = baseConfig();
  delete (bad.engines[0] as Record<string, unknown>).unit;
  assert.throws(() => validateConfig(bad), /engines\[0\]\.unit is required/);
});

test("loadConfig reports unreadable files as ConfigError", async () => {
  await assert.rejects(() => loadConfig("/nonexistent/loader.jsonc"), ConfigError);
});

// ---- config path resolution (no argument on the command line) --------------

test("an explicit path always wins", () => {
  const exists = () => true;
  assert.equal(resolveConfigPath("/etc/llm-loader/loader.jsonc", exists), "/etc/llm-loader/loader.jsonc");
});

test("with no argument, a local loader.jsonc is used first", () => {
  // Development case: running from the checkout should not pick up an installed
  // config that happens to exist on the same machine.
  const seen: string[] = [];
  const exists = (p: string) => {
    seen.push(p);
    return p === "loader.jsonc";
  };
  assert.equal(resolveConfigPath("", exists), "loader.jsonc");
  assert.deepEqual(seen, ["loader.jsonc"], "must stop at the first hit");
});

test("with no argument, the installed config is found at /etc/llm-loader", () => {
  // The deployed case. Before this, the default was the bare relative name, so
  // under systemd it resolved against WorkingDirectory and failed with ENOENT
  // against a config that plainly exists - which is what led to hand-symlinking
  // the config into the install tree, where the next rsync --delete removed it.
  const exists = (p: string) => p === "/etc/llm-loader/loader.jsonc";
  assert.equal(resolveConfigPath("", exists), "/etc/llm-loader/loader.jsonc");
});

test("when nothing is found, the error names every path tried", () => {
  assert.throws(
    () => resolveConfigPath("", () => false),
    (err: Error) => {
      assert.match(err.message, /loader\.jsonc/);
      assert.match(err.message, /\/etc\/llm-loader\/loader\.jsonc/);
      assert.match(err.message, /Pass the path explicitly/);
      return true;
    },
  );
});

test("memoryFloorGaps names engines whose memory floor is missing or zero", async () => {
  // The shipped example is the case that matters: every engine in it should have
  // a floor, and an omission is normally a copy-paste miss rather than a
  // decision. With no floor, stopEngine skips the wait for MemAvailable and the
  // next engine starts against memory its predecessor has not released.
  const config = await loadConfig(new URL("../loader.example.jsonc", import.meta.url).pathname);
  const covered = config.engines.filter((e) => (config.policy.requiredMemMb[e.name] ?? 0) > 0);
  const gaps = memoryFloorGaps(config);
  assert.ok(covered.length > 0, "the example config should set at least one floor");
  for (const e of config.engines) {
    const floor = config.policy.requiredMemMb[e.name] ?? 0;
    assert.equal(
      gaps.includes(e.name),
      floor <= 0,
      `${e.name} has floor ${floor}; gap membership should be ${floor <= 0}`,
    );
  }
});
