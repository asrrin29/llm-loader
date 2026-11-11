// Source-level invariants. These exist because Node's type-stripping mode is
// stricter than tsc, and the violations it rejects are invisible until runtime.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// This file lives in test/, so the project root is one level up - not two.
const ROOT = new URL("../", import.meta.url);

function sources(dir: string): Array<{ name: string; text: string }> {
  const root = new URL(`${dir}/`, ROOT).pathname;
  return readdirSync(root)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({ name: `${dir}/${f}`, text: readFileSync(`${root}/${f}`, "utf8") }));
}

test("no TypeScript parameter properties (unsupported by Node's strip-only mode)", () => {
  const offenders: string[] = [];
  // Matches `constructor(... private x` / `public` / `protected` / bare `readonly`.
  const pattern = /constructor\s*\((?:[^)]*\b(?:private|public|protected|readonly)\b[^)]*)?\)/;
  for (const { name, text } of [...sources("src"), ...sources("test")]) {
    text.split("\n").forEach((line, i) => {
      if (pattern.test(line)) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `parameter properties are rejected by node --experimental-strip-types:\n${offenders.join("\n")}`);
});

test("no doc comments containing a nested */ (silently closes the comment)", () => {
  const offenders: string[] = [];
  for (const { name, text } of [...sources("src"), ...sources("test")]) {
    text.split("\n").forEach((line, i) => {
      // A line opening a block comment and closing it again with content that
      // itself contains */ is the exact failure mode hit in config.ts.
      if (/^[\s*/]*\/\*\*.*\*\/.*\*\//.test(line)) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("every module in src/ is reachable from the entrypoint", () => {
  const entry = readFileSync(new URL("src/index.ts", ROOT).pathname, "utf8");
  const files = readdirSync(new URL("src/", ROOT).pathname).filter((f) => f.endsWith(".ts"));

  // Build the import graph from index.ts and assert nothing is orphaned.
  const seen = new Set<string>();
  const queue = ["index.ts"];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(new URL(`src/${file}`, ROOT).pathname, "utf8");
    for (const m of text.matchAll(/from "\.\/([a-z-]+\.ts)"/g)) queue.push(m[1]);
  }
  const orphans = files.filter((f) => !seen.has(f));
  assert.deepEqual(orphans, [], "unreachable modules are dead code or a missing wiring");
});

test("the loader unit allows enough memory for the accepted request body", () => {
  // A request body is read, decoded, parsed and re-encoded, so it costs several
  // times its own size at once. The accepted size lives in src/proxy.ts and the
  // memory limit lives in the unit. One moving without the other gives a service
  // killed by systemd on a request that was supposed to be allowed.
  const proxy = readFileSync(new URL("src/proxy.ts", ROOT).pathname, "utf8");
  const unit = readFileSync(new URL("deploy/systemd/llm-loader.service", ROOT).pathname, "utf8");

  const bodyMatch = proxy.match(/MAX_REQUEST_BODY_BYTES = ([\d_ *]+);/);
  const maxMatch = unit.match(/^MemoryMax=(\d+)([KMGT]?)B?$/m);
  assert.ok(bodyMatch, "the request body limit must be a readable literal in src/proxy.ts");
  assert.ok(maxMatch, "the loader unit must declare MemoryMax");

  // The literal is a product such as `100 * 1024 * 1024`.
  const bodyBytes = bodyMatch[1]
    .split("*")
    .map((part) => Number(part.trim().replace(/_/g, "")))
    .reduce((total, factor) => total * factor, 1);
  assert.ok(Number.isFinite(bodyBytes) && bodyBytes > 0, "the request body limit must evaluate");

  // systemd reads these suffixes as binary multiples.
  const scale = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[maxMatch[2]] ?? 1;
  const memoryMax = Number(maxMatch[1]) * scale;

  // Five times was measured, not estimated: a 95 MB body reached about 460 MB of
  // RSS above the process baseline.
  assert.ok(
    memoryMax >= bodyBytes * 5,
    `MemoryMax=${memoryMax} must cover a ${bodyBytes} byte request at its measured peak (5x)`,
  );
});
