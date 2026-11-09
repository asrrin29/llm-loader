// test/mem.test.ts - reading both memory pools: /proc/meminfo fields, and the
// amdgpu driver's VRAM files under /sys/class/drm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseMemAvailableMb, parseMemTotalsMb, readGpuMemoryMb, ProcMemReader } from "../src/mem.ts";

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
    assert.deepEqual(await readGpuMemoryMb(root), { usedMb: 2048, totalMb: 24576, cards: ["card0"] });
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

    assert.deepEqual(await readGpuMemoryMb(root), {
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
  assert.equal(await readGpuMemoryMb("/nonexistent/drm"), null);

  // A card with no memory files: an integrated GPU, or a driver that does not
  // expose them. A 0/0 bar would read as a measurement.
  const empty = await fakeDrm({ card0: { used: null, total: null } });
  try {
    assert.equal(await readGpuMemoryMb(empty), null);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }

  // total=0 means the same thing.
  const zero = await fakeDrm({ card0: { used: "0", total: "0" } });
  try {
    assert.equal(await readGpuMemoryMb(zero), null);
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
    assert.deepEqual(await readGpuMemoryMb(root), { usedMb: 1024, totalMb: 16384, cards: ["card0"] });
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
