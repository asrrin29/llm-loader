// Tests for config loading and validation. Run: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  stripJsonComments,
  validateConfig,
  loadConfig,
  resolveConfigPath,
  memoryFloorGaps,
  expandHome,
  duplicateKeys,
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

test("the engine idle timeout is configurable, and 0 turns the timer off", () => {
  const withValue = baseConfig();
  (withValue.policy as Record<string, unknown>).engine_idle_timeout_s = 30;
  assert.equal(validateConfig(withValue).policy.engineIdleTimeoutS, 30);

  const off = baseConfig();
  (off.policy as Record<string, unknown>).engine_idle_timeout_s = 0;
  assert.equal(validateConfig(off).policy.engineIdleTimeoutS, 0, "0 is a valid value, not a missing one");

  assert.throws(
    () => validateConfig({ ...baseConfig(), policy: { engine_idle_timeout_s: "soon" } }),
    /policy\.engine_idle_timeout_s/,
  );
});

test("a valid config parses and applies documented defaults", () => {
  const cfg = validateConfig(baseConfig());
  assert.equal(cfg.listen.port, 8123);
  assert.deepEqual(cfg.listen.apiKey, null);
  assert.equal(cfg.policy.homeEngine, "strata");
  assert.equal(cfg.policy.reclaimTimeoutS, 120, "default reclaim timeout");
  assert.equal(cfg.policy.startRetries, 1, "default start retries");
  assert.equal(cfg.policy.keepaliveCommentS, 15, "default keepalive");
  assert.equal(cfg.policy.engineIdleTimeoutS, 900, "default engine idle timeout");
  assert.equal(cfg.engines.length, 2);
  assert.equal(cfg.engines[1].loadPath, null, "maya has no load hook");
  assert.equal(cfg.models[0].contextLength, 262144);
});

test("the shipped example config is itself valid", async () => {
  const cfg = await loadConfig(new URL("../loader.example.jsonc", import.meta.url).pathname);
  assert.ok(cfg.engines.length >= 2, "example declares engines");
  assert.ok(cfg.models.length >= 2, "example declares models");
});

test("the example config does not contradict the documented defaults", async () => {
  // The example is the documentation for policy values. When a default in
  // src/config.ts changes and the example is not updated, the file tells a reader
  // a number the loader will not use. Only values the example states are compared,
  // so an example may still omit an optional field.
  const examplePath = new URL("../loader.example.jsonc", import.meta.url).pathname;
  const shipped = await loadConfig(examplePath);
  const bare = validateConfig({
    listen: { host: "127.0.0.1", port: 8123 },
    engines: [
      {
        name: "e",
        unit: "e.service",
        base_url: "http://127.0.0.1:9001",
        health: { state_url: "/health", models_url: "/v1/models", ready_when: "reachable" },
      },
    ],
    models: [{ id: "m", engine: "e", upstream_model: "m" }],
  });

  const scalars = [
    "guestIdleEvictS",
    "maxWaitS",
    "keepaliveCommentS",
    "readyPollS",
    "reclaimTimeoutS",
    "engineIdleTimeoutS",
    "startRetries",
  ] as const;
  for (const key of scalars) {
    assert.equal(
      shipped.policy[key],
      bare.policy[key],
      `${examplePath} states a different ${key} than the default in src/config.ts`,
    );
  }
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

test("an engine is not named by a product, so any engine block is accepted", () => {
  // Nothing in the loader needs to recognise an engine. An OpenAI-compatible
  // server it has never heard of is configured exactly like one it has: a unit,
  // an address, and which endpoints answer which questions.
  const ok = baseConfig();
  ok.engines.push({
    name: "llama-server",
    unit: "llama-server.service",
    base_url: "http://127.0.0.1:8080",
    api_key_env: null,
    health: { state_url: "/health", models_url: "/v1/models", ready_when: "reachable" },
    load_path: null,
    unload_path: null,
    log_path: null,
  });
  ok.models.push({
    id: "llama-gguf",
    engine: "llama-server",
    upstream_model: "qwen2.5-7b-q4",
    owned_by: "llama-server",
    context_length: null,
  });
  const parsed = validateConfig(ok);
  assert.equal(parsed.engines.length, 3);
  assert.equal(parsed.engines[2].health.readyWhen, "reachable");
});

test("the retired adapter field is rejected with the field that replaces it", () => {
  const bad = baseConfig();
  bad.engines[0].adapter = "strata";
  assert.throws(
    () => validateConfig(bad),
    /unknown key\(s\): adapter\. The "adapter" field is no longer used/,
    "a config written for an earlier version must say what to change",
  );
});

test("a misspelled engine key is rejected rather than ignored", () => {
  // Silently dropping it would leave the engine looking like one with no load
  // endpoint, which is a much harder fault to trace.
  const bad = baseConfig();
  bad.engines[0].load_pat = "/load";
  assert.throws(() => validateConfig(bad), /unknown key\(s\): load_pat/);
});

test("two engines on one address are rejected", () => {
  // Without this, one engine reports "not reachable" forever and reads as broken.
  const bad = baseConfig();
  bad.engines[1].base_url = bad.engines[0].base_url;
  assert.throws(() => validateConfig(bad), /both use 127\.0\.0\.1:8124\. Each engine needs its own address/);
});

test("two engines may share a port on different hosts", () => {
  const ok = baseConfig();
  ok.engines[0].base_url = "http://127.0.0.1:8080";
  ok.engines[1].base_url = "http://127.0.0.2:8080";
  assert.equal(validateConfig(ok).engines.length, 2);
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
  // The installed case. A relative default resolves against the service's
  // WorkingDirectory, so the installed path has to be reachable on its own. A
  // symlink into the install tree does not solve it: rsync --delete removes it.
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

test("expandHome only touches a leading ~", () => {
  // A config value is not a shell word, and Node's fs does not expand ~ - it
  // reads a path literally named "~". Someone writing what they would type at a
  // prompt should get the path they meant, and a ~ inside a filename must stay put.
  // A made-up home: what is under test is the substitution, not any real account.
  const env = { HOME: "/home/someone" } as NodeJS.ProcessEnv;
  assert.equal(expandHome("~/maya.log", env), "/home/someone/maya.log");
  assert.equal(expandHome("~", env), "/home/someone");
  assert.equal(expandHome("/already/absolute.log", env), "/already/absolute.log");
  assert.equal(expandHome("./relative.log", env), "./relative.log");
  assert.equal(expandHome("logs/m~y.log", env), "logs/m~y.log", "~ mid-path is part of the name");
  assert.equal(expandHome("/x/~/y.log", env), "/x/~/y.log");
  // No home to expand to: leave it alone so the caller's error names the real path.
  assert.equal(expandHome("~/maya.log", {} as NodeJS.ProcessEnv), "~/maya.log");
});

test("a log_path written with ~ resolves to the home directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "llm-loader-home-"));
  try {
    const cfg = baseConfig();
    cfg.engines[0].log_path = "~/engine.log";
    const path = join(dir, "tilde.jsonc");
    await writeFile(path, JSON.stringify(cfg, null, 2));
    const parsed = await loadConfig(path);
    assert.equal(parsed.engines[0].logPath, `${process.env.HOME}/engine.log`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("duplicateKeys finds a key repeated in the same object and reports its line", () => {
  const src = ['{', '  "a": 1,', '  "b": 2,', '  "a": 3', '}'].join("\n");
  assert.deepEqual(duplicateKeys(src), [{ key: "a", line: 2 }], "must name the key and where it first appeared");
});

test("duplicateKeys ignores the same key in different objects", () => {
  // Normal and correct: every engine in engines[] has a "name". Only a repeat
  // within one object is a mistake.
  const src = JSON.stringify({
    engines: [{ name: "strata", log_path: "/a" }, { name: "maya", log_path: "/b" }],
  });
  assert.deepEqual(duplicateKeys(src), []);
});

test("duplicateKeys is not fooled by key-like text inside string values", () => {
  const src = [
    "{",
    '  "model_id": "contains a colon: and a quoted word",',
    '  "path": "/tmp/a-b",',
    '  "model_id": "second one"',
    "}",
  ].join("\n");
  assert.deepEqual(duplicateKeys(src), [{ key: "model_id", line: 2 }]);
});

test("comments naming a key are not reported as duplicates", () => {
  // The case that matters, because loader configs are commented heavily: an engine
  // block with a line like `// "log_path": ... goes here` must not make the real
  // single log_path look duplicated. loadConfig passes comment-stripped text, and
  // stripping preserves newlines so the reported line numbers still match the file.
  const src = [
    "{",
    '  "engines": [',
    "    {",
    '      "name": "strata",',
    '      // a note mentioning "log_path" and "name" in prose',
    '      "log_path": "/real/path.log"',
    "    }",
    "  ]",
    "}",
  ].join("\n");
  // Prose that merely mentions a key is not a key: detection requires a following
  // colon. A comment written in JSON syntax is, which is exactly why loadConfig
  // checks the comment-stripped text rather than the raw file.
  assert.deepEqual(duplicateKeys(src), [], "prose naming a key must not be reported");
  assert.deepEqual(duplicateKeys(stripJsonComments(src)), [], "comment-stripped text must be clean");

  const jsoncComment = [
    "{",
    '  "log_path": "/real/path.log",',
    '  // "log_path": the placeholder form was "TODO-HOST:/path"',
    "}",
  ].join("\n");
  assert.deepEqual(duplicateKeys(jsoncComment), [{ key: "log_path", line: 2 }], "raw text does see a JSON-shaped comment");
  assert.deepEqual(duplicateKeys(stripJsonComments(jsoncComment)), [], "and stripping removes that false positive");
});

test("stripping comments preserves line numbers", () => {
  // duplicateKeys reports line numbers an operator is told to open the file at, so
  // the stripper must remove comment bodies without collapsing lines.
  const src = ["// line one", "/* two", "three */", '{ "a": 1, "a": 2 }'].join("\n");
  const stripped = stripJsonComments(src);
  assert.equal(stripped.split("\n").length, src.split("\n").length);
  assert.deepEqual(duplicateKeys(stripped), [{ key: "a", line: 4 }]);
});

test("loadConfig rejects a config with duplicate keys rather than picking one", async () => {
  // This happened in this project's own example config: a strata block carried a
  // real log path and, below it, a TODO-HOST placeholder. JSON.parse keeps the
  // last value and reports nothing, so the working path vanished silently and the
  // only symptom was "could not read TODO-HOST:..." during an engine failure.
  const dir = await mkdtemp(join(tmpdir(), "llm-loader-dup-"));
  try {
    const cfg = baseConfig();
    const path = join(dir, "dup.jsonc");
    const text = JSON.stringify(cfg, null, 2);
    const patched = text.replace(
      '"log_path": null',
      '"log_path": "/real/path.log",\n      "log_path": "TODO-HOST:/placeholder.log"',
    );
    assert.notEqual(patched, text, "the fixture must actually contain a duplicate");
    await writeFile(path, patched);
    await assert.rejects(
      () => loadConfig(path),
      (err: Error) => {
        assert.match(err.message, /duplicate keys/i);
        assert.match(err.message, /log_path/, "must name the duplicated key");
        assert.match(err.message, /line \d+/, "must point at where it was written");
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
