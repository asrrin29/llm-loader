// Scheduler tests. systemd and both engines are faked, so the swap policy is
// tested with no hardware. A wrong decision here loads a model that does not fit.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Scheduler, EngineUnavailableError, UnknownModelError, type SchedulerDeps } from "../src/scheduler.ts";
import type { EngineAdapter, LoadOutcome, ProbeResult, UnloadOutcome } from "../src/adapters.ts";
import type { EngineConfig, LoaderConfig } from "../src/config.ts";
import type { Systemctl } from "../src/systemd.ts";
import type { MemReader } from "../src/mem.ts";

const STRATA: EngineConfig = {
  name: "strata",
  adapter: "strata",
  unit: "strata.service",
  unitScope: "system",
  baseUrl: "http://127.0.0.1:8124",
  apiKeyEnv: null,
  health: { stateUrl: "/health", modelsUrl: "/v1/models", readyWhen: "loaded" },
  loadPath: "/load",
  unloadPath: "/unload",
  logPath: null,
};

const MAYA: EngineConfig = {
  name: "maya-ds4",
  adapter: "maya",
  unit: "maya-ds4.service",
  unitScope: "system",
  baseUrl: "http://127.0.0.1:8125",
  apiKeyEnv: null,
  health: { stateUrl: "/health", modelsUrl: "/v1/models", readyWhen: "reachable" },
  loadPath: null,
  unloadPath: null,
  logPath: null,
};

function baseConfig(overrides: Partial<LoaderConfig["policy"]> = {}): LoaderConfig {
  return {
    listen: { host: "127.0.0.1", port: 8123, apiKey: null },
    policy: {
      homeEngine: "strata",
      guestIdleEvictS: 600,
      maxWaitS: 0,
      keepaliveCommentS: 0,
      readyPollS: 1,
      readyTimeoutS: { strata: 60, "maya-ds4": 60 },
      requiredMemMb: { strata: 40_000, "maya-ds4": 45_000 },
      reclaimTimeoutS: 5,
      startRetries: 0,
      ...overrides,
    },
    engines: [STRATA, MAYA],
    models: [
      { id: "qwen", engine: "strata", upstreamModel: "qwen", ownedBy: "strata", contextLength: null },
      { id: "deepseek", engine: "maya-ds4", upstreamModel: "deepseek", ownedBy: "maya", contextLength: null },
    ],
    aliases: { qwen3: "qwen" },
  };
}

/** A controllable engine: tests decide when it becomes ready. */
class FakeAdapter implements EngineAdapter {
  readonly name: string;
  readonly config: EngineConfig;
  ready = false;
  loadCalls = 0;
  unloadCalls = 0;
  unloadOutcome: UnloadOutcome = { kind: "unloaded" };
  loadOutcome: LoadOutcome = { kind: "loaded" };

  constructor(config: EngineConfig) {
    this.config = config;
    this.name = config.name;
  }

  async probe(): Promise<ProbeResult> {
    return {
      reachable: true,
      loaded: this.ready,
      statusCode: this.ready ? 200 : 503,
      modelName: this.ready ? this.config.name : null,
      authRequired: false,
    };
  }
  async requestLoad(): Promise<LoadOutcome> {
    this.loadCalls++;
    return this.config.loadPath ? this.loadOutcome : { kind: "unsupported" };
  }
  async requestUnload(): Promise<UnloadOutcome> {
    this.unloadCalls++;
    if (!this.config.unloadPath) return { kind: "unsupported" };
    // An engine that answers "unloaded" no longer reports a model. A fake that kept
    // reporting one would hide any bug where the loader believed a model was still
    // loaded after asking for it to be released.
    if (this.unloadOutcome.kind === "unloaded") this.ready = false;
    return this.unloadOutcome;
  }
  async tailLog(): Promise<string> {
    return "fake engine log line";
  }
}

class FakeSystemctl implements Partial<Systemctl> {
  readonly unit: string;
  /** The engine this unit hosts; starting it makes the model servable. */
  adapter: FakeAdapter | null = null;
  /** So stopping the unit can drop memory the way a real process would. */
  mem: FakeMem | null = null;
  started = 0;
  stopped = 0;
  restarts = 0;
  active = false;
  startError: string | null = null;
  /** Fail this many start() calls before succeeding - models a transient failure. */
  startFailures = 0;
  /** False models a unit that starts but whose model never loads. */
  makeReadyOnStart = true;
  /** What unitState() reports instead of what this fake is doing. */
  reportedState: string | null = null;
  reportedLoadState = "loaded";
  result = "success";
  execMainStatus: number | null = null;
  startToken = "ts-0";
  stateReads = 0;
  stateFails = 0;

  constructor(unit: string) {
    this.unit = unit;
  }

  /** The unit changed without the scheduler taking part. */
  stopExternally(reason: "clean" | "killed" = "clean"): void {
    this.active = false;
    if (this.adapter) this.adapter.ready = false;
    this.result = reason === "clean" ? "success" : "exit-code";
    this.execMainStatus = reason === "clean" ? null : 137;
  }

  async start(): Promise<void> {
    if (this.startError) throw new Error(this.startError);
    if (this.startFailures > 0) {
      this.startFailures--;
      throw new Error("transient start failure");
    }
    this.started++;
    this.active = true;
    this.startToken = `ts-${this.started}`;
    if (this.adapter && this.makeReadyOnStart) this.adapter.ready = true;
  }
  async stop(): Promise<void> {
    this.stopped++;
    this.active = false;
    // A stopped unit has no model in RAM. Getting this wrong would let the
    // scheduler believe a dead engine is still serving.
    if (this.adapter) this.adapter.ready = false;
    if (this.mem) this.mem.current = this.mem.dropToOnStop ?? this.mem.current;
  }
  async restart(): Promise<void> {
    this.restarts++;
  }
  async status() {
    return {
      loadState: "loaded",
      activeState: this.active ? "active" : "inactive",
      subState: this.active ? "running" : "dead",
      unitFileState: "disabled",
      mainPid: this.active ? 1234 : 0,
    };
  }
  async isFullyStopped(): Promise<boolean> {
    return !this.active;
  }
  async unitState() {
    this.stateReads++;
    if (this.stateFails > 0) {
      this.stateFails--;
      throw new Error("systemctl show failed: Transport endpoint is not connected");
    }
    return {
      loadState: this.reportedLoadState,
      activeState: this.reportedState ?? (this.active ? "active" : "inactive"),
      subState:
        this.reportedState === "activating" ? "start-pre" : this.active ? "running" : "dead",
      result: this.result,
      execMainStatus: this.execMainStatus,
      execMainStartTimestamp: this.startToken,
    };
  }
}

class FakeMem implements MemReader {
  current: number;
  /** Scripted recovery: each sleep() advances the clock AND the reclaim. */
  script: number[] = [];
  /** Memory drops to this when an engine stops, then recovers per the script. */
  dropToOnStop: number | null = null;

  constructor(start: number) {
    this.current = start;
  }
  async availableMb(): Promise<number> {
    return this.current;
  }
}

interface Harness {
  scheduler: Scheduler;
  adapters: Map<string, FakeAdapter>;
  units: Map<string, FakeSystemctl>;
  mem: FakeMem;
  now: () => number;
  setNow: (ms: number) => void;
  /** Memory available after the next stop, then recovering one step per poll. */
  reclaimAfterStop: (dropTo: number, steps: number[]) => void;
}

function harness(opts: { memStart?: number; policy?: Partial<LoaderConfig["policy"]> } = {}): Harness {
  const adapters = new Map<string, FakeAdapter>();
  const units = new Map<string, FakeSystemctl>();
  const mem = new FakeMem(opts.memStart ?? 60_000);
  let clock = 1_000_000;

  const deps: SchedulerDeps = {
    config: baseConfig(opts.policy),
    makeAdapter: (cfg) => {
      const a = new FakeAdapter(cfg);
      adapters.set(cfg.name, a);
      return a;
    },
    makeSystemctl: (cfg) => {
      const u = new FakeSystemctl(cfg.unit);
      u.adapter = adapters.get(cfg.name)!;
      u.mem = mem;
      units.set(cfg.name, u);
      return u as unknown as Systemctl;
    },
    mem,
    now: () => clock,
    sleep: async () => {
      clock += 1000; // advance the fake clock past each poll
      if (mem.script.length > 0) mem.current = mem.script.shift()!;
    },
  };
  return {
    scheduler: new Scheduler(deps),
    adapters,
    units,
    mem,
    now: () => clock,
    setNow: (ms) => {
      clock = ms;
    },
    reclaimAfterStop: (dropTo, steps) => {
      mem.dropToOnStop = dropTo;
      mem.script = steps;
    },
  };
}

test("cold start: unit is started, load requested, then the model is served", async () => {
  const h = harness();
  const handle = await h.scheduler.acquire("qwen");
  assert.equal(handle.config.name, "strata");
  assert.equal(h.units.get("strata")!.started, 1);
  assert.equal(h.adapters.get("strata")!.loadCalls, 1, "strata needs an explicit load");
  assert.equal(h.scheduler.status().resident, "strata");
  h.scheduler.release("strata");
});

test("warm hit does not touch systemctl at all", async () => {
  const h = harness();
  const a = await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  const before = h.units.get("strata")!.started;
  const b = await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  assert.equal(b.config.name, a.config.name);
  assert.equal(h.units.get("strata")!.started, before, "no restart on a warm hit");
});

test("aliases resolve to the real model", async () => {
  const h = harness();
  const handle = await h.scheduler.acquire("qwen3");
  assert.equal(handle.config.name, "strata");
  h.scheduler.release("strata");
});

test("unknown model is a 400 naming what is available", async () => {
  const h = harness();
  await assert.rejects(() => h.scheduler.acquire("glm-9"), (err: Error) => {
    assert.ok(err instanceof UnknownModelError);
    assert.equal(err.status, 400);
    assert.match(err.message, /available: qwen, deepseek/);
    return true;
  });
  assert.equal(h.units.get("strata")!.started, 0, "a typo must not start an engine");
});

test("swap stops the resident engine before starting the other", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  const order: string[] = [];
  const strata = h.units.get("strata")!;
  const maya = h.units.get("maya-ds4")!;
  const origStop = strata.stop.bind(strata);
  const origStart = maya.start.bind(maya);
  strata.stop = async () => {
    order.push("stop-strata");
    return origStop();
  };
  maya.start = async () => {
    order.push("start-maya");
    return origStart();
  };

  const handle = await h.scheduler.acquire("deepseek");
  assert.equal(handle.config.name, "maya-ds4");
  assert.deepEqual(order, ["stop-strata", "start-maya"], "never two engines at once");
  h.scheduler.release("maya-ds4");
});

test("the swap waits for memory to come back before starting the next engine", async () => {
  // The exact failure this loader exists to avoid: the unit is gone, the pages
  // are not yet free, and the 340 GB load dies in the kernel.
  const h = harness({ memStart: 60_000 });
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  // Stopping strata frees RAM only gradually, crossing the 45 GB floor late.
  h.reclaimAfterStop(20_000, [30_000, 50_000]);

  const maya = h.units.get("maya-ds4")!;
  let memAtStart = 0;
  const origStart = maya.start.bind(maya);
  maya.start = async () => {
    memAtStart = h.mem.current;
    return origStart();
  };

  await h.scheduler.acquire("deepseek");
  assert.ok(memAtStart >= 45_000, `must not start a 45 GB engine on ${memAtStart} MB`);
  h.scheduler.release("maya-ds4");
});

test("swap fails with a clear 503 if memory never comes back", async () => {
  const h = harness({ memStart: 60_000, policy: { reclaimTimeoutS: 2 } });
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  h.reclaimAfterStop(18_000, []); // stuck low: something else is holding RAM

  await assert.rejects(() => h.scheduler.acquire("deepseek"), (err: Error) => {
    assert.ok(err instanceof EngineUnavailableError);
    assert.equal(err.status, 503);
    assert.match(err.message, /MemAvailable only reached 18000MB/);
    assert.ok(err.retryAfterS && err.retryAfterS > 0, "client needs a Retry-After");
    return true;
  });
  assert.equal(h.units.get("maya-ds4")!.started, 0, "do not start an engine that will be OOM-killed");
});

test("an engine is never stopped while a request is in flight", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen"); // holds a slot; deliberately not released

  // A different model now wants the hardware. Draining never happens, so the
  // loader must refuse rather than cut off a live generation.
  await assert.rejects(() => h.scheduler.acquire("deepseek"), (err: Error) => {
    assert.ok(err instanceof EngineUnavailableError);
    assert.match(err.message, /still in flight|request\(s\) still in flight/);
    return true;
  });
  assert.equal(h.units.get("strata")!.stopped, 0, "graceful drain is a hard rule");
  h.scheduler.release("strata");
});

test("strata's model-level unload is preferred over killing the unit", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  const res = await h.scheduler.evict("test");
  assert.equal(res.evicted, "strata");
  assert.equal(h.adapters.get("strata")!.unloadCalls, 1);
  assert.equal(h.units.get("strata")!.stopped, 1);
});

test("evict with nothing resident is a no-op, not an error", async () => {
  const h = harness();
  const res = await h.scheduler.evict();
  assert.equal(res.evicted, null);
  assert.equal(res.stopped.ok, true);
});

test("a unit that fails to start is reported, not retried forever", async () => {
  const h = harness();
  h.units.get("strata")!.startError = "Failed to start: Result: resources";
  await assert.rejects(() => h.scheduler.acquire("qwen"), /could not start unit/);
  assert.equal(h.scheduler.status().engines.find((e) => e.name === "strata")!.state, "failed");
});

test("start_retries is honoured and bounded", async () => {
  const h = harness({ policy: { startRetries: 2 } });
  const u = h.units.get("strata")!;
  u.startFailures = 2; // two transient failures, then the third attempt works
  const handle = await h.scheduler.acquire("qwen");
  assert.equal(u.started, 1, "one successful start");
  assert.equal(handle.state, "ready");
  h.scheduler.release("strata");
});

test("a model that sleeps underneath us is re-loaded instead of 404ing", async () => {
  // Strata's idle_unload_s can evict the model while the unit stays up.
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  const adapter = h.adapters.get("strata")!;
  adapter.ready = false; // engine put the model to sleep on its own

  await h.scheduler.acquire("qwen");
  assert.equal(adapter.loadCalls, 2, "loader must re-nudge, not forward to a sleeping model");
  h.scheduler.release("strata");
});

test("guest engines are evicted after the idle window; the home engine is not", async () => {
  const h = harness({ policy: { guestIdleEvictS: 60 } });

  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");
  h.setNow(h.now() + 120_000);
  const evicted = await h.scheduler.evictIdle();
  assert.equal(evicted.evicted, "maya-ds4", "guest is released so shared hardware frees up");

  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  h.setNow(h.now() + 600_000);
  const kept = await h.scheduler.evictIdle();
  assert.equal(kept.evicted, null, "home engine stays warm");
  assert.equal(h.scheduler.status().resident, "strata");
});

test("idle eviction never interrupts an in-flight request", async () => {
  const h = harness({ policy: { guestIdleEvictS: 1 } });
  await h.scheduler.acquire("deepseek"); // slot held
  h.setNow(h.now() + 120_000);
  assert.equal((await h.scheduler.evictIdle()).evicted, null);
  h.scheduler.release("maya-ds4");
});

test("max_wait_s bounds how long a caller may be held behind another transition", async () => {
  // max_wait_s is about the CALLER's patience: the deadline is set when the
  // request arrives, so time spent queued behind someone else's swap counts.
  const h = harness({ policy: { maxWaitS: 1 } });

  let openGate!: () => void;
  const gate = new Promise<void>((r) => (openGate = r));
  const strata = h.units.get("strata")!;
  strata.start = async () => {
    await gate; // holds the lifecycle lock until we let it finish
    strata.started++;
    strata.active = true;
    h.adapters.get("strata")!.ready = true;
  };
  // The second request targets Maya, whose unit starts instantly; only the lock
  // is contended, which is exactly what the deadline is meant to bound.

  const first = h.scheduler.acquire("qwen"); // takes the lock, blocks on the gate
  const second = h.scheduler.acquire("deepseek"); // queues behind it

  h.setNow(h.now() + 60_000); // the second request has been waiting a minute
  openGate();

  const ha = await first;
  h.scheduler.release(ha.config.name);

  await assert.rejects(() => second, (err: Error) => {
    assert.ok(err instanceof EngineUnavailableError);
    assert.match(err.message, /queue wait exceeded max_wait_s/);
    assert.ok(err.retryAfterS && err.retryAfterS > 0, "a queued client deserves a Retry-After");
    return true;
  });
});

test("concurrent requests for different engines are serialised, never parallel", async () => {
  // warm() takes and releases a slot, so this measures lifecycle transitions
  // rather than the deliberate refusal to interrupt a live request.
  const h = harness();
  let peak = 0;
  const observe = () => {
    peak = Math.max(peak, [...h.units.values()].filter((u) => u.active).length);
  };
  for (const u of h.units.values()) {
    const origStart = u.start.bind(u);
    u.start = async () => {
      await origStart();
      observe();
    };
  }
  await Promise.all([h.scheduler.warm("qwen"), h.scheduler.warm("deepseek"), h.scheduler.warm("qwen")]);
  assert.ok(peak <= 1, `two engines were resident at once (peak=${peak})`);
  assert.equal(h.scheduler.status().resident, "strata", "the last request wins");
});

test("a failed start stops the unit so it cannot hold memory for nobody", async () => {
  const h = harness({ policy: { readyTimeoutS: { strata: 1, "maya-ds4": 1 } } });
  // Starts cleanly, but the model never loads - the unit is up and useless.
  h.units.get("strata")!.makeReadyOnStart = false;
  await assert.rejects(() => h.scheduler.acquire("qwen"), /not ready after 1s/);
  assert.equal(h.units.get("strata")!.stopped, 1, "half-loaded engine must not be left holding RAM");
  assert.match(h.scheduler.status().engines.find((e) => e.name === "strata")!.lastError ?? "", /fake engine log line/);
});

test("status reports per-model state so clients can see what is cold", async () => {
  const h = harness();
  const before = h.scheduler.status();
  assert.equal(before.resident, null);
  assert.deepEqual(before.models.map((m) => m.state), ["stopped", "stopped"]);

  await h.scheduler.acquire("qwen");
  const after = h.scheduler.status();
  assert.equal(after.resident, "strata");
  assert.deepEqual(
    after.models.map((m) => m.state),
    ["ready", "stopped"],
  );
  h.scheduler.release("strata");
});

// ---- a change made outside the loader ---------------------------------------

test("reconcile notices a unit stopped by hand and clears the resident engine", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  assert.equal(h.scheduler.status().resident, "strata");

  // `systemctl stop strata.service` on the host. The scheduler took no part.
  h.units.get("strata")!.stopExternally();
  const changes = await h.scheduler.reconcile();

  assert.equal(h.scheduler.status().resident, null, "an engine that is gone is not resident");
  assert.equal(h.scheduler.status().engines.find((e) => e.name === "strata")!.state, "stopped");
  assert.match(changes[0].message, /strata is inactive\/dead \(success\); it was stopped outside the loader/);
});

test("reconcile names the exit status when the kernel killed the engine", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  // Out of memory: SIGKILL, which systemd reports as exit status 137.
  h.units.get("strata")!.stopExternally("killed");
  const changes = await h.scheduler.reconcile();

  assert.match(changes[0].message, /exit-code \(exit status 137\)/);
  assert.equal(h.scheduler.status().resident, null);
});

test("a unit in transition is not reported as a change", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  h.units.get("strata")!.reportedState = "activating";
  const changes = await h.scheduler.reconcile();

  assert.deepEqual(changes, [], "activating is neither up nor down");
  assert.equal(h.scheduler.status().resident, "strata", "the belief must survive a transition");
});

test("a failed state read changes nothing and is reported once", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  h.units.get("strata")!.stateFails = 1;
  const changes = await h.scheduler.reconcile();

  assert.equal(h.scheduler.status().resident, "strata", "a failed read must not empty the machine");
  assert.match(changes[0].message, /could not read strata\.service/);
  assert.equal(changes[0].level, "warn");
});

test("a unit that is not loaded is reported as a configuration problem", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  h.units.get("strata")!.reportedLoadState = "not-found";
  const changes = await h.scheduler.reconcile();

  assert.match(changes[0].message, /unit strata\.service is not-found, not a running service/);
  assert.match(changes[0].message, /check the unit name in the config/);
});

test("reconcile reads every unit, so an engine started by hand is seen", async () => {
  const h = harness();
  await h.scheduler.reconcile();
  // A unit the loader believes is stopped is still read. Not reading it is what
  // would let a person's `systemctl start` go unnoticed until the loader started a
  // second engine beside it and that one failed to allocate.
  assert.equal(h.units.get("strata")!.stateReads, 1);
  assert.equal(h.units.get("maya-ds4")!.stateReads, 1);
});

test("a start made outside the loader is adopted when it reports a model", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  // Someone restarted the unit and its model came up on its own.
  const unit = h.units.get("strata")!;
  unit.stopExternally();
  await h.scheduler.reconcile();
  unit.active = true;
  unit.startToken = "ts-external";
  h.adapters.get("strata")!.ready = true;

  const changes = await h.scheduler.reconcile();
  assert.match(changes[0].message, /strata reports a loaded model that the loader did not load; now using it/);
  assert.equal(h.scheduler.status().resident, "strata");
});

test("a start outside the loader makes no assumption about the model", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  const unit = h.units.get("strata")!;
  unit.stopExternally();
  await h.scheduler.reconcile();
  // The unit is up; nothing has loaded a model into it.
  unit.active = true;
  unit.startToken = "ts-external";

  const changes = await h.scheduler.reconcile();
  assert.match(changes[0].message, /strata was started outside the loader; no model is loaded in it/);
  assert.equal(h.scheduler.status().resident, null, "an up-but-empty unit is not a resident engine");
  assert.equal(h.scheduler.status().engines.find((e) => e.name === "strata")!.state, "stopped");
});

test("the loader's own stop is never reported as an external change", async () => {
  const h = harness({ policy: { guestIdleEvictS: 1 } });
  let clock = 1_000_000;
  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");
  h.setNow(2_000_000);

  const changes = await h.scheduler.evictIdle().then(() => h.scheduler.reconcile());
  assert.deepEqual(
    changes.filter((c) => c.message.includes("maya-ds4 is inactive")),
    [],
    "the loader stopped this engine; reporting it back as a change is noise",
  );
  void clock;
});

// ---- the home engine after a stop -------------------------------------------

test("a guest evicted on idle is followed by the home engine", async () => {
  const h = harness({ policy: { guestIdleEvictS: 1 } });
  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");
  h.setNow(2_000_000);

  const res = await h.scheduler.evictIdle();
  assert.equal(res.evicted, "maya-ds4");
  assert.equal(h.scheduler.status().resident, "strata", "the home engine is what should be serving");
  assert.equal(h.units.get("strata")!.started, 1);
});

test("a home engine stopped by hand stays stopped", async () => {
  const h = harness({ policy: { guestIdleEvictS: 1 } });
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  // The operator stops it on the host.
  h.units.get("strata")!.stopExternally();
  await h.scheduler.reconcile();
  assert.equal(h.scheduler.status().homeStopRequested, true);

  // A guest runs, then goes idle. The machine is empty, and the home engine must
  // not come back on its own.
  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");
  h.setNow(3_000_000);
  const res = await h.scheduler.evictIdle();
  assert.equal(res.evicted, "maya-ds4");
  assert.equal(h.scheduler.status().resident, null, "a stop the operator chose stays a stop");
  assert.equal(h.units.get("strata")!.started, 1, "the home engine was not started again");
});

test("a request for the home engine clears the suppression", async () => {
  const h = harness({ policy: { guestIdleEvictS: 1 } });
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  h.units.get("strata")!.stopExternally();
  await h.scheduler.reconcile();
  assert.equal(h.scheduler.status().homeStopRequested, true);

  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  assert.equal(h.scheduler.status().homeStopRequested, false);

  // And the next idle eviction does bring it back.
  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");
  h.setNow(3_000_000);
  await h.scheduler.evictIdle();
  assert.equal(h.scheduler.status().resident, "strata");
});

test("starting the home engine from the page clears the suppression", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  h.units.get("strata")!.stopExternally();
  await h.scheduler.reconcile();

  await h.scheduler.startEngine("strata");
  assert.equal(h.scheduler.status().homeStopRequested, false);
  assert.equal(h.scheduler.status().resident, "strata");
});

test("a start seen on the host clears the suppression", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  h.units.get("strata")!.stopExternally();
  await h.scheduler.reconcile();
  assert.equal(h.scheduler.status().homeStopRequested, true);

  const unit = h.units.get("strata")!;
  unit.active = true;
  unit.startToken = "ts-by-hand";
  h.adapters.get("strata")!.ready = true;
  await h.scheduler.reconcile();

  assert.equal(h.scheduler.status().homeStopRequested, false, "a person started it; that is the answer");
});

test("stopByRequest records intent so the home engine is not restarted", async () => {
  const h = harness({ policy: { guestIdleEvictS: 1 } });
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  await h.scheduler.stopByRequest();
  assert.equal(h.units.get("strata")!.stopped, 1);
  assert.equal(h.scheduler.status().homeStopRequested, true);
  assert.equal(h.scheduler.status().resident, null);
});

test("a guest stopped by request does not suppress the home engine", async () => {
  const h = harness();
  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");

  await h.scheduler.stopByRequest();
  assert.equal(h.scheduler.status().homeStopRequested, false, "the request was about the guest, not the home engine");
});

// ---- manual controls --------------------------------------------------------

test("unloadModel releases the model and leaves the unit running", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  const done = await h.scheduler.unloadModel();
  assert.equal(done.engine, "strata");
  assert.equal(h.adapters.get("strata")!.unloadCalls, 1);
  assert.equal(h.units.get("strata")!.stopped, 0, "the process stays up; that is the point of unloading");
  assert.equal(h.scheduler.status().resident, null);
});

test("an engine with no model-level unload is refused with the reason", async () => {
  const h = harness();
  await h.scheduler.acquire("deepseek");
  h.scheduler.release("maya-ds4");

  await assert.rejects(() => h.scheduler.unloadModel(), /maya-ds4 has no model-level unload; stop the engine instead/);
  assert.equal(h.units.get("maya-ds4")!.stopped, 0, "refusing must not stop the unit by the back door");
});

test("unloading is refused while a request is in flight, and says how many", async () => {
  const h = harness();
  const handle = await h.scheduler.acquire("qwen");

  await assert.rejects(() => h.scheduler.unloadModel(), /strata has 1 request\(s\) in flight/);
  assert.equal(h.adapters.get("strata")!.unloadCalls, 0);

  h.scheduler.release(handle.config.name);
  const done = await h.scheduler.unloadModel();
  assert.equal(done.engine, "strata");
});

test("unloading the home engine suppresses it like a stop does", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  await h.scheduler.unloadModel();
  assert.equal(h.scheduler.status().homeStopRequested, true);
});

test("starting an engine while another is resident is refused", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  await assert.rejects(() => h.scheduler.startEngine("maya-ds4"), /strata is resident; stop it before starting/);
  assert.equal(h.units.get("maya-ds4")!.started, 0, "two engines at once is the thing this must never do");
});

test("status reports which engines can unload, so the page asks the right question", async () => {
  const h = harness();
  const st = h.scheduler.status();
  assert.equal(st.engines.find((e) => e.name === "strata")!.supportsUnload, true);
  assert.equal(st.engines.find((e) => e.name === "maya-ds4")!.supportsUnload, false);
});

test("a poll does not reload a model that was just unloaded by hand", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  const loadCallsAfterStart = h.adapters.get("strata")!.loadCalls;
  await h.scheduler.unloadModel();
  // The unit is still running - unloading is not stopping - and Strata reports it
  // reachable with no model. A poll that read that as "an engine appeared" would
  // load the model straight back and undo the request.
  const changes = await h.scheduler.reconcile();
  assert.deepEqual(changes, [], "nothing changed; nothing is reported");
  assert.equal(
    h.adapters.get("strata")!.loadCalls,
    loadCallsAfterStart,
    "the model must not be reloaded by a poll",
  );
  assert.equal(h.scheduler.status().resident, null);
  assert.equal(h.scheduler.status().homeStopRequested, true);
});

test("a poll does not repeat itself about an engine that is up and empty", async () => {
  const h = harness();
  // The unit is running and no model has been loaded into it. The loader knows
  // this already, so a second poll saying so again is noise in the event list.
  h.units.get("strata")!.active = true;
  await h.scheduler.reconcile();
  const second = await h.scheduler.reconcile();
  assert.deepEqual(second.filter((c) => c.message.includes("strata")), []);
});

test("a condition that persists is reported once, not every poll", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");

  h.units.get("strata")!.stateFails = 10;
  const first = await h.scheduler.reconcile();
  const second = await h.scheduler.reconcile();
  assert.equal(first.length, 1);
  assert.deepEqual(second, [], "the same fault restated every 30s hides the events that matter");

  // A recovery, then a new failure, is news again.
  h.units.get("strata")!.stateFails = 0;
  await h.scheduler.reconcile();
  h.units.get("strata")!.stateFails = 1;
  const third = await h.scheduler.reconcile();
  assert.match(third[0].message, /could not read strata\.service/);
});

test("a unit that stays not-found is reported once", async () => {
  const h = harness();
  await h.scheduler.acquire("qwen");
  h.scheduler.release("strata");
  h.units.get("strata")!.reportedLoadState = "not-found";

  const first = await h.scheduler.reconcile();
  const second = await h.scheduler.reconcile();
  assert.equal(first.length, 1);
  assert.deepEqual(second, []);
});
