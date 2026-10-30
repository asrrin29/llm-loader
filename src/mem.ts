// mem.ts - the memory gate for engine swaps.
//
// An engine can pin most of the free RAM on a single-GPU box, so a swap is safe
// only after the previous engine's memory is actually back. MemAvailable is the
// signal to poll: a unit reporting "inactive" can still precede page-cache
// reclaim, and a fixed delay is either too short (the load fails) or too long
// (the client waits for nothing).
import { readFile } from "node:fs/promises";

const MEMINFO = "/proc/meminfo";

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

export class ProcMemReader implements MemReader {
  // Node's type-stripping mode rejects parameter properties, so fields are
  // declared explicitly rather than folded into the constructor signature.
  private readonly path: string;

  constructor(path: string = MEMINFO) {
    this.path = path;
  }

  async availableMb(): Promise<number> {
    return parseMemAvailableMb(await readFile(this.path, "utf8"));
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
