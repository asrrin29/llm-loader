// systemd.ts - drive engine lifecycle through systemctl.
//
// The loader never spawns engines directly: systemd owns the cgroups, the ROCm
// environment and the per-unit journal. This module is the only place that talks
// to systemctl, so tests can substitute a fake runner and the scheduler can be
// exercised with no systemd present (as in this container).
import { spawn } from "node:child_process";
import type { EngineConfig } from "./config.ts";
import { debug } from "./log.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Injectable so tests can fake systemctl. */
export type ExecFn = (file: string, args: string[], timeoutMs?: number) => Promise<ExecResult>;

export class SystemdError extends Error {
  readonly unit: string;
  readonly action: string;
  readonly stderr: string;
  /** The exact command that failed, when the caller has it. */
  readonly command: string;
  constructor(unit: string, action: string, message: string, stderr = "", command = "") {
    // The command line is in the message on purpose. "sudo: interactive
    // authentication is required" is a *sudo* failure, and sudo only asks for a
    // password when the argv matched no NOPASSWD rule - which is unobservable
    // unless the message says what was run. That is how a dropped verb hid for
    // as long as it did.
    super(`systemd: ${action} ${unit} failed: ${message}${command ? ` [ran: ${command}]` : ""}`);
    this.name = "SystemdError";
    this.unit = unit;
    this.action = action;
    this.stderr = stderr;
    this.command = command;
  }
}

/**
 * Default runner. `sudo -n` is prepended for system-scope units when the loader
 * is not root; the shipped sudoers grant allows exactly the verbs used here.
 */
export const defaultExec: ExecFn = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`timed out after ${timeoutMs}ms: ${file} ${args.join(" ")}`));
      }, timeoutMs);
    }

    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });

/** Unit properties the loader cares about. */
export interface UnitStatus {
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  /** Main PID when running, else 0. */
  mainPid: number;
}

export class Systemctl {
  /**
   * A user-scope manager needs no elevation. A system manager does when the
   * loader is not root, and the shipped sudoers grant permits exactly the verbs
   * used here - `sudo -n` fails loudly rather than hanging on a password prompt.
   */
  private readonly useSudo: boolean;

  private readonly scope: "system" | "user";
  private readonly exec: ExecFn;

  constructor(scope: "system" | "user", exec: ExecFn = defaultExec, useSudo?: boolean) {
    this.scope = scope;
    this.exec = exec;
    this.useSudo =
      useSudo ?? (scope === "system" && typeof process.getuid === "function" && process.getuid() !== 0);
  }

  /**
   * Only mutating verbs need elevation. Any user may read unit state from the
   * system manager, so keeping `show` unprivileged means the sudoers grant can
   * cover start/stop and nothing else - no wildcard, and a compromised loader
   * cannot use it to inspect arbitrary units through root.
   */
  private static readonly PRIVILEGED = new Set(["start", "stop", "restart"]);

  /**
   * Build the argv for one systemctl call.
   *
   * Flags come before the verb, then the verb, then the unit. That order is not
   * cosmetic: `systemctl --no-pager show unit.service` is valid and
   * `systemctl --no-pager unit.service` is not - systemctl treats the first
   * non-option argument as the verb and answers "Unknown command verb". An
   * earlier version took `action` as a parameter and never put it in the array,
   * so every call was malformed; through sudo it surfaced as a password prompt
   * because no NOPASSWD rule matches an argv with no verb in it.
   *
   * test/systemd.test.ts asserts these argv strings appear verbatim in
   * deploy/sudoers.d/llm-loader, because the two files must agree exactly and
   * nothing else checks that they do.
   */
  private args(action: string, unit: string, ...extra: string[]): { file: string; argv: string[] } {
    const argv = [
      "--no-pager",
      ...(this.scope === "user" ? ["--user"] : []),
      action,
      unit,
      ...extra,
    ];
    const privileged = this.useSudo && Systemctl.PRIVILEGED.has(action);
    return privileged ? { file: "sudo", argv: ["-n", "systemctl", ...argv] } : { file: "systemctl", argv };
  }

  private async run(
    action: string,
    unit: string,
    extra: string[] = [],
    timeoutMs?: number,
  ): Promise<ExecResult & { command: string }> {
    const { file, argv } = this.args(action, unit, ...extra);
    const command = `${file} ${argv.join(" ")}`;
    // Log what will actually be exec'd, not what was intended. The intent was
    // already logged here and still told us nothing about the failure.
    debug("systemctl", { file, argv: argv.join(" "), scope: this.scope });
    const res = await this.exec(file, argv, timeoutMs);
    return { ...res, command };
  }

  /**
   * Read unit state. `systemctl show` succeeds even for unknown units, so
   * loadState is checked by the caller rather than assumed here.
   */
  async status(unit: string): Promise<UnitStatus> {
    const props = ["LoadState", "ActiveState", "SubState", "UnitFileState", "MainPID"];
    const res = await this.run("show", unit, props.map((p) => `--property=${p}`), 10_000);
    if (res.code !== 0) {
      throw new SystemdError(unit, "show", res.stderr.trim() || `exit ${res.code}`, res.stderr, res.command);
    }
    const parsed = new Map<string, string>();
    for (const line of res.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) parsed.set(line.slice(0, eq), line.slice(eq + 1));
    }
    return {
      loadState: parsed.get("LoadState") ?? "not-found",
      activeState: parsed.get("ActiveState") ?? "inactive",
      subState: parsed.get("SubState") ?? "unknown",
      unitFileState: parsed.get("UnitFileState") ?? "",
      mainPid: Number(parsed.get("MainPID") ?? "0") || 0,
    };
  }

  async start(unit: string, timeoutMs = 10_000): Promise<void> {
    const res = await this.run("start", unit, [], timeoutMs);
    // `start` blocks until the unit is active (Type=simple: until fork), so a
    // non-zero exit means the unit could not be launched at all.
    if (res.code !== 0) {
      throw new SystemdError(unit, "start", res.stderr.trim() || `exit ${res.code}`, res.stderr, res.command);
    }
  }

  /**
   * Stop a unit. The caller is expected to have drained in-flight requests first;
   * the timeout is generous because teardown of a resident MoE is slow and we
   * would rather wait than SIGKILL a half-released engine.
   */
  async stop(unit: string, timeoutMs = 180_000): Promise<void> {
    const res = await this.run("stop", unit, [], timeoutMs);
    if (res.code !== 0) {
      throw new SystemdError(unit, "stop", res.stderr.trim() || `exit ${res.code}`, res.stderr, res.command);
    }
  }

  async restart(unit: string, timeoutMs = 180_000): Promise<void> {
    const res = await this.run("restart", unit, [], timeoutMs);
    if (res.code !== 0) {
      throw new SystemdError(unit, "restart", res.stderr.trim() || `exit ${res.code}`, res.stderr, res.command);
    }
  }

  /**
   * True only when the unit is fully inactive - not merely "not active", because
   * `deactivating` and `activating` both report activeState != "active" while
   * still holding memory.
   */
  async isFullyStopped(unit: string): Promise<boolean> {
    const s = await this.status(unit);
    return s.activeState === "inactive" || s.activeState === "failed";
  }
}

/** Convenience: the systemctl handle for one engine, honouring its unit_scope. */
export function systemctlFor(engine: EngineConfig, exec?: ExecFn): Systemctl {
  return new Systemctl(engine.unitScope, exec);
}
