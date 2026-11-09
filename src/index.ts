#!/usr/bin/env node
// index.ts - entrypoint: read the config, listen on the port, run the idle timer.
//
// This file owns process-level concerns only: startup order, signal handling, and
// making sure that on shutdown we do not orphan an engine holding 60 GB.
import http from "node:http";
import { existsSync } from "node:fs";
import { loadConfig, resolveConfigPath, memoryFloorGaps, ConfigError } from "./config.ts";
import { Scheduler } from "./scheduler.ts";
import { createAdapter, warnOnAdapterGaps, resolveApiKey, type FetchFn } from "./adapters.ts";
import { Systemctl, defaultExec } from "./systemd.ts";
import { ProcMemReader } from "./mem.ts";
import { handleRequest, handleUpgrade, type RequestDeps } from "./http.ts";
import { setLogLevel, info, warn, error as logError, type Level } from "./log.ts";

function usage(): string {
  return `llm-loader - OpenAI-compatible server in front of local inference engines

  llm-loader [config.jsonc] [--log-level debug|info|warn|error]

  --log-to-stdout   write logs to stdout instead of stderr (systemd: stdout)
  --help            this message
`;
}

interface CliOptions {
  /** Empty means "not given on the command line"; see resolveConfigPath. */
  configPath: string;
  logLevel: Level;
  logToStdout: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { configPath: "", logLevel: "info", logToStdout: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--log-level") opts.logLevel = (argv[++i] ?? "info") as Level;
    else if (a === "--log-to-stdout") opts.logToStdout = true;
    else if (!a.startsWith("-")) opts.configPath = a;
    else throw new Error(`unknown option: ${a}`);
  }
  return opts;
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${usage()}`);
    process.exit(2);
    return;
  }
  if (opts.help) {
    process.stdout.write(usage());
    return;
  }

  let configPath: string;
  try {
    configPath = resolveConfigPath(opts.configPath, existsSync);
  } catch (err) {
    // A missing config is a usage error, not a crash: say what was tried.
    process.stderr.write(`${(err as Error).message}\n\n${usage()}`);
    process.exit(2);
    return;
  }

  if (opts.logToStdout) {
    // journald captures stdout for this unit; keep the stream switch explicit
    // rather than reassigning console internals.
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((s: string | Uint8Array) => process.stdout.write(s as never)) as typeof process.stderr.write;
    void origWrite;
  }
  setLogLevel(opts.logLevel);

  const config = await loadConfig(configPath);
  info("config loaded", {
    path: configPath,
    engines: config.engines.map((e) => e.name).join(","),
    models: config.models.length,
    listen: `${config.listen.host}:${config.listen.port}`,
  });

  // A missing required_mem_mb entry silently turns off the wait for memory
  // reclaim before an engine starts. That failure shows up as the *new* engine
  // dying during startup rather than as a loader error, so it is worth naming at
  // boot - by then it is far from the event that will be hard to explain.
  const noFloor = memoryFloorGaps(config);
  if (noFloor.length) {
    warn("no memory floor configured for these engines; a swap to them will not wait for reclaim", {
      engines: noFloor.join(","),
      fix: "set policy.required_mem_mb for them, or 0 to mean deliberately none",
    });
  }

  const mem = new ProcMemReader();
  const fetchFn: FetchFn = (u, init) => fetch(u, init);

  const scheduler = new Scheduler({
    config,
    mem,
    makeAdapter: (cfg) =>
      createAdapter(cfg, { fetchFn, apiKey: resolveApiKey(cfg), probeTimeoutMs: 5_000 }),
    makeSystemctl: (cfg) => new Systemctl(cfg.unitScope, defaultExec),
  });
  warnOnAdapterGaps([...scheduler.engines.values()].map((e) => e.adapter));

  const events: RequestDeps["events"] = [];
  // `mem` answers the gate's question: is there enough free RAM to start. `memory`
  // answers the page's question: what is in use now. It is the same reader, so the
  // two can never disagree. Both are optional at the type level; here they exist.
  const deps: RequestDeps = { config, scheduler, events, mem, memory: mem };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, deps).catch((err) => {
      logError("request handler crashed", { error: (err as Error).message, stack: (err as Error).stack });
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "loader crashed handling this request" } }));
      } else {
        res.end();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    try {
      handleUpgrade(req, socket, head, deps);
    } catch (err) {
      warn("upgrade failed", { error: (err as Error).message });
      socket.destroy();
    }
  });

  // Adopt an already-running engine before the port opens. A home engine enabled at
  // boot means the loader routinely starts with an engine loaded. adoptResident
  // records it as resident, which is what makes a later swap stop it and check the
  // memory floor before starting another engine. Without that record the scheduler
  // treats the box as empty, starts a second engine beside it, and the new engine
  // fails to allocate.
  //
  // This must finish before serving. Probing takes seconds per engine, and a
  // request arriving mid-probe would see no resident engine and skip the stop.
  await scheduler.adoptResident();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listen.port, config.listen.host, () => resolve());
  });
  info("listening", { host: config.listen.host, port: config.listen.port });

  // One timer does two jobs. Idle policy needs a clock of its own: a client that
  // stops making requests must still result in the hardware being freed. The same
  // tick reads unit state, so a stop made on the host is noticed within one
  // interval. Reconciling first matters: an engine that stopped outside the loader
  // is no longer resident, and the idle decision has to be made against that state
  // rather than the one the scheduler is holding.
  const idleTimer = setInterval(() => {
    void scheduler
      .reconcile()
      .then((changes) => {
        for (const c of changes) {
          events.unshift({ at: Date.now(), level: c.level, message: c.message });
        }
      })
      .catch((err) => warn("unit state check failed", { error: (err as Error).message }))
      .then(() => scheduler.evictIdle())
      .then((r) => {
        if (r.evicted) {
          info("idle eviction", { engine: r.evicted });
          events.unshift({ at: Date.now(), level: "info", message: `evicted ${r.evicted} on idle` });
        }
      })
      .catch((err) => warn("idle sweep failed", { error: (err as Error).message }));
  }, 30_000);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    info("shutting down", { signal });
    clearInterval(idleTimer);

    // Stop accepting, but let in-flight generations finish rather than cutting
    // a client off mid-stream. Idle keep-alive sockets are not "in flight", so
    // closing them here is what stops a browser's kept-alive connection from delaying
    // shutdown by the whole grace period.
    server.close();
    server.closeIdleConnections();
    const grace = setTimeout(() => {
      warn("forcing shutdown with requests still in flight");
      void stopResident("shutdown grace expired");
      process.exit(1);
    }, 30_000);
    grace.unref();

    await stopResident(`loader ${signal}`);
    info("bye");
    process.exit(0);
  };

  async function stopResident(reason: string): Promise<void> {
    const { resident } = scheduler.status();
    if (!resident) return;
    try {
      const r = await scheduler.evict(reason);
      if (r.evicted) info("released engine on shutdown", { engine: r.evicted });
      else warn("could not release engine on shutdown", { engine: resident, reason: r.stopped.ok ? "unknown" : r.stopped.reason });
    } catch (err) {
      warn("engine stop during shutdown failed", { engine: resident, error: (err as Error).message });
    }
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    // A rejected promise here is almost always an upstream that went away; log
    // it, but do not take down a loader that is otherwise serving fine.
    warn("unhandled rejection", { reason: String(reason) });
  });
}

main().catch((err) => {
  if (err instanceof ConfigError) {
    process.stderr.write(`${err.message}\n`);
  } else {
    process.stderr.write(`fatal: ${(err as Error).stack ?? (err as Error).message}\n`);
  }
  process.exit(1);
});
