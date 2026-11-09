// test/mem.test.ts - reading both memory pools: /proc/meminfo fields, and the
// amdgpu driver's VRAM files under /sys/class/drm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseMemAvailableMb, parseMemTotalsMb, readAmdMemoryMb, readNvidiaMemoryMb, readGpuMemory, ProcMemReader } from "../src/mem.ts";

// kB values chosen to divide exactly into MB, so the expectations state the
// conversion rather than a rounding artefact.
const MEMINFO = `MemTotal:       65536000 kB
MemFree:         1000000 kB
MemAvailable:   61440000 kB
Buffers:          500000 kB
`;

test("parseMemTotalsMb reads both fields in MB", () => {
  assert.deepEqual(parseMemTotalsMb(MEMINFO), { availableMb: 60_000, totalMb: 64_000 });
});

test("parseMemTotalsMb names the field it could not find", () => {
  assert.throws(() => parseMemTotalsMb("MemTotal: 1 kB"), /MemAvailable not found/);
  assert.throws(() => parseMemTotalsMb("MemAvailable: 1 kB"), /MemTotal not found/);
});

test("the reader's system() and availableMb() agree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "meminfo-"));
  const path = join(dir, "meminfo");
  try {
    await writeFile(path, MEMINFO);
    const reader = new ProcMemReader(path);
    const snapshot = await reader.system();
    assert.equal(snapshot.availableMb, await reader.availableMb());
    assert.equal(snapshot.totalMb, 64_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Build a fake /sys/class/drm tree. `cards` maps a card name to the two files it
 * should contain; a null value means the file is absent.
 */
async function fakeDrm(
  cards: Record<string, { used: string | null; total: string | null }>,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "drm-"));
  for (const [card, files] of Object.entries(cards)) {
    const device = join(root, card, "device");
    await mkdir(device, { recursive: true });
    if (files.used !== null) await writeFile(join(device, "mem_info_vram_used"), files.used);
    if (files.total !== null) await writeFile(join(device, "mem_info_vram_total"), files.total);
  }
  return root;
}

test("readGpuMemoryMb reads one card's VRAM in MB", async () => {
  // Values as the driver writes them: bytes, with a trailing newline.
  const root = await fakeDrm({
    card0: { used: "2147483648\n", total: "25769803776\n" },
  });
  try {
    assert.deepEqual(await readAmdMemoryMb(root), { usedMb: 2048, totalMb: 24576, cards: ["card0"] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readGpuMemoryMb sums cards and ignores connector entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "drm-"));
  try {
    for (const [card, files] of [
      ["card0", { used: "1073741824", total: "17179869184" }],
      ["card1", { used: "536870912", total: "8589934592" }],
    ] as const) {
      const device = join(root, card, "device");
      await mkdir(device, { recursive: true });
      await writeFile(join(device, "mem_info_vram_used"), files.used);
      await writeFile(join(device, "mem_info_vram_total"), files.total);
    }
    // The same directory holds per-output entries with no memory files.
    await mkdir(join(root, "card0-HDMI-A-1", "device"), { recursive: true });

    assert.deepEqual(await readAmdMemoryMb(root), {
      usedMb: 1536,
      totalMb: 24576,
      cards: ["card0", "card1"],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a host with no readable VRAM reports no GPU figure at all", async () => {
  // No directory at all: the loader runs on a machine with no GPU visible.
  assert.equal(await readAmdMemoryMb("/nonexistent/drm"), null);

  // A card with no memory files: an integrated GPU, or a driver that does not
  // expose them. A 0/0 bar would read as a measurement.
  const empty = await fakeDrm({ card0: { used: null, total: null } });
  try {
    assert.equal(await readAmdMemoryMb(empty), null);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }

  // total=0 means the same thing.
  const zero = await fakeDrm({ card0: { used: "0", total: "0" } });
  try {
    assert.equal(await readAmdMemoryMb(zero), null);
  } finally {
    await rm(zero, { recursive: true, force: true });
  }
});

test("one unusable card does not lose the others", async () => {
  const root = await fakeDrm({
    card0: { used: "1073741824", total: "17179869184" },
    card1: { used: null, total: "8589934592" },
  });
  try {
    assert.deepEqual(await readAmdMemoryMb(root), { usedMb: 1024, totalMb: 16384, cards: ["card0"] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the reader's gpu() reports nothing when the DRM root is absent", async () => {
  const reader = new ProcMemReader("/proc/meminfo", "/nonexistent/drm");
  assert.equal(await reader.gpu(), null);
});

test("the swap gate's contract is unchanged by the display fields", async () => {
  // availableMb() is what required_mem_mb is compared against. It must keep
  // agreeing with the parse used by the tests of the gate itself.
  const dir = await mkdtemp(join(tmpdir(), "meminfo-"));
  const path = join(dir, "meminfo");
  try {
    await writeFile(path, MEMINFO);
    const reader = new ProcMemReader(path);
    assert.equal(await reader.availableMb(), parseMemAvailableMb(MEMINFO));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** A fake nvidia-smi: returns the given stdout, or reports the tool missing. */
function fakeNvidia(output: string | null, code = 0) {
  return async (file: string, args: string[]) => {
    if (output === null) throw new Error("spawn nvidia-smi ENOENT");
    return { code, stdout: output, stderr: "" };
  };
}

test("the NVIDIA reader parses nvidia-smi CSV in MiB", async () => {
  const exec = fakeNvidia("2048, 24576\n");
  assert.deepEqual(await readNvidiaMemoryMb(exec), { usedMb: 2048, totalMb: 24576, cards: ["gpu0"] });
});

test("the NVIDIA reader sums GPUs", async () => {
  const exec = fakeNvidia("1024, 16384\n512, 8192\n");
  assert.deepEqual(await readNvidiaMemoryMb(exec), { usedMb: 1536, totalMb: 24576, cards: ["gpu0", "gpu1"] });
});

test("a host without nvidia-smi reports no GPU figure", async () => {
  // Expected on an AMD box: the absence of the tool is not a fault.
  assert.equal(await readNvidiaMemoryMb(fakeNvidia(null)), null);
  // A non-zero exit (no driver loaded) is the same.
  assert.equal(await readNvidiaMemoryMb(fakeNvidia("", 1)), null);
  // Unparseable output too.
  assert.equal(await readNvidiaMemoryMb(fakeNvidia("ERROR: no driver\n")), null);
});

test("vendor detection prefers the driver that answers, without running a process for AMD", async () => {
  const root = await fakeDrm({ card0: { used: "1073741824", total: "17179869184" } });
  const calls: string[] = [];
  const exec = async (file: string) => {
    calls.push(file);
    return { code: 0, stdout: "1, 2\n", stderr: "" };
  };
  try {
    const amd = await readGpuMemory({ drmRoot: root, exec });
    assert.deepEqual(amd, { usedMb: 1024, totalMb: 16384, cards: ["card0"] });
    assert.deepEqual(calls, [], "an AMD host never runs nvidia-smi");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("vendor detection falls through to nvidia-smi when no card reports VRAM", async () => {
  const exec = async (file: string, args: string[]) => {
    assert.equal(file, "nvidia-smi");
    assert.ok(args.some((a) => a.startsWith("--query-gpu=memory.used,memory.total")));
    return { code: 0, stdout: "8192, 49152\n", stderr: "" };
  };
  const gpu = await readGpuMemory({ drmRoot: "/nonexistent/drm", exec });
  assert.deepEqual(gpu, { usedMb: 8192, totalMb: 49152, cards: ["gpu0"] });
});

test("a host with neither driver reports nothing at all", async () => {
  assert.equal(await readGpuMemory({ drmRoot: "/nonexistent/drm", exec: fakeNvidia(null) }), null);
});
