// Tests for bin/llm-loader, the launcher the systemd unit calls.
//
// Its only job is to decide how to invoke the interpreter so that a .ts
// entrypoint loads. That decision is made by *probing* the interpreter, not by
// comparing version numbers, because whether type stripping is on by default is a
// property of a build, not of its version: tbr-llm02's /usr/bin/node reports
// v22.22.1 and rejects a bare .ts file, while a v22.23.3 accepts one. The
// version table this launcher used to carry guessed wrong for the first host it
// was deployed to, the unit died with ERR_UNKNOWN_FILE_EXTENSION, and every test
// passed - because the tests ran on an interpreter that happened to support it.
//
// So the stubs below are built around what an interpreter *accepts*, not around
// what it claims to be, which is the thing that actually broke.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";

const ROOT = new URL("../", import.meta.url).pathname;
const LAUNCHER = `${ROOT}bin/llm-loader`;

interface Stub {
  /** Reported by `-p process.versions.node`. Informational only. */
  version?: string;
  /** Whether this stub will run a .ts file with no flag. */
  bare?: boolean;
  /** Whether this stub will run a .ts file with --experimental-strip-types. */
  flag?: boolean;
}

/**
 * Build a fake `node` that reports a version, accepts or refuses a .ts file
 * depending on whether `--experimental-strip-types` is present, and otherwise
 * echoes the argv it received so assertions are about the flags.
 */
function stubNode(dir: string, stub: Stub): string {
  mkdirSync(dir, { recursive: true });
  const path = `${dir}/node`;
  const version = stub.version ?? "22.22.1";
  const body = [
    "#!/bin/sh",
    `if [ "$1" = "-p" ]; then echo ${version}; exit 0; fi`,
    // Record every .ts path this stub is handed, including the probe run whose
    // output the launcher discards. Lets the cleanup test assert on the real path.
    'for a in "$@"; do case "$a" in *.ts) printf "%s\\n" "$a" >> "$0.seen";; esac; done',
    "flag=0",
    'for a in "$@"; do if [ "$a" = "--experimental-strip-types" ]; then flag=1; fi; done',
    `if [ "\${flag:-0}" = "1" ]; then ok=${stub.flag ? 1 : 0}; else ok=${stub.bare ? 1 : 0}; fi`,
    'if [ "$ok" = "1" ]; then echo "ARGV: $*"; exit 0; fi',
    'echo "stub-node: cannot load this file" >&2',
    "exit 1",
    "",
  ].join("\n");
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

const ARGS = ["/etc/llm-loader/loader.jsonc", "--log-level", "info"];

/** Arguments must survive untouched and the entrypoint must be the real one. */
function assertArgvPassthrough(out: string) {
  assert.match(out, /src\/index\.ts \/etc\/llm-loader\/loader\.jsonc --log-level info/);
}

test("an interpreter that runs .ts unflagged gets no flag", () => {
  const dir = "/tmp/llm-loader-stub-bare";
  try {
    const { out, code } = run(stubNode(dir, { version: "22.23.3", bare: true }), ...ARGS);
    assert.equal(code, 0, `expected success, got exit ${code}: ${out}`);
    assert.doesNotMatch(out, /--experimental-strip-types/, "must not add a flag that is not needed");
    assert.match(out, /mode=none/);
    assertArgvPassthrough(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interpreter that needs the flag gets exactly the flag pair", () => {
  const dir = "/tmp/llm-loader-stub-flag";
  try {
    // This is the tbr-llm02 shape: refuses a bare .ts, accepts the flagged one.
    const { out, code } = run(stubNode(dir, { version: "22.22.1", flag: true }), ...ARGS);
    assert.equal(code, 0, `expected success, got exit ${code}: ${out}`);
    assert.match(
      out,
      /--experimental-strip-types --disable-warning=ExperimentalWarning/,
      "must add the flag and silence the ExperimentalWarning",
    );
    assert.match(out, /mode=flag/);
    assertArgvPassthrough(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the decision follows the interpreter, not the version string", () => {
  // Two stubs that report the *same* version but disagree about .ts must be
  // handled differently. A version table could not have done this, and it is the
  // exact shape of the failure that took the unit down on tbr-llm02.
  const bareDir = "/tmp/llm-loader-stub-same-a";
  const flagDir = "/tmp/llm-loader-stub-same-b";
  try {
    const bare = run(stubNode(bareDir, { version: "22.22.1", bare: true }), ...ARGS);
    const flagged = run(stubNode(flagDir, { version: "22.22.1", flag: true }), ...ARGS);

    assert.equal(bare.code, 0, bare.out);
    assert.equal(flagged.code, 0, flagged.out);
    assert.doesNotMatch(bare.out, /--experimental-strip-types/);
    assert.match(flagged.out, /--experimental-strip-types/);
  } finally {
    rmSync(bareDir, { recursive: true, force: true });
    rmSync(flagDir, { recursive: true, force: true });
  }
});

test("an interpreter that cannot run .ts at all is refused with a named version", () => {
  const dir = "/tmp/llm-loader-stub-none";
  try {
    const { out, code } = run(stubNode(dir, { version: "20.19.0" }), ...ARGS);
    assert.notEqual(code, 0, "must not launch when neither mode works");
    assert.match(out, /20\.19\.0/, "must name the version it found");
    assert.match(out, /cannot run a \.ts file/);
    assert.doesNotMatch(out, /ERR_UNKNOWN_FILE_EXTENSION/, "must not fail cryptically");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a version string it cannot parse does not change the outcome", () => {
  // The version is used for the message only; the probe decides. A build that
  // reports something unparseable must still be handled correctly.
  const dir = "/tmp/llm-loader-stub-weird";
  try {
    const { out, code } = run(stubNode(dir, { version: "not-a-version", flag: true }), ...ARGS);
    assert.equal(code, 0, `expected success, got exit ${code}: ${out}`);
    assert.match(out, /--experimental-strip-types/);
    assertArgvPassthrough(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing node binary is reported, not thrown as ENOENT", () => {
  const { out, code } = run("/tmp/llm-loader-stub-absent/node");
  assert.notEqual(code, 0);
  assert.match(out, /not found on PATH/);
});

test("the probe leaves no temporary directory behind", () => {
  // Counting entries in a shared /tmp would be flaky, so read the probe path
  // back from the stub, which records every .ts path it is handed. This caught a
  // real leak: exec replaces the shell, so an EXIT trap alone never runs on the
  // success path, and Restart=always would leave one directory behind per start.
  const dir = "/tmp/llm-loader-stub-cleanup";
  try {
    const node = stubNode(dir, { bare: true });
    const { code } = run(node, ...ARGS);
    assert.equal(code, 0);

    const seen = readFileSync(`${node}.seen`, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((p) => p.includes("probe.ts"));
    assert.ok(seen.length > 0, "the stub should have been handed a probe file");
    for (const path of seen) {
      assert.ok(!existsSync(path), `probe file must be removed before exec: ${path}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the systemd unit must not hard-code a node invocation", () => {
  // Regression guard for the actual failure: ExecStart calling node directly is
  // correct for one interpreter build and fails on every other one.
  const unit = readFileSync(`${ROOT}deploy/systemd/llm-loader.service`, "utf8");
  const execStart = unit
    .split("\n")
    .filter((l) => /^\s*ExecStart=/.test(l))
    .join("\n");
  assert.ok(execStart.length > 0, "unit must define ExecStart");
  assert.match(execStart, /bin\/llm-loader/, "ExecStart must go through the launcher");
  assert.doesNotMatch(execStart, /(^|\s)node\s/, "ExecStart must not invoke node directly");
});
