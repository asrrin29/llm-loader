// Tests for the systemctl and memory boundaries. Both are exercised with fakes:
// systemd is offline in this container, and the engines are not installed here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";

import { Systemctl, SystemdError, type ExecFn, type ExecResult } from "../src/systemd.ts";
import { parseMemAvailableMb, waitForMemory, type MemReader } from "../src/mem.ts";

/** Records calls and replays canned results. */
function fakeExec(...results: Partial<ExecResult>[]): { exec: ExecFn; calls: Array<{ file: string; args: string[] }> } {
  const calls: Array<{ file: string; args: string[] }> = [];
  let i = 0;
  const exec: ExecFn = async (file, args) => {
    calls.push({ file, args });
    const r = results[Math.min(i, results.length - 1)];
    i++;
    return { code: 0, stdout: "", stderr: "", ...r };
  };
  return { exec, calls };
}

const SHOW_OK = [
  "LoadState=loaded",
  "ActiveState=active",
  "SubState=running",
  "UnitFileState=enabled",
  "MainPID=3953856",
].join("\n");

test("status parses systemctl show output into a typed record", async () => {
  const { exec, calls } = fakeExec({ stdout: SHOW_OK });
  const sc = new Systemctl("system", exec, false);
  const s = await sc.status("strata.service");
  assert.deepEqual(s, {
    loadState: "loaded",
    activeState: "active",
    subState: "running",
    unitFileState: "enabled",
    mainPid: 3953856,
  });
  // Must request the specific properties, not a bare `show`.
  assert.match(calls[0].args.join(" "), /--property=LoadState/);
  assert.match(calls[0].args.join(" "), /--property=MainPID/);
  // `show` itself, in the right position. Dropping the verb made systemctl
  // answer "Unknown command verb 'strata.service'"; reads are unprivileged so
  // that failure never reached sudo and stayed invisible far longer.
  assert.ok(
    calls[0].args.includes("show") && calls[0].args.indexOf("show") < calls[0].args.indexOf("strata.service"),
    `show must be the verb, before the unit: ${calls[0].args.join(" ")}`,
  );
});

test("an unknown unit reports loadState not-found rather than throwing", async () => {
  const { exec } = fakeExec({ stdout: "MainPID=0\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n" });
  const s = await new Systemctl("system", exec, false).status("nope.service");
  assert.equal(s.loadState, "not-found");
  assert.equal(s.mainPid, 0);
});

test("start failure surfaces stderr, which is where systemd explains itself", async () => {
  const { exec } = fakeExec({ code: 1, stderr: "Failed to start maya-ds4.service: Result: resources" });
  const sc = new Systemctl("system", exec, false);
  await assert.rejects(() => sc.start("maya-ds4.service"), (err: Error) => {
    assert.ok(err instanceof SystemdError);
    assert.equal(err.action, "start");
    assert.match(err.message, /Result: resources/);
    return true;
  });
});

test("isFullyStopped treats deactivating/activating as NOT stopped", async () => {
  // Both report ActiveState != "active" while still holding GPU memory, so a
  // naive check would start the next engine too early and fail the load.
  for (const active of ["deactivating", "activating", "active"]) {
    const { exec } = fakeExec({ stdout: `LoadState=loaded\nActiveState=${active}\nSubState=x\n` });
    const done = await new Systemctl("system", exec, false).isFullyStopped("e.service");
    assert.equal(done, false, `${active} must not count as stopped`);
  }
  for (const active of ["inactive", "failed"]) {
    const { exec } = fakeExec({ stdout: `LoadState=loaded\nActiveState=${active}\nSubState=x\n` });
    const done = await new Systemctl("system", exec, false).isFullyStopped("e.service");
    assert.equal(done, true, `${active} must count as stopped`);
  }
});

test("only start/stop/restart are elevated; reads are not", async () => {
  // This is the contract the sudoers snippet is written against: if a read were
  // elevated, the grant would need a wildcard and the loader would be able to
  // inspect arbitrary units as root.
  const mutations = ["start", "stop", "restart"] as const;
  for (const verb of mutations) {
    const { exec, calls } = fakeExec();
    const sc = new Systemctl("system", exec, true);
    await (sc[verb] as (u: string) => Promise<void>)("x.service");
    assert.equal(calls[0].file, "sudo", `${verb} must be elevated as non-root`);
    assert.deepEqual(calls[0].args.slice(0, 2), ["-n", "systemctl"]);
    // --no-pager is part of argv, so it must appear in the sudoers pattern.
    assert.ok(calls[0].args.includes("--no-pager"), "--no-pager is part of the sudoers match");
    // The verb must be in argv, after the flags. A call of
    // `systemctl --no-pager x.service` matches no sudoers pattern, so the verb
    // belongs in the arguments and not only in the method name.
    assert.deepEqual(
      calls[0].args,
      ["-n", "systemctl", "--no-pager", verb, "x.service"],
      `${verb} must appear in argv after the flags`,
    );
  }

  const reads = ["status", "isFullyStopped"] as const;
  for (const verb of reads) {
    const { exec, calls } = fakeExec({ stdout: "ActiveState=inactive\nMainPID=0" });
    const sc = new Systemctl("system", exec, true);
    await (sc[verb] as (u: string) => Promise<unknown>)("x.service");
    assert.equal(calls[0].file, "systemctl", `${verb} must NOT be elevated`);
  }
});

test("root and user scope never add sudo", async () => {
  for (const scope of ["system", "user"] as const) {
    const { exec, calls } = fakeExec({ stdout: "MainPID=0" });
    await new Systemctl(scope, exec, false).start("x.service");
    assert.equal(calls[0].file, "systemctl");
    if (scope === "user") assert.ok(calls[0].args.includes("--user"), "user scope must pass --user");
    else assert.ok(!calls[0].args.includes("--user"), "system scope must not pass --user");
  }
});

test("stop gets a generous timeout so a slow teardown is not SIGKILLed", async () => {
  const { exec, calls } = fakeExec();
  let seenTimeout: number | undefined;
  const spy: ExecFn = async (file, args, timeoutMs) => {
    seenTimeout = timeoutMs;
    return exec(file, args, timeoutMs);
  };
  await new Systemctl("system", spy, false).stop("maya-ds4.service");
  assert.ok(seenTimeout && seenTimeout >= 120_000, "stop must allow minutes for teardown");
});

test("start gets a short timeout - it only waits for fork, not model load", async () => {
  let seenTimeout: number | undefined;
  const spy: ExecFn = async (_f, _a, timeoutMs) => {
    seenTimeout = timeoutMs;
    return { code: 0, stdout: "", stderr: "" };
  };
  await new Systemctl("system", spy, false).start("strata.service");
  assert.ok(seenTimeout && seenTimeout <= 30_000, "start must not block on model loading");
});

// ---- memory gate -----------------------------------------------------------

const MEMINFO = `MemTotal:       64508564 kB
MemFree:          100000 kB
MemAvailable:    7687016 kB
Buffers:          100000 kB`;

test("parseMemAvailableMb reads kB and converts to MB", () => {
  assert.equal(parseMemAvailableMb(MEMINFO), 7506);
});

test("parseMemAvailableMb fails loudly when the field is missing", () => {
  assert.throws(() => parseMemAvailableMb("MemTotal: 1 kB"), /MemAvailable not found/);
});

class FakeMem implements MemReader {
  private readonly values: number[];
  constructor(values: number[]) {
    this.values = values;
  }
  private i = 0;
  async availableMb(): Promise<number> {
    const v = this.values[Math.min(this.i, this.values.length - 1)];
    this.i++;
    return v;
  }
}

test("waitForMemory returns immediately when memory is already sufficient", async () => {
  const r = await waitForMemory(new FakeMem([50000]), 45000, { timeoutMs: 1000, pollMs: 10 });
  assert.deepEqual({ ok: r.ok, availableMb: r.availableMb }, { ok: true, availableMb: 50000 });
  assert.ok(r.waitedMs < 100);
});

test("waitForMemory polls until the engine releases memory", async () => {
  // Mirrors the real failure mode: unit stopped, memory still coming back.
  const r = await waitForMemory(new FakeMem([7500, 9000, 30000, 46000]), 45000, {
    timeoutMs: 5000,
    pollMs: 5,
  });
  assert.equal(r.ok, true);
  assert.equal(r.availableMb, 46000);
});

test("waitForMemory times out with ok:false instead of throwing", async () => {
  const polls: number[] = [];
  const r = await waitForMemory(new FakeMem([7500]), 45000, {
    timeoutMs: 40,
    pollMs: 5,
    onPoll: (avail) => polls.push(avail),
  });
  assert.equal(r.ok, false);
  assert.equal(r.availableMb, 7500);
  assert.ok(r.waitedMs >= 40, "must have actually waited out the timeout");
  assert.ok(polls.length >= 2, "caller gets progress updates for the log");
});

test("waitForMemory never sleeps past the deadline", async () => {
  const started = Date.now();
  await waitForMemory(new FakeMem([0]), 1000, { timeoutMs: 30, pollMs: 1000 });
  assert.ok(Date.now() - started < 200, "a huge pollMs must not overshoot the timeout");
});

test("every engine unit in the shipped config is covered by the shipped sudoers file", async () => {
  // The bug this exists for: src/systemd.ts and deploy/sudoers.d/llm-loader must
  // agree on the exact argument string, and nothing else checked that they did.
  // A dropped verb, a reordered flag, or a fourth engine added to the config
  // without a matching grant all fail the same way on the host only - as
  // "sudo: interactive authentication is required" - with the test suite green.
  const config = await loadConfig(new URL("../loader.example.jsonc", import.meta.url).pathname);
  const sudoers = readFileSync(new URL("../deploy/sudoers.d/llm-loader", import.meta.url).pathname, "utf8");

  // Join the continuation lines the way sudo itself would.
  const granted = new Set(
    sudoers
      .replace(/\\\r?\n\s*/g, " ")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#") && l.includes("NOPASSWD"))
      .flatMap((l) => l.slice(l.indexOf("NOPASSWD:") + 9).split(","))
      .map((c) => c.trim())
      .filter(Boolean),
  );
  assert.ok(granted.size > 0, "the sudoers file must grant something");

  for (const engine of config.engines) {
    if (engine.unitScope !== "system") continue; // user scope needs no elevation
    for (const verb of ["start", "stop"]) {
      const { exec, calls } = fakeExec();
      const sc = new Systemctl("system", exec, true);
      await (sc[verb as "start" | "stop"])(engine.unit);

      // sudo matches on the command it is about to run, not on the whole
      // invocation: the loader execs `sudo -n systemctl ...`, and sudo resolves
      // that unqualified `systemctl` through secure_path to the absolute path
      // sudoers names. So the string that has to appear in the grant is argv
      // with `sudo` and `-n` removed.
      const argv = calls[0].args;
      assert.equal(calls[0].file, "sudo", "system-scope mutations must be elevated");
      assert.deepEqual(argv.slice(0, 2), ["-n", "systemctl"], "sudo -n, then systemctl");
      // Replace the bare `systemctl` with the absolute path sudo resolves it to,
      // and keep the rest of the argv exactly as built.
      const command = ["/usr/bin/systemctl", ...argv.slice(2)].join(" ");
      assert.ok(
        granted.has(command),
        `${command} is not granted by deploy/sudoers.d/llm-loader.\nGranted: ${[...granted].join("\n           ")}`,
      );
    }
  }
});

// ---- unit state, including why a unit stopped --------------------------------

const SHOW_STOPPED_CLEAN = [
  "LoadState=loaded",
  "ActiveState=inactive",
  "SubState=dead",
  "Result=success",
  "ExecMainStatus=0",
  "ExecMainStartTimestamp=Thu 2026-10-29 21:14:02 UTC",
].join("\n");

const SHOW_KILLED = [
  "LoadState=loaded",
  "ActiveState=failed",
  "SubState=failed",
  "Result=exit-code",
  "ExecMainStatus=137",
  "ExecMainStartTimestamp=Thu 2026-10-29 21:14:02 UTC",
].join("\n");

test("unitState reports why a unit stopped", async () => {
  const { exec, calls } = fakeExec({ stdout: SHOW_STOPPED_CLEAN });
  const st = await new Systemctl("system", exec, true).unitState("strata.service");
  assert.deepEqual(st, {
    loadState: "loaded",
    activeState: "inactive",
    subState: "dead",
    result: "success",
    execMainStatus: 0,
    execMainStartTimestamp: "Thu 2026-10-29 21:14:02 UTC",
  });
  assert.match(calls[0].args.join(" "), /--property=ExecMainStartTimestamp/);
});

test("unitState keeps the exit status of a killed process", async () => {
  const { exec } = fakeExec({ stdout: SHOW_KILLED });
  const st = await new Systemctl("system", exec, false).unitState("maya-ds4.service");
  assert.equal(st.activeState, "failed");
  assert.equal(st.result, "exit-code");
  assert.equal(st.execMainStatus, 137, "137 is the number that says out of memory");
});

test("a unit with no ActiveState is reported as not found, not as stopped", async () => {
  // systemctl answers `MainPID=0` and nothing else for a unit that does not
  // exist. Reading that as "stopped" would send the reader to the engine instead
  // of to the config, which is where the mistake is.
  const { exec } = fakeExec({ stdout: "MainPID=0\n" });
  const st = await new Systemctl("system", exec, false).unitState("typo.service");
  assert.equal(st.loadState, "not-found");
  assert.equal(st.activeState, "", "no state was reported, so none is invented");
  assert.equal(st.execMainStartTimestamp, null);
});

test("a non-numeric ExecMainStatus is absent rather than zero", async () => {
  const { exec } = fakeExec({ stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nResult=success\n" });
  const st = await new Systemctl("system", exec, false).unitState("x.service");
  assert.equal(st.execMainStatus, null);
});

test("unitState reads are not elevated", async () => {
  // Any user may query unit state from the system manager. Keeping this read
  // unelevated is what lets the sudoers grant stay limited to start and stop.
  const { exec, calls } = fakeExec({ stdout: SHOW_STOPPED_CLEAN });
  await new Systemctl("system", exec, true).unitState("strata.service");
  assert.equal(calls[0].file, "systemctl", "a read must not go through sudo");
  assert.ok(!calls[0].args.includes("-n"));
});
