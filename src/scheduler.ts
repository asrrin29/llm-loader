// scheduler.ts - decide when an engine starts, stops, or swaps.
//
// The invariant this file exists to protect: at most one engine is resident, and
// an engine is never stopped while a request is in flight on it. Everything else
// (HTTP, model lookup) is subordinate to that.
//
// Lifecycle is serialised by a mutex, but the mutex is held only for transitions,
// never for the duration of a request. In-flight requests are tracked separately
// and must drain before an engine is stopped.
import type { EngineConfig, LoaderConfig, ModelConfig } from "./config.ts";
import type { EngineAdapter } from "./adapters.ts";
import type { Systemctl } from "./systemd.ts";
import { waitForMemory, type MemReader } from "./mem.ts";
import { info, warn, debug } from "./log.ts";

export type EngineState = "stopped" | "starting" | "ready" | "stopping" | "failed";

export interface EngineHandle {
  config: EngineConfig;
  adapter: EngineAdapter;
  systemctl: Systemctl;
  state: EngineState;
  lastUsedMs: number;
  /** Set when the engine became ready, for the status page and logs. */
  readyAtMs: number | null;
  lastError: string | null;
}

export type StopOutcome =
  | { ok: true }
  | { ok: false; reason: "busy" | "memory"; detail: string };

export class LoaderError extends Error {
  readonly status: number;
  readonly retryAfterS: number | null;
  constructor(message: string, status = 500, retryAfterS: number | null = null) {
    super(message);
    this.name = "LoaderError";
    this.status = status;
    this.retryAfterS = retryAfterS;
  }
}

export class UnknownModelError extends LoaderError {
  readonly asked: string;
  constructor(asked: string, known: string[]) {
    super(`unknown model "${asked}"; available: ${known.join(", ")}`, 400);
    this.name = "UnknownModelError";
    this.asked = asked;
  }
}

export class EngineUnavailableError extends LoaderError {
  readonly engine: string;
  constructor(engine: string, message: string, retryAfterS: number | null = null) {
    super(`${engine}: ${message}`, 503, retryAfterS);
    this.name = "EngineUnavailableError";
    this.engine = engine;
  }
}

export interface SchedulerDeps {
  config: LoaderConfig;
  makeAdapter: (cfg: EngineConfig) => EngineAdapter;
  makeSystemctl: (cfg: EngineConfig) => Systemctl;
  mem: MemReader;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Scheduler {
  readonly engines = new Map<string, EngineHandle>();
  readonly models = new Map<string, ModelConfig>();
  private readonly aliases: Record<string, string>;
  private readonly config: LoaderConfig;
  private readonly mem: MemReader;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  /** Held only for lifecycle transitions, never across a request. */
  private lock: Promise<void> = Promise.resolve();
  private inFlight = new Map<string, number>();
  private drainWaiters: Array<() => void> = [];
  private resident: string | null = null;

  constructor(deps: SchedulerDeps) {
    this.config = deps.config;
    this.mem = deps.mem;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.aliases = deps.config.aliases;

    for (const cfg of deps.config.engines) {
      this.engines.set(cfg.name, {
        config: cfg,
        adapter: deps.makeAdapter(cfg),
        systemctl: deps.makeSystemctl(cfg),
        state: "stopped",
        lastUsedMs: 0,
        readyAtMs: null,
        lastError: null,
      });
      this.inFlight.set(cfg.name, 0);
    }
    for (const m of deps.config.models) this.models.set(m.id, m);
  }

  // ---- model lookup ---------------------------------------------------------

  resolveModel(requested: string): ModelConfig | null {
    const id = this.aliases[requested] ?? requested;
    return this.models.get(id) ?? null;
  }

  modelList(): ModelConfig[] {
    return [...this.models.values()];
  }

  // ---- in-flight accounting -------------------------------------------------

  private count(name: string): number {
    return this.inFlight.get(name) ?? 0;
  }

  private retain(name: string): void {
    this.inFlight.set(name, this.count(name) + 1);
  }

  release(name: string): void {
    this.inFlight.set(name, Math.max(0, this.count(name) - 1));
    if (this.count(name) === 0) {
      for (const w of this.drainWaiters) w();
      this.drainWaiters = [];
    }
  }

  /**
   * Wait for in-flight requests to finish. Uses the injected clock and sleep so
   * the wait is testable; mixing a real timer with an injected clock here would
   * make the deadline unobservable and the loop unbounded.
   */
  private async drain(name: string, timeoutMs: number): Promise<boolean> {
    if (this.count(name) === 0) return true;
    debug("waiting for in-flight requests to drain", { engine: name, count: this.count(name) });
    const deadline = this.now() + timeoutMs;
    while (this.count(name) > 0) {
      const remaining = deadline - this.now();
      if (remaining <= 0) return false;
      await Promise.race([
        new Promise<void>((resolve) => this.drainWaiters.push(resolve)),
        this.sleep(Math.min(1_000, remaining)),
      ]);
    }
    return true;
  }

  // ---- serialisation --------------------------------------------------------

  private waiters = 0;

  /**
   * Serialise a lifecycle transition. The callback is told whether it had to
   * queue behind someone else, because max_wait_s bounds *queue* time only -
   * total time a request is held is already bounded by ready_timeout_s, and
   * conflating the two would fail the request that is actively loading.
   */
  private async withLock<T>(fn: (ctx: { queued: boolean }) => Promise<T>): Promise<T> {
    const position = ++this.waiters;
    const prev = this.lock;
    let releaseLock!: () => void;
    this.lock = new Promise<void>((r) => (releaseLock = r));
    await prev;
    this.waiters--;
    try {
      return await fn({ queued: position > 1 });
    } finally {
      releaseLock();
    }
  }

  // ---- readiness ------------------------------------------------------------

  /**
   * Poll until the engine reports it can serve, or give up. A unit that has
   * already exited fails fast: waiting out a 900 s budget on a process that died
   * at startup is the single worst way to waste a user's patience.
   */
  private async waitUntilReady(h: EngineHandle, timeoutMs: number): Promise<string | null> {
    const started = this.now();
    const pollMs = this.config.policy.readyPollS * 1000;
    for (;;) {
      const probe = await h.adapter.probe();
      if (probe.loaded) {
        h.state = "ready";
        h.readyAtMs = this.now();
        h.lastError = null;
        info("engine ready", {
          engine: h.config.name,
          ms: this.now() - started,
          model: probe.modelName ?? undefined,
        });
        return null;
      }
      if (!probe.reachable) {
        const st = await h.systemctl.status(h.config.unit).catch(() => null);
        if (st && (st.activeState === "failed" || (st.activeState === "inactive" && this.now() - started > 10_000))) {
          const tail = await h.adapter.tailLog(20);
          return `unit exited before becoming ready (state=${st.activeState}/${st.subState})${tail ? `\n--- engine log ---\n${tail}` : ""}`;
        }
      }
      if (probe.authRequired) {
        return probe.error ?? "engine requires an API key";
      }
      if (this.now() - started >= timeoutMs) {
        const tail = await h.adapter.tailLog(20);
        return `not ready after ${Math.round(timeoutMs / 1000)}s${tail ? `\n--- engine log ---\n${tail}` : ""}`;
      }
      debug("waiting for engine", {
        engine: h.config.name,
        waitedMs: this.now() - started,
        reachable: probe.reachable,
        loaded: probe.loaded,
      });
      await this.sleep(pollMs);
    }
  }

  /**
   * Bring one engine to a serving state. Assumes any conflicting engine has
   * already been stopped and its memory reclaimed.
   */
  private async ensureRunning(h: EngineHandle): Promise<void> {
    if (h.state === "ready") {
      const probe = await h.adapter.probe();
      if (probe.loaded) return;
      // Marked ready but the model went to sleep underneath us (Strata's own
      // idle_unload_s). Fall through and re-load it.
      h.state = "stopped";
    }

    h.state = "starting";
    const startedAt = this.now();
    info("starting engine", { engine: h.config.name, unit: h.config.unit });

    let startErr = "";
    for (let attempt = 0; attempt <= this.config.policy.startRetries; attempt++) {
      try {
        await h.systemctl.start(h.config.unit);
        startErr = "";
        break;
      } catch (err) {
        startErr = (err as Error).message;
        warn("unit start failed", { engine: h.config.name, attempt, error: startErr });
        if (attempt < this.config.policy.startRetries) await this.sleep(2_000);
      }
    }
    if (startErr) {
      h.state = "failed";
      h.lastError = startErr;
      throw new EngineUnavailableError(h.config.name, `could not start unit: ${startErr}`);
    }

    // Strata boots with its model unloaded and needs an explicit nudge; Maya has
    // no such hook and its adapter reports "unsupported".
    const load = await h.adapter.requestLoad();
    if (load.kind === "error") {
      warn("model load request failed", { engine: h.config.name, error: load.message });
    }

    const timeoutS = this.config.policy.readyTimeoutS[h.config.name] ?? 600;
    const failure = await this.waitUntilReady(h, timeoutS * 1000);
    if (failure) {
      h.state = "failed";
      h.lastError = failure;
      // Do not leave a half-loaded engine holding memory for a model nobody is
      // waiting for any more.
      await h.systemctl.stop(h.config.unit).catch(() => undefined);
      throw new EngineUnavailableError(h.config.name, failure);
    }

    info("engine warm", { engine: h.config.name, ms: this.now() - startedAt });
  }

  /**
   * Stop an engine, waiting for it to release memory before returning.
   *
   * `next` is the engine about to be started, if any. The memory floor that
   * matters belongs to the engine about to LOAD, not the one being stopped -
   * waiting for the outgoing engine's own requirement would let a 340 GB load
   * start on 40 GB free.
   */
  private async stopEngine(h: EngineHandle, reason: string, next?: EngineHandle): Promise<StopOutcome> {
    if (h.state === "stopped") return { ok: true };
    h.state = "stopping";
    info("stopping engine", { engine: h.config.name, reason, inFlight: this.count(h.config.name) });

    const drainBudget = this.config.policy.reclaimTimeoutS > 0
      ? this.config.policy.reclaimTimeoutS * 1000
      : 30_000;
    if (!(await this.drain(h.config.name, drainBudget))) {
      // Graceful drain is a hard rule: a running generation is never cut off.
      warn("engine still busy at stop time; not force-killing", { engine: h.config.name });
      h.state = "ready";
      return { ok: false, reason: "busy", detail: `${this.count(h.config.name)} request(s) still in flight` };
    }

    // Prefer the engine's own model-level unload: it frees the model without
    // tearing down a unit we may want again in seconds (Strata only).
    const unload = await h.adapter.requestUnload();
    if (unload.kind === "error") {
      warn("model-level unload failed; falling back to stopping the unit", {
        engine: h.config.name,
        error: unload.message,
      });
    }

    try {
      await h.systemctl.stop(h.config.unit);
    } catch (err) {
      warn("unit stop reported an error", { engine: h.config.name, error: (err as Error).message });
    }

    // The part that actually prevents a failed swap: the process is gone, but the
    // pages are still on their way back.
    const required = next ? this.config.policy.requiredMemMb[next.config.name] ?? 0 : 0;
    let memOk = true;
    let availableMb = 0;
    if (required > 0) {
      const mem = await waitForMemory(this.mem, required, {
        timeoutMs: this.config.policy.reclaimTimeoutS * 1000,
        pollMs: this.config.policy.readyPollS * 1000,
        sleep: this.sleep,
        onPoll: (mb) => debug("waiting for memory reclaim", { engine: h.config.name, availableMb: mb }),
      });
      memOk = mem.ok;
      availableMb = mem.availableMb;
      if (!memOk) {
        warn("memory did not come back after stop", {
          engine: h.config.name,
          neededBy: next?.config.name,
          availableMb: mem.availableMb,
          requiredMb: required,
        });
      }
    }

    h.state = "stopped";
    h.readyAtMs = null;
    if (this.resident === h.config.name) this.resident = null;

    if (!memOk) {
      return {
        ok: false,
        reason: "memory",
        detail:
          `stopped ${h.config.name} but MemAvailable only reached ${availableMb}MB; ` +
          `${required}MB is required to load ${next?.config.name} (waited ${this.config.policy.reclaimTimeoutS}s)`,
      };
    }
    return { ok: true };
  }

  /**
   * Make the engine behind `modelId` servable, then hold a slot on it.
   * The caller MUST call release(handle.config.name) when the request finishes.
   */
  async acquire(modelId: string): Promise<EngineHandle> {
    const model = this.resolveModel(modelId);
    if (!model) throw new UnknownModelError(modelId, [...this.models.keys()]);
    const target = this.engines.get(model.engine)!;
    // Set on arrival, so it measures the caller's whole wait including time
    // spent queued behind someone else's swap.
    const deadline = this.config.policy.maxWaitS > 0 ? this.now() + this.config.policy.maxWaitS * 1000 : null;

    return this.withLock(async ({ queued }) => {
      if (deadline !== null && queued && this.now() > deadline) {
        throw new EngineUnavailableError(
          target.config.name,
          `queue wait exceeded max_wait_s (${this.config.policy.maxWaitS}s)`,
          Math.ceil((this.config.policy.readyTimeoutS[target.config.name] ?? 600) / 2),
        );
      }

      // Evict anything else. The home engine is only evicted when a swap is
      // actually required - and never merely because it is idle.
      const current = this.resident;
      if (current && current !== target.config.name) {
        const stop = await this.stopEngine(this.engines.get(current)!, `swap to ${model.id}`, target);
        if (!stop.ok) {
          // Better a clear 503 than a load that the kernel will OOM-kill.
          throw new EngineUnavailableError(
            current,
            stop.detail,
            stop.reason === "busy" ? 30 : Math.ceil((this.config.policy.readyTimeoutS[target.config.name] ?? 600) / 2),
          );
        }
      }

      await this.ensureRunning(target);

      this.resident = target.config.name;
      target.lastUsedMs = this.now();
      this.retain(target.config.name);
      return target;
    });
  }

  /**
   * Take ownership of an engine that is already serving when the loader starts.
   *
   * On this box strata.service is enabled at boot, so the loader routinely comes
   * up to an engine that is already loaded. Merely *reporting* that is not
   * enough: `resident` is what acquire consults before starting anything else, so
   * an adopted engine that is not recorded as resident gets left running while a
   * second engine starts beside it. Two consequences, both observed on the host:
   * the outgoing engine is never stopped, and the memory floor is never checked -
   * that check lives inside stopEngine, which is skipped when `current` is null.
   * The new engine then fails to allocate and exits, reported as "unit exited
   * before becoming ready".
   *
   * Returns the engine adopted, if any. Takes the lifecycle lock: a request that
   * arrives during startup must not reach acquire while adoption is half-done.
   */
  async adoptResident(): Promise<string | null> {
    return this.withLock(async () => {
      let adopted: string | null = null;
      for (const h of this.engines.values()) {
        const probe = await h.adapter.probe().catch((err: Error) => {
          warn("startup probe failed", { engine: h.config.name, error: err.message });
          return null;
        });
        if (!probe) continue;

        if (probe.loaded) {
          h.state = "ready";
          h.readyAtMs = this.now();
          h.lastError = null;
          // The idle clock starts here, not at 0. Handles are built with
          // lastUsedMs = 0, so an adopted engine would otherwise read as idle
          // since the epoch and be swept by the very first idle tick 30s later -
          // evicting an engine the loader just chose to adopt. The home engine is
          // exempt from idle eviction anyway, but a guest adopted at startup
          // should get its full grace period.
          h.lastUsedMs = this.now();
          if (adopted && adopted !== h.config.name) {
            // Only one engine can be resident on this hardware. Adopting the
            // first and warning is the honest option; silently picking one would
            // leave the other holding memory with nothing scheduled to stop it.
            warn("more than one engine reports a loaded model; the others will not be stopped on swap", {
              adopted,
              alsoLoaded: h.config.name,
            });
            continue;
          }
          adopted = h.config.name;
          info("engine already resident at startup", { engine: h.config.name, model: probe.modelName ?? undefined });
        } else if (probe.reachable) {
          h.state = "stopped";
          info("engine unit is up but no model is loaded", { engine: h.config.name });
        }
      }
      this.resident = adopted;
      return adopted;
    });
  }

  /** Stop whatever is resident, freeing the GPUs. */
  async evict(reason = "explicit"): Promise<{ evicted: string | null; stopped: StopOutcome }> {
    return this.withLock(async () => {
      if (!this.resident) return { evicted: null, stopped: { ok: true as const } };
      const h = this.engines.get(this.resident)!;
      const name = h.config.name;
      const stopped = await this.stopEngine(h, reason);
      return { evicted: stopped.ok ? name : null, stopped };
    });
  }

  /** Pre-warm a model deliberately, so the swap cost is paid on purpose. */
  async warm(modelId: string): Promise<EngineHandle> {
    const h = await this.acquire(modelId);
    this.release(h.config.name);
    return h;
  }

  /**
   * Idle policy. Guests are evicted so shared hardware is genuinely free between
   * sessions; the home engine is left warm unless a swap needs it out.
   *
   * Declines are reported with a reason rather than as a bare null: "why is
   * Maya still loaded?" is the first question this box's status page has to
   * answer, and the answer is usually one of these cases.
   */
  async evictIdle(): Promise<{ evicted: string | null; declined?: string; stopped: StopOutcome }> {
    const declined = (reason: string) => ({ evicted: null, declined: reason, stopped: { ok: true as const } });

    if (!this.resident) return declined("nothing resident");
    const h = this.engines.get(this.resident)!;
    if (this.count(h.config.name) > 0) return declined(`${this.count(h.config.name)} request(s) in flight`);
    if (this.config.policy.homeEngine === h.config.name) return declined("home engine stays warm");
    if (this.config.policy.guestIdleEvictS <= 0) return declined("idle eviction disabled");

    const idleMs = this.now() - h.lastUsedMs;
    const idleS = Math.round(idleMs / 1000);
    if (idleMs < this.config.policy.guestIdleEvictS * 1000) {
      return declined(`idle ${idleS}s of ${this.config.policy.guestIdleEvictS}s`);
    }
    const res = await this.evict(`idle for ${idleS}s`);
    if (res.evicted) return res;
    return { ...res, declined: res.stopped.ok ? "not evicted" : res.stopped.reason };
  }

  // ---- status ---------------------------------------------------------------

  status() {
    return {
      resident: this.resident,
      homeEngine: this.config.policy.homeEngine,
      engines: [...this.engines.values()].map((h) => ({
        name: h.config.name,
        adapter: h.config.adapter,
        unit: h.config.unit,
        baseUrl: h.config.baseUrl,
        // The floor this engine needs before it will be started, and the current
        // MemAvailable. A swap that refuses for memory is far easier to reason
        // about when the two numbers it compared are on the same page as the
        // refusal - and 0 here means the wait is switched off for this engine.
        memoryFloorMb: this.config.policy.requiredMemMb[h.config.name] ?? 0,
        state: h.state,
        inFlight: this.count(h.config.name),
        idleSeconds: h.readyAtMs ? Math.round((this.now() - h.lastUsedMs) / 1000) : null,
        readyAtMs: h.readyAtMs,
        lastError: h.lastError,
      })),
      models: this.modelList().map((m) => ({
        id: m.id,
        engine: m.engine,
        ownedBy: m.ownedBy,
        contextLength: m.contextLength,
        state: this.engines.get(m.engine)!.state,
      })),
      aliases: this.aliases,
    };
  }
}
