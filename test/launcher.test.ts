// Tests for bin/llm-loader, the launcher the systemd unit calls.
//
// Its only job is to pick the right Node invocation per installed version, which
// is exactly the kind of logic that reads fine and fails on one host. The unit's
// ExecStart broke on tbr-llm02 with ERR_UNKNOWN_FILE_EXTENSION because a hard-coded
// `node src/index.ts` is correct for only one Node range, so this is exercised
// against stub `node` binaries rather than assumed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";

const ROOT = new URL("../", import.meta.url).pathname;
const LAUNCHER = `${ROOT}bin/llm-loader`;

/**
 * Build a fake `node` that reports `version` for `-p process.versions.node` and
 * otherwise echoes the argv it received, so assertions are about the flags.
 */
function stubNode(dir: string, version: string | null): string {
  mkdirSync(dir, { recursive: true });
  const path = `${dir}/node`;
  const body =
    version === null
      ? `#!/bin/sh\necho "not-a-version"\n`
      : `#!/bin/sh\nif [ "$1" = "-p" ]; then echo ${version}; exit 0; fi\necho "ARGV: $*"\n`;
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function run(nodePath: string, ...args: string[]) {
  const res = spawnSync(LAUNCHER, args, {
    encoding: "utf8",
    env: { ...process.env, LLM_LOADER_NODE: nodePath },
    timeout: 20_000,
  });
  return { out: `${res.stdout ?? ""}${res.stderr ?? ""}`, code: res.status };
}

// Type-stripping timeline:
//   < 22.6        no .ts loader      -> must fail with a readable message
//   22.6 - 22.17  flag required      -> must add --experimental-strip-types
//   22.18+        default            -> must add nothing
//   23.0 - 23.5   flag required again
//   23.6+         default
const CASES: Array<{ version: string; expect: "bare" | "flag" | "reject" }> = [
  { version: "20.19.0", expect: "reject" },
  { version: "22.5.1", expect: "reject" },
  { version: "22.6.0", expect: "flag" },
  { version: "22.17.0", expect: "flag" },
  { version: "22.18.0", expect: "bare" },
  { version: "22.22.1", expect: "bare" }, // tbr-llm02's interactive node
  { version: "22.23.3", expect: "bare" },
  { version: "23.0.0", expect: "flag" },
  { version: "23.5.0", expect: "flag" },
  { version: "23.6.0", expect: "bare" },
  { version: "24.1.0", expect: "bare" },
];

for (const { version, expect } of CASES) {
  test(`launcher on Node ${version}: ${expect}`, () => {
    const dir = `/tmp/llm-loader-stub-${version}`;
    try {
      const node = stubNode(dir, version);
      const { out, code } = run(node, "/etc/llm-loader/loader.jsonc", "--log-level", "info");

      if (expect === "reject") {
        assert.notEqual(code, 0, `${version} must be refused, not launched`);
        assert.match(out, new RegExp(version.replace(".", "\\.")), "must name the version found");
        return;
      }

      assert.equal(code, 0, `expected success, got exit ${code}: ${out}`);
      if (expect === "flag") {
        assert.match(out, /--experimental-strip-types/, `${version} must get the flag`);
      } else {
        assert.doesNotMatch(out, /--experimental-strip-types/, `${version} must not get the flag`);
      }
      // Arguments must survive untouched, and the entrypoint must be the real one.
      assert.match(out, /src\/index\.ts \/etc\/llm-loader\/loader\.jsonc --log-level info/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("launcher refuses an unsupported Node with the version named", () => {
  const dir = "/tmp/llm-loader-stub-reject";
  try {
    const { out, code } = run(stubNode(dir, "20.19.0"));
    assert.notEqual(code, 0, "must not launch on an unsupported Node");
    assert.match(out, /20\.19\.0/, "must name the version it found");
    assert.doesNotMatch(out, /ERR_UNKNOWN_FILE_EXTENSION/, "must not fail cryptically");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launcher handles a version string it cannot parse", () => {
  const dir = "/tmp/llm-loader-stub-bad";
  try {
    const { out, code } = run(stubNode(dir, null));
    assert.notEqual(code, 0);
    assert.match(out, /cannot determine Node version/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing node binary is reported, not thrown as ENOENT", () => {
  const { out, code } = run("/tmp/llm-loader-stub-none/node");
  assert.notEqual(code, 0);
  assert.match(out, /not found on PATH/);
});

test("the systemd unit must not hard-code a node invocation", () => {
  // Regression guard for the actual failure: ExecStart calling node directly is
  // correct for one Node range and fails on every other one.
  const unit = readFileSync(`${ROOT}deploy/systemd/llm-loader.service`, "utf8");
  const execStart = unit
    .split("\n")
    .filter((l) => /^\s*ExecStart=/.test(l))
    .join("\n");
  assert.ok(execStart.length > 0, "unit must define ExecStart");
  assert.match(execStart, /bin\/llm-loader/, "ExecStart must go through the launcher");
  assert.doesNotMatch(execStart, /(^|\s)node\s/, "ExecStart must not invoke node directly");
});
