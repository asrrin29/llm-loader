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

/**
 * A request the loader is holding open against an engine. `requested` is the name
 * the client sent, which may be an alias, and `model` is the model it resolved
 * to. Both are kept because the operator recognises the first and acts on the
 * second.
 */
export interface InFlightRequest {
  id: string;
  requested: string;
  model: string;
  startedAtMs: number;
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
  /**
   * Requests the loader is holding, per engine. A count decides whether an engine
   * may stop; it cannot answer the question that follows a refusal. A reader told
   * only "1 request in flight" has no way to find the request, so each entry
   * carries an id, the model, and the time it started.
   */
  private inFlight = new Map<string, Map<string, InFlightRequest>>();
  /** Distinguishes loader-originated holds, which have no client request id. */
  private internalSeq = 0;
  private drainWaiters: Array<() => void> = [];
  private resident: string | null = null;

  /**
   * True while the home engine is meant to stay stopped. Set when the home engine
   * stops and the loader did not choose that stop. While it is set, the loader
   * does not return the home engine after evicting a guest.
   *
   * A stop made by hand, or by a control on the page, is a request for the engine
   * to be off. Restarting it would undo something the operator just did.
   */
  private homeStopRequested = false;

  /**
   * True for the duration of a stop the loader itself started. A poll that lands
   * during that window sees the unit go inactive because of this loader, and must
   * not report it as a change made outside the loader.
   */
  private readonly loaderStopping = new Set<string>();

  /**
   * systemd's ExecMainStartTimestamp as last read, per engine. A change means the
   * unit was started since that read, whether or not the loader started it.
   */
  private readonly unitStartToken = new Map<string, string | null>();

  /**
   * The last state condition reported for each engine, for example "read-failed" or
   * "not-loaded". A condition that persists across polls is reported once: the same
   * line every thirty seconds would push the events that do change off the list.
   * A different condition is always reported, so recovery and new faults are seen.
   */
  private readonly reportedCondition = new Map<string, string>();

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
      this.inFlight.set(cfg.name, new Map());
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
    return this.inFlight.get(name)?.size ?? 0;
  }

  private retain(name: string, request: InFlightRequest): void {
    const set = this.inFlight.get(name) ?? new Map<string, InFlightRequest>();
    set.set(request.id, request);
    this.inFlight.set(name, set);
  }

  /**
   * End one held request. With an id it ends that request; without one it ends
   * the oldest, which is what a caller that has no id means by "one finished".
   */
  release(name: string, id?: string): void {
    const set = this.inFlight.get(name);
    if (!set) return;
    if (id !== undefined) set.delete(id);
    else {
      const oldest = set.keys().next();
      if (!oldest.done) set.delete(oldest.value);
    }
    if (set.size === 0) {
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

  // ---- external changes -----------------------------------------------------

  /**
   * Compare what systemd reports for every engine against what the scheduler
   * believes. This is the only way the loader learns about a change it did not
   * make: `systemctl stop strata.service` on the host, a unit that failed on its
   * own, or an engine someone started by hand.
   *
   * Both directions matter. A stop the loader does not notice leaves it reporting
   * an engine that is gone. A start the loader does not notice is worse: the next
   * request starts a second engine beside it, and the second cannot allocate.
   *
   * Every engine is read, including the ones believed stopped, so the cost is one
   * short unelevated `systemctl show` per engine per tick. With a handful of
   * engines that is negligible next to the tens of gigabytes a resident model
   * holds, and it is the only way to see an engine appear.
   *
   * Returns a description of each change found, for the caller to put in the
   * event list. A query that fails changes nothing and is reported at level
   * "warn": a temporary systemctl failure must not make the loader conclude that
   * every engine has disappeared.
   */
  async reconcile(): Promise<Array<{ level: "info" | "warn"; message: string }>> {
    const changes: Array<{ level: "info" | "warn"; message: string }> = [];

    for (const h of this.engines.values()) {
      // The loader is mid-transition on this unit, so any state read now describes
      // an action the loader itself took.
      if (h.state === "starting" || h.state === "stopping") continue;
      if (this.loaderStopping.has(h.config.name)) continue;

      let st;
      try {
        st = await h.systemctl.unitState(h.config.unit);
      } catch (err) {
        if (this.noteCondition(h.config.name, "read-failed")) {
          changes.push({
            level: "warn",
            message: `could not read ${h.config.unit}: ${(err as Error).message}; assuming ${h.config.name} is unchanged`,
          });
        }
        continue;
      }

      // A unit that is not loaded is a configuration problem. It is not a stopped
      // engine, and reporting it as one would send the reader to the wrong file.
      if (st.loadState === "not-found" || st.loadState === "masked" || st.loadState === "error") {
        h.state = "failed";
        h.lastError = `unit ${h.config.unit} is ${st.loadState}`;
        if (this.resident === h.config.name) this.resident = null;
        if (this.noteCondition(h.config.name, `not-loaded:${st.loadState}`)) {
          changes.push({
            level: "warn",
            message: `${h.config.name}: unit ${h.config.unit} is ${st.loadState}, not a running service; check the unit name in the config`,
          });
        }
        continue;
      }

      // A good read ends any read failure or missing-unit condition, so a later
      // failure is reported again rather than being treated as still known.
      this.reportedCondition.delete(h.config.name);

      const believedRunning = h.state === "ready" || h.state === "failed";
      const token = st.execMainStartTimestamp;
      const seen = this.unitStartToken.get(h.config.name);
      const startedSinceLastRead = seen !== undefined && token !== seen;
      this.unitStartToken.set(h.config.name, token);

      if (st.activeState === "active") {
        // A unit the loader is not tracking as running, or one that was restarted.
        // Either way the model may or may not be loaded, so this probes rather than
        // assumes: an engine can be up and empty, which is normal for Strata.
        await this.adoptObservedStart(h, changes, startedSinceLastRead);
        continue;
      }

      // Still coming up, or going down. Neither is a settled state yet.
      if (st.activeState === "activating" || st.activeState === "deactivating") continue;
      if (st.activeState !== "inactive" && st.activeState !== "failed") continue;

      if (!believedRunning) continue;

      const why =
        st.result === "exit-code" && st.execMainStatus !== null
          ? `${st.result} (exit status ${st.execMainStatus})`
          : st.result;
      const wasResident = this.resident === h.config.name;
      this.forgetRunning(h);
      if (this.config.policy.homeEngine === h.config.name && wasResident) {
        this.homeStopRequested = true;
      }
      changes.push({
        level: "info",
        message: `${h.config.name} is ${st.activeState}/${st.subState} (${why}); it was stopped outside the loader`,
      });
    }

    return changes;
  }

  /**
   * Take note of an engine that is running but that the loader is not tracking.
   *
   * It becomes resident only if it reports a loaded model and nothing else is
   * resident: one engine at a time holds the memory, so a second loaded engine is
   * reported rather than adopted. A unit that is up with no model loaded changes
   * nothing about what the loader will do next, and is only mentioned when that is
   * a change - a unit that has been up and empty since a manual unload is not
   * news every thirty seconds.
   *
   * `unitWasStarted` is what ends a stop the loader was respecting. The unit's
   * start timestamp changing is evidence that a person started the unit. The unit
   * merely being up is not: after "Unload model" the process is still running by
   * design, and treating that observation as an invitation to load the model again
   * would undo what was just asked for.
   */
  private async adoptObservedStart(
    h: EngineHandle,
    changes: Array<{ level: "info" | "warn"; message: string }>,
    unitWasStarted: boolean,
  ): Promise<void> {
    const isHome = this.config.policy.homeEngine === h.config.name;
    const probe = await h.adapter.probe().catch(() => null);

    if (probe?.loaded) {
      if (this.resident && this.resident !== h.config.name) {
        changes.push({
          level: "warn",
          message: `${h.config.name} reports a loaded model while ${this.resident} is resident; two engines cannot both hold the memory`,
        });
        return;
      }
      const wasTracked = h.state === "ready";
      h.state = "ready";
      h.readyAtMs = this.now();
      h.lastUsedMs = this.now();
      h.lastError = null;
      this.resident = h.config.name;
      if (isHome) this.homeStopRequested = false;
      if (!wasTracked) {
        changes.push({
          level: "info",
          message: `${h.config.name} reports a loaded model that the loader did not load; now using it`,
        });
      }
      return;
    }

    // A person started the unit, so a stop the loader was respecting is over.
    if (isHome && unitWasStarted) this.homeStopRequested = false;
    if (h.state === "ready" || h.state === "failed") {
      h.state = "stopped";
      h.readyAtMs = null;
    }
    // An engine that is up and empty is only worth mentioning when it has just
    // appeared. Repeating it every thirty seconds buries the events that matter.
    if (unitWasStarted) {
      changes.push({
        level: "info",
        message: `${h.config.name} was started outside the loader; no model is loaded in it, so nothing was assumed`,
      });
    }
  }

  /**
   * Record a state condition and say whether it is new. Call this before adding a
   * message that describes a condition that will still be true on the next poll.
   */
  private noteCondition(engine: string, condition: string): boolean {
    if (this.reportedCondition.get(engine) === condition) return false;
    this.reportedCondition.set(engine, condition);
    return true;
  }

  /** Drop every claim that this engine is running, without touching systemd. */
  private forgetRunning(h: EngineHandle): void {
    h.state = "stopped";
    h.readyAtMs = null;
    if (this.resident === h.config.name) this.resident = null;
  }

  /**
   * Store the unit's current ExecMainStartTimestamp. Recording it at the moment
   * the loader starts a unit is what keeps a later poll from reporting that start
   * as a change made outside the loader.
   */
  private async recordStartToken(h: EngineHandle): Promise<void> {
    try {
      const st = await h.systemctl.unitState(h.config.unit);
      this.unitStartToken.set(h.config.name, st.execMainStartTimestamp);
    } catch {
      // A failed read leaves no token, so the next poll records one and starts
      // comparing from there. Nothing is concluded from a read that failed.
      this.unitStartToken.delete(h.config.name);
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
    if (!startErr) await this.recordStartToken(h);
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

    // Marked for the duration of the unit stop so a poll running at the same time
    // does not report this stop as one made outside the loader.
    this.loaderStopping.add(h.config.name);
    try {
      await h.systemctl.stop(h.config.unit);
    } catch (err) {
      warn("unit stop reported an error", { engine: h.config.name, error: (err as Error).message });
    } finally {
      this.loaderStopping.delete(h.config.name);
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
    // The loader stopped this unit, so the absence of a start token is expected
    // rather than evidence of a change.
    this.unitStartToken.delete(h.config.name);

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
  /**
   * Reserve the engine for `modelId`, starting and loading it if needed. The
   * caller must call release() when the request ends; the engine is held until it
   * does. `request` identifies the caller so a held request can be named.
   */
  async acquire(
    modelId: string,
    request?: { id?: string; requested: string },
  ): Promise<EngineHandle> {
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

      // A request for the home engine answers the question the latch was set by:
      // whether it should be running.
      if (this.config.policy.homeEngine === target.config.name) this.homeStopRequested = false;

      await this.ensureRunning(target);

      this.resident = target.config.name;
      target.lastUsedMs = this.now();
      this.retain(target.config.name, {
        id: request?.id ?? `internal-${++this.internalSeq}`,
        requested: request?.requested ?? model.id,
        model: model.id,
        startedAtMs: this.now(),
      });
      return target;
    });
  }

  /**
   * Take ownership of an engine that is already serving when the loader starts.
   *
   * A home engine enabled at boot means the loader often starts with an engine
   * already loaded. Reporting that is not enough. `resident` is what acquire
   * consults before starting anything else, so an engine that is running but not
   * recorded as resident is left running while a second engine starts beside it.
   * Two results follow: the first engine is never stopped, and the memory floor is
   * never checked, because that check is inside stopEngine and stopEngine is not
   * called when nothing is recorded as resident. The new engine then fails to
   * allocate and exits, reported as "unit exited before becoming ready".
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

  /**
   * Stop the resident engine, then bring back the home engine.
   *
   * The home engine is the one meant to be available between sessions, so an
   * empty machine is not its intended state. The exception is a stop the operator
   * chose: once the home engine has been stopped by hand or by a control on the
   * page, the loader leaves it off until a request or a person starts it again.
   *
   * A failed start is returned rather than thrown. The guest was still released,
   * which was the point of the call, and a status response must not be lost
   * because the next engine would not come up.
   */
  async restoreHomeEngine(reason: string): Promise<{ started: string | null; error: string | null }> {
    const homeName = this.config.policy.homeEngine;
    if (!homeName) return { started: null, error: null };
    if (this.homeStopRequested) return { started: null, error: null };

    const home = this.engines.get(homeName)!;
    if (home.state === "ready" || home.state === "starting") return { started: null, error: null };

    try {
      await this.acquireForHome(homeName);
      info("home engine restored", { engine: homeName, reason });
      return { started: homeName, error: null };
    } catch (err) {
      warn("home engine could not be restored", { engine: homeName, reason, error: (err as Error).message });
      return { started: null, error: (err as Error).message };
    }
  }

  /**
   * Release the resident engine's model and leave the process running.
   *
   * This is only possible for an engine that offers a model-level unload. It is
   * cheaper than stopping the unit: the process stays up, so loading the model
   * again does not pay for startup. An engine with no such endpoint is refused
   * with a message that says so, rather than silently stopping the unit,
   * because the operator asked for the cheaper of two actions.
   *
   * A busy engine is refused with the number of requests the loader is holding.
   * Nothing is unloaded in that case; the caller decides whether to wait.
   */
  async unloadModel(): Promise<{ engine: string }> {
    return this.withLock(async () => {
      if (!this.resident) throw new LoaderError("no engine is resident", 409);
      const h = this.engines.get(this.resident)!;
      const inFlight = this.count(h.config.name);
      if (inFlight > 0) {
        throw new LoaderError(
          `${h.config.name} has ${inFlight} request(s) in flight; the model stays loaded until they finish`,
          409,
          30,
        );
      }

      const unload = await h.adapter.requestUnload();
      if (unload.kind === "unsupported") {
        throw new LoaderError(`${h.config.name} has no model-level unload; stop the engine instead`, 400);
      }
      if (unload.kind === "busy") {
        throw new LoaderError(`${h.config.name} reports it is still busy`, 409, 30);
      }
      if (unload.kind === "error") {
        throw new EngineUnavailableError(h.config.name, `unload failed: ${unload.message}`);
      }

      // The process is up and the model is not. That is the state an engine is in
      // after startup and before a model is loaded, so ensureRunning probes it and
      // re-loads the model when the next request for it arrives.
      h.state = "stopped";
      h.readyAtMs = null;
      this.resident = null;
      // Unloading the home engine by hand is a choice about that engine, so the
      // loader must not put the model straight back.
      if (this.config.policy.homeEngine === h.config.name) this.homeStopRequested = true;
      return { engine: h.config.name };
    });
  }

  /**
   * Stop the resident engine because a person asked, through the drain path.
   *
   * Unlike an idle eviction, this records intent when the engine stopped is the
   * home engine: the loader leaves it off until a request or the page starts it
   * again.
   */
  async stopByRequest(): Promise<StopOutcome> {
    return this.withLock(async () => {
      if (!this.resident) return { ok: true as const };
      const h = this.engines.get(this.resident)!;
      if (this.config.policy.homeEngine === h.config.name) this.homeStopRequested = true;
      return this.stopEngine(h, "requested by operator");
    });
  }

  /**
   * Undo a stop the operator chose, so the home engine may be started again.
   * Called when the page starts an engine, or when a person starts the unit.
   */
  clearHomeStopRequested(): void {
    this.homeStopRequested = false;
  }

  /** Start an engine by name, for the status page and for the return after an eviction. */
  async startEngine(name: string): Promise<void> {
    const h = this.engines.get(name);
    if (!h) throw new LoaderError(`unknown engine "${name}"`, 400);
    if (this.resident && this.resident !== name) {
      throw new LoaderError(`${this.resident} is resident; stop it before starting ${name}`, 409);
    }
    // Starting an engine from the page answers the question the latch was set by.
    if (this.config.policy.homeEngine === name) this.homeStopRequested = false;
    await this.acquireForHome(name);
  }

  /**
   * Start one engine without going through a model lookup. `acquire` is the
   * request path and takes a model id; here the caller named an engine.
   */
  private async acquireForHome(name: string): Promise<void> {
    const h = this.engines.get(name)!;
    await this.withLock(async () => {
      if (this.resident && this.resident !== name) {
        throw new EngineUnavailableError(name, `${this.resident} is resident; one engine at a time`);
      }
      await this.ensureRunning(h);
      this.resident = name;
      h.lastUsedMs = this.now();
    });
  }

  /** Pre-warm a model deliberately, so the swap cost is paid on purpose. */
  async warm(modelId: string): Promise<EngineHandle> {
    // A warm request is the loader's own, so it has no client id. It is still
    // recorded, because a load started by hand holds the engine exactly as a
    // client request does.
    // The reservation is released by its own id. Releasing without one ends the
    // oldest request on the engine, which would be a client's request if one
    // happened to be in flight.
    const id = `warm-${++this.internalSeq}`;
    const h = await this.acquire(modelId, { id, requested: modelId });
    this.release(h.config.name, id);
    return h;
  }

  /**
   * Idle policy. Guests are evicted so the shared hardware is genuinely free
   * between sessions. The home engine is left warm unless a swap needs it out.
   *
   * A decline carries a reason instead of returning null. "Why is this engine
   * still loaded?" is the first question the status page has to answer, and the
   * answer is one of these cases.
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
    if (res.evicted) {
      // The machine is empty now, so the home engine should be back. Done after
      // the eviction rather than inside it: the memory check that matters belongs
      // to the swap, and this start is not a swap.
      await this.restoreHomeEngine(`evicted ${res.evicted}`);
      return res;
    }
    return { ...res, declined: res.stopped.ok ? "not evicted" : res.stopped.reason };
  }

  // ---- status ---------------------------------------------------------------

  status() {
    return {
      resident: this.resident,
      homeEngine: this.config.policy.homeEngine,
      // The page has to show why the home engine is not coming back on its own.
      // Without this, "I stopped it and it stayed stopped" looks like a fault.
      homeStopRequested: this.homeStopRequested,
      engines: [...this.engines.values()].map((h) => ({
        name: h.config.name,
        unit: h.config.unit,
        // Decides whether "Unload model" is offered for this engine. An engine
        // with no model-level endpoint can only be stopped.
        supportsUnload: h.config.unloadPath !== null,
        baseUrl: h.config.baseUrl,
        // The floor this engine needs before it will be started, and the current
        // MemAvailable. A swap that refuses for memory is far easier to reason
        // about when the two numbers it compared are on the same page as the
        // refusal - and 0 here means the wait is switched off for this engine.
        memoryFloorMb: this.config.policy.requiredMemMb[h.config.name] ?? 0,
        state: h.state,
        inFlight: this.count(h.config.name),
        requests: [...(this.inFlight.get(h.config.name)?.values() ?? [])].map((r) => ({
          id: r.id,
          requested: r.requested,
          model: r.model,
          seconds: Math.max(0, Math.round((this.now() - r.startedAtMs) / 1000)),
        })),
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
