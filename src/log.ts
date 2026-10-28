// log.ts - minimal structured logging to stderr, journald-friendly.
//
// One key=value pair per line so `journalctl -u llm-loader -o json` stays usable
// and grep works. No timestamps are emitted: journald adds them, and a second
// clock in the line is a source of confusion when the two disagree.
export type Level = "debug" | "info" | "warn" | "error";

let minLevel: Level = "info";
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export function setLogLevel(level: Level): void {
  minLevel = level;
}

function fmtValue(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = v instanceof Error ? (v.stack ?? v.message) : String(v);
  // Quote anything that would break key=value parsing.
  return /[\s"=]/.test(s) ? JSON.stringify(s) : s;
}

export function log(level: Level, message: string, fields: Record<string, unknown> = {}): void {
  if (ORDER[level] < ORDER[minLevel]) return;
  const parts = [`level=${level}`, `msg=${fmtValue(message)}`];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    parts.push(`${k}=${fmtValue(v)}`);
  }
  process.stderr.write(parts.join(" ") + "\n");
}

export const debug = (m: string, f?: Record<string, unknown>) => log("debug", m, f);
export const info = (m: string, f?: Record<string, unknown>) => log("info", m, f);
export const warn = (m: string, f?: Record<string, unknown>) => log("warn", m, f);
export const error = (m: string, f?: Record<string, unknown>) => log("error", m, f);
