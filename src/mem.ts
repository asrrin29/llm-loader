// mem.ts - the memory gate for engine swaps, and the memory figures the status
// page shows.
//
// An engine can pin most of the free RAM on a single-GPU box, so a swap is safe
// only after the previous engine's memory is actually back. MemAvailable is the
// signal to poll: a unit reporting "inactive" can still precede page-cache
// reclaim, and a fixed delay is either too short (the load fails) or too long
// (the client waits for nothing).
//
// System memory and GPU memory are separate quantities and are never compared
// with each other. required_mem_mb is a system-memory floor; a model's VRAM need
// is not checked by the loader at all. The page shows both because an operator
// deciding whether to load a model needs both, and because the two fail in
// different ways.
import { readdir, readFile } from "node:fs/promises";

const MEMINFO = "/proc/meminfo";
const DRM_ROOT = "/sys/class/drm";

/** Parse MemAvailable out of /proc/meminfo content, in MB. Exported for tests. */
export function parseMemAvailableMb(meminfo: string): number {
  const line = meminfo.split("\n").find((l) => l.startsWith("MemAvailable:"));
  if (!line) throw new Error("MemAvailable not found in /proc/meminfo");
  const kb = Number(line.split(/\s+/)[1]);
  if (!Number.isFinite(kb)) throw new Error(`unparseable MemAvailable line: ${line}`);
  return Math.floor(kb / 1024);
}

export interface MemReader {
  availableMb(): Promise<number>;
}

/**
 * System memory, in MB. `totalMb` is MemTotal, so a bar can show what fraction
 * is in use rather than assuming a machine size.
 */
export interface MemSnapshot {
  availableMb: number;
  totalMb: number;
}

/** Parse MemTotal and MemAvailable out of /proc/meminfo content, in MB. */
export function parseMemTotalsMb(meminfo: string): MemSnapshot {
  const field = (name: string): number => {
    const line = meminfo.split("\n").find((l) => l.startsWith(`${name}:`));
    if (!line) throw new Error(`${name} not found in /proc/meminfo`);
    const kb = Number(line.split(/\s+/)[1]);
    if (!Number.isFinite(kb)) throw new Error(`unparseable ${name} line: ${line}`);
    return Math.floor(kb / 1024);
  };
  return { availableMb: field("MemAvailable"), totalMb: field("MemTotal") };
}

/**
 * GPU memory, in MB, summed over the cards that report it.
 *
 * The `amdgpu` driver exposes VRAM through sysfs, which needs no extra software
 * and no elevation. `rocm-smi` is not called: it is not guaranteed to be
 * installed, and it would add a process and an output format to parse for a
 * number that is already in a file.
 *
 * Cards that report no total are skipped. A device with 0 bytes of VRAM, or one
 * whose files are unreadable, contributes nothing rather than making a 0/0 bar.
 */
export interface GpuMemory {
  usedMb: number;
  totalMb: number;
  /** Card names read, for the page to name its source. */
  cards: string[];
}

export async function readGpuMemoryMb(root: string = DRM_ROOT): Promise<GpuMemory | null> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    // No DRM directory: this host has no GPU visible to the driver.
    return null;
  }

  // Only the render nodes. The same directory holds connector entries such as
  // card0-HDMI-A-1, which have no memory files.
  const cards = entries.filter((name) => /^card\d+$/.test(name)).sort();
  let usedMb = 0;
  let totalMb = 0;
  const read: string[] = [];

  for (const card of cards) {
    const numbers = await Promise.all([
      readNumber(`${root}/${card}/device/mem_info_vram_used`),
      readNumber(`${root}/${card}/device/mem_info_vram_total`),
    ]);
    const [used, total] = numbers;
    if (used === null || total === null || total <= 0) continue;
    usedMb += Math.floor(used / (1024 * 1024));
    totalMb += Math.floor(total / (1024 * 1024));
    read.push(card);
  }

  if (read.length === 0) return null;
  return { usedMb, totalMb, cards: read };
}

async function readNumber(path: string): Promise<number | null> {
  try {
    const value = Number((await readFile(path, "utf8")).trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The two memory figures the status page and /loader/state report. Separate from
 * MemReader, which is the swap gate's narrow contract: the gate only ever needs
 * MemAvailable, and widening it would put display concerns in the code that
 * decides whether a load is safe.
 */
export interface MemoryProbes {
  system(): Promise<MemSnapshot>;
  gpu(): Promise<GpuMemory | null>;
}

export class ProcMemReader implements MemReader, MemoryProbes {
  // Node's type-stripping mode rejects parameter properties, so fields are
  // declared explicitly rather than folded into the constructor signature.
  private readonly path: string;
  private readonly drmRoot: string;

  constructor(path: string = MEMINFO, drmRoot: string = DRM_ROOT) {
    this.path = path;
    this.drmRoot = drmRoot;
  }

  async availableMb(): Promise<number> {
    return parseMemAvailableMb(await readFile(this.path, "utf8"));
  }

  async system(): Promise<MemSnapshot> {
    return parseMemTotalsMb(await readFile(this.path, "utf8"));
  }

  async gpu(): Promise<GpuMemory | null> {
    return readGpuMemoryMb(this.drmRoot);
  }
}

export interface WaitResult {
  ok: boolean;
  availableMb: number;
  waitedMs: number;
}

const realSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until free memory clears `requiredMb`. Returns failure rather than
 * throwing: a caller that cannot get memory should report that plainly instead
 * of starting a load that the kernel will kill.
 */
export async function waitForMemory(
  mem: MemReader,
  requiredMb: number,
  opts: {
    timeoutMs: number;
    pollMs: number;
    onPoll?: (availableMb: number, waitedMs: number) => void;
    /** Injectable so the scheduler's clock controls the wait. */
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<WaitResult> {
  const sleep = opts.sleep ?? realSleep;
  const started = Date.now();
  for (;;) {
    const available = await mem.availableMb();
    if (available >= requiredMb) {
      return { ok: true, availableMb: available, waitedMs: Date.now() - started };
    }
    const waited = Date.now() - started;
    if (waited >= opts.timeoutMs) {
      return { ok: false, availableMb: available, waitedMs: waited };
    }
    opts.onPoll?.(available, waited);
    await sleep(Math.min(opts.pollMs, opts.timeoutMs - waited));
  }
}
