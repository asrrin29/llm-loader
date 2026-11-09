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

/**
 * Unit state including why it stopped. `UnitStatus` answers "is it up". This
 * answers "why is it not up", which is what a stop the loader did not make needs
 * in order to be reported usefully.
 *
 * `execMainStartTimestamp` is compared for change, never for ordering. systemd
 * formats it as a wall-clock string, so deciding whether a start followed some
 * other event would need a timezone and a clock that both sides agree on. Whether
 * the value changed is the only question worth asking: a change means the unit was
 * started again.
 */
export interface UnitState {
  /** "loaded", "not-found", "masked", or "error". */
  loadState: string;
  /** "active", "inactive", "failed", "activating", or "deactivating". */
  activeState: string;
  /** For example "running", "dead", or "start-pre". */
  subState: string;
  /** Why a unit that is not active stopped: "success", "exit-code", "signal", "resources". */
  result: string;
  /** Exit status of the main process when `result` is "exit-code", else null. */
  execMainStatus: number | null;
  /** systemd's start timestamp, or null when the unit has never started. */
  execMainStartTimestamp: string | null;
}

/** Parse `systemctl show` output. A property that is absent stays absent. */
function parseProperties(stdout: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) parsed.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return parsed;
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
   * Flags come before the verb, then the verb, then the unit. That order is
   * required: `systemctl --no-pager show unit.service` is valid and
   * `systemctl --no-pager unit.service` is not, because systemctl treats the first
   * non-option argument as the verb and answers "Unknown command verb". Through
   * sudo, a call with no verb matches no NOPASSWD rule and fails as an interactive
   * authentication request instead of reporting the mistake.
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
  /** Run `systemctl show` for named properties and parse the result. */
  private async show(unit: string, props: string[]): Promise<Map<string, string>> {
    const res = await this.run("show", unit, props.map((p) => `--property=${p}`), 10_000);
    if (res.code !== 0) {
      throw new SystemdError(unit, "show", res.stderr.trim() || `exit ${res.code}`, res.stderr, res.command);
    }
    return parseProperties(res.stdout);
  }

  async status(unit: string): Promise<UnitStatus> {
    const parsed = await this.show(unit, ["LoadState", "ActiveState", "SubState", "UnitFileState", "MainPID"]);
    return {
      loadState: parsed.get("LoadState") ?? "not-found",
      activeState: parsed.get("ActiveState") ?? "inactive",
      subState: parsed.get("SubState") ?? "unknown",
      unitFileState: parsed.get("UnitFileState") ?? "",
      mainPid: Number(parsed.get("MainPID") ?? "0") || 0,
    };
  }

  /**
   * Read unit state, including why a unit that is not active stopped.
   *
   * `Result=success` with `SubState=dead` is a clean stop. `Result=exit-code`
   * with `ExecMainStatus=137` is a kill, most often out of memory. That
   * distinction is the difference between "someone stopped it" and "the kernel
   * stopped it", and the scheduler reports the two differently.
   *
   * A unit that is not loaded reports `loadState: "not-found"`. That is a
   * configuration problem rather than a stopped engine, and callers must not treat
   * it as one.
   */
  async unitState(unit: string): Promise<UnitState> {
    const parsed = await this.show(unit, [
      "LoadState",
      "ActiveState",
      "SubState",
      "Result",
      "ExecMainStatus",
      "ExecMainStartTimestamp",
    ]);
    const status = parsed.get("ExecMainStatus");
    return {
      loadState: parsed.get("LoadState") ?? "not-found",
      activeState: parsed.get("ActiveState") ?? "",
      subState: parsed.get("SubState") ?? "unknown",
      result: parsed.get("Result") ?? "unknown",
      execMainStatus: status !== undefined && /^\d+$/.test(status) ? Number(status) : null,
      execMainStartTimestamp: parsed.get("ExecMainStartTimestamp") ?? null,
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
