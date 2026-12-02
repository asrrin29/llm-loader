// status-page.ts - the loader's own page, served at /loader/status, and at /
// when no engine is resident.
//
// Design note: this is an instrument panel, not a marketing page. The things that
// actually govern this machine are its two memory pools, so the page leads with
// them and the engine bays rather than with a summary of itself. Hatched fill
// means "occupied", the way an engineering drawing marks a filled section.
import type { Scheduler } from "./scheduler.ts";
import type { GpuMemory, MemSnapshot } from "./mem.ts";
import { palette } from "./palette.ts";

interface EventEntry {
  at: number;
  level: string;
  message: string;
}

const escapeHtml = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const ago = (ms: number): string => {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
};

const STATE_LABEL: Record<string, string> = {
  stopped: "empty",
  starting: "loading",
  ready: "occupied",
  stopping: "releasing",
  failed: "fault",
};

function bayBoard(scheduler: Scheduler): string {
  const status = scheduler.status();
  return status.engines
    .map((e) => {
      const occupied = status.resident === e.name;
      const home = status.homeEngine === e.name;
      return `
      <div class="bay ${occupied ? "is-occupied" : ""} ${e.state === "failed" ? "is-fault" : ""}">
        <div class="bay-id">
          <span class="bay-name">${escapeHtml(e.name)}</span>
          <span class="bay-sub">${escapeHtml(e.unit)} · ${escapeHtml(e.baseUrl)}</span>
        </div>
        <div class="bay-state">
          <span class="chip chip-${escapeHtml(e.state)}">${STATE_LABEL[e.state] ?? escapeHtml(e.state)}</span>
          ${home ? '<span class="chip chip-home">home</span>' : ""}
        </div>
        <div class="bay-actions">${bayControls(status, e)}</div>
        <div class="bay-meta">
          ${describeRequests(e)}
          ${e.idleSeconds !== null ? `<span>idle ${e.idleSeconds}s</span>` : ""}
          <span class="mono">${escapeHtml(e.unit)}</span>
        </div>
        ${e.lastError ? `<div class="bay-fault mono">${escapeHtml(e.lastError)}</div>` : ""}
      </div>`;
    })
    .join("");
}

type EngineRow = ReturnType<Scheduler["status"]>["engines"][number];

/**
 * The requests an engine is holding, named and aged.
 *
 * "1 request in flight" is the symptom of an engine that will not swap, and it is
 * not enough to act on. The name the client sent, the model it resolved to, the
 * loader's own request id and the age together let a person decide which request
 * to end and how, and the id matches the one on that request's log line.
 */
function describeRequests(e: EngineRow): string {
  if (!e.requests.length) return "";
  // The names come from clients, so the list is capped. The count above stays
  // exact; only the detail is trimmed.
  const shown = e.requests.slice(0, 8);
  const items = shown
    .map((r) => {
      const label = r.requested === r.model ? r.model : `${r.requested} \u2192 ${r.model}`;
      return `<span class="mono" title="request ${escapeHtml(r.id)}">${escapeHtml(label)} for ${humanDuration(r.seconds)}</span>`;
    })
    .join("");
  const hidden = e.requests.length - shown.length;
  const more = hidden > 0 ? `<span>${hidden} more</span>` : "";
  return `<span>${e.requests.length} request${e.requests.length === 1 ? "" : "s"} in flight</span>${items}${more}`;
}

/** An age a person can read quickly. A request held for an hour is not "3600s". */
function humanDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/**
 * Controls for one engine, as plain forms.
 *
 * A form needs no script. The page already uses script for the same actions, and
 * that is kept because it is quicker, but a form works when script is blocked or
 * has failed, and "stop this engine" is the action a person most needs when the
 * page is not behaving.
 *
 * Unload is offered only for an engine that can release its model and keep the
 * process up. Stop is offered for the engine that is running. Start is offered for
 * one that is not, and only when nothing else is running: one engine at a time
 * holds the memory.
 */
function bayControls(
  status: ReturnType<Scheduler["status"]>,
  e: ReturnType<Scheduler["status"]>["engines"][number],
): string {
  const forms: string[] = [];
  if (status.resident === e.name) {
    if (e.supportsUnload) {
      forms.push(`<form method="post" action="/loader/unload"><button type="submit">Unload model</button></form>`);
    }
    forms.push(`<form method="post" action="/loader/stop"><button type="submit">Stop engine</button></form>`);
  } else if (!status.resident && (e.state === "stopped" || e.state === "failed")) {
    forms.push(
      `<form method="post" action="/loader/start"><input type="hidden" name="engine" value="${escapeHtml(e.name)}">`
        + `<button type="submit">Start engine</button></form>`,
    );
  }
  return forms.join("");
}

function modelTable(scheduler: Scheduler): string {
  const status = scheduler.status();
  const rows = status.models
    .map(
      (m) => `
      <tr>
        <td class="mono strong">${escapeHtml(m.id)}</td>
        <td class="mono dim">${escapeHtml(m.engine)}</td>
        <td><span class="dot dot-${escapeHtml(m.state)}"></span>${escapeHtml(m.state)}</td>
        <td class="mono dim">${m.contextLength ? m.contextLength.toLocaleString("en-US") : "—"}</td>
        <td><button class="btn" data-warm="${escapeHtml(m.id)}">Warm this model</button></td>
      </tr>`,
    )
    .join("");
  const aliases = Object.entries(status.aliases)
    .map(([a, t]) => `<code>${escapeHtml(a)}</code> → <span class="mono">${escapeHtml(t)}</span>`)
    .join(" · ");
  return `
    <table>
      <thead><tr><th>Model</th><th>Engine</th><th>State</th><th>Context</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${aliases ? `<p class="aliases">Aliases: ${aliases}</p>` : ""}`;
}

function eventLog(events: EventEntry[]): string {
  if (events.length === 0) return `<p class="dim">Nothing has happened yet.</p>`;
  return `<ol class="log">${events
    .slice(0, 25)
    .map(
      (e) =>
        `<li class="log-${escapeHtml(e.level)}"><span class="mono dim">${ago(e.at)}</span> ${escapeHtml(e.message)}</li>`,
    )
    .join("")}</ol>`;
}

/**
 * One bar. `usedMb` of `totalMb` is filled, because a bar that fills as pressure
 * rises answers the question being asked: is there room for the next model.
 *
 * `tone` reuses the page's existing colour meanings: amber is the state already
 * used for "this machine is held", teal for the state that is free to use. The
 * two pools need telling apart at a glance, and colour does that without a legend.
 *
 * A figure that is missing produces no bar. A bar drawn from a wrong denominator
 * reads as a measurement.
 */
function rail(label: string, usedMb: number, totalMb: number, tone: "gpu" | "system"): string {
  const pct = totalMb > 0 ? Math.min(100, (usedMb / totalMb) * 100) : 0;
  const gb = (mb: number) => (mb / 1024).toFixed(1);
  const reading = `${gb(usedMb)} of ${gb(totalMb)} GB used`;
  // The bar is the only place the proportion appears, so it carries its own text
  // equivalent rather than relying on the fill and its colour.
  return `<div class="rail">
    <div class="rail-label"><span>${escapeHtml(label)}</span>
      <span class="mono">${reading}</span></div>
    <div class="rail-track" role="img" aria-label="${escapeHtml(label)}: ${reading}">
      <div class="rail-fill rail-${tone}" style="width:${pct.toFixed(1)}%"></div></div>
  </div>`;
}

function memorySection(system: MemSnapshot | null, gpu: GpuMemory | null): string {
  const rails: string[] = [];
  // GPU first: on this machine VRAM is what a model is short of, and it is the
  // figure that explains a failed load when system memory looks comfortable.
  if (gpu) {
    const named = gpu.cards.length > 1 ? `GPU memory (${gpu.cards.length} cards)` : "GPU memory";
    rails.push(rail(named, gpu.usedMb, gpu.totalMb, "gpu"));
  }
  if (system) {
    rails.push(rail("System memory", system.totalMb - system.availableMb, system.totalMb, "system"));
  }
  if (rails.length === 0) return "";
  return `<h2>Memory</h2>
  <div class="rails">${rails.join("\n  ")}</div>`;
}

export function statusPage(
  scheduler: Scheduler,
  events: EventEntry[],
  system: MemSnapshot | null = null,
  gpu: GpuMemory | null = null,
): string {
  const status = scheduler.status();
  const residentName = status.resident;

  // The lead is the machine's real headline: is the hardware held, and is there
  // room for anything else.
  const headline = residentName
    ? `${escapeHtml(residentName)} is holding the hardware`
    : "Nothing is loaded. The GPUs are free.";
  // An empty machine has two different reasons, and they need different answers.
  // One is normal: nothing has been asked for. The other is a stop someone chose,
  // and reading it as a fault would send the operator to look for a problem that
  // is not there.
  const subline = residentName
    ? "Another engine's models are available. Requesting one stops this engine first."
    : status.homeStopRequested
      ? `Nothing is loaded. ${escapeHtml(status.homeEngine ?? "The home engine")} is stopped because you stopped it, and it stays stopped until you start it or a model on it is requested.`
      : "A request for any model below starts its engine. A large model takes minutes to load.";

  // Both bars fill with use. The old bar filled with free space against a
  // hardcoded 64 GB, which read as a measurement on any other machine.
  const memoryBlock = memorySection(system, gpu);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/loader/icon.svg" type="image/svg+xml">
<title>llm-loader · engine bay</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root{
    --panel:${palette.panel}; --raise:#252A31; --rule:${palette.rule};
    --ink:#EDEAE3; --dim:#8A93A0;
    --amber:${palette.amber}; --teal:#4FB3A9; --red:#D45B4C;
    --display:"Archivo Black","Helvetica Neue",system-ui,sans-serif;
    --sans:"IBM Plex Sans","Helvetica Neue",system-ui,sans-serif;
    --mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--panel);color:var(--ink);font-family:var(--sans);line-height:1.5}
  .wrap{max-width:1080px;margin:0 auto;padding:2rem 1.25rem 4rem}

  header{border-bottom:2px solid var(--rule);padding-bottom:1rem;margin-bottom:2rem}
  .eyebrow{font-family:var(--mono);font-size:.72rem;letter-spacing:.18em;text-transform:uppercase;color:var(--dim)}
  h1{font-family:var(--display);font-size:clamp(1.7rem,4.6vw,3.1rem);line-height:1.05;margin:.35rem 0 .5rem;letter-spacing:-.01em}
  .subline{color:var(--dim);max-width:62ch;margin:0;font-size:.94rem}

  h2{font-family:var(--mono);font-size:.72rem;letter-spacing:.18em;text-transform:uppercase;
     color:var(--dim);font-weight:500;margin:2.5rem 0 .75rem}

  /* Signature: the bays. Hatched fill = occupied, as on an engineering drawing. */
  .bays{display:grid;gap:.5rem}
  .bay{display:grid;grid-template-columns:1fr auto;gap:.25rem 1rem;padding:.85rem 1rem;
       border:1px solid var(--rule);background:var(--raise);position:relative}
  .bay::before{content:"";position:absolute;inset:0;pointer-events:none;opacity:0;
       background:repeating-linear-gradient(135deg,transparent 0 9px,rgba(232,163,61,.13) 9px 11px);
       transition:opacity .25s}
  .bay.is-occupied::before{opacity:1}
  .bay.is-occupied{border-color:var(--amber)}
  .bay.is-fault{border-color:var(--red)}
  .bay-id{display:flex;flex-direction:column;min-width:0}
  .bay-name{font-family:var(--display);font-size:1.15rem;letter-spacing:-.005em}
  .bay-sub{font-family:var(--mono);font-size:.74rem;color:var(--dim)}
  .bay-state{display:flex;gap:.4rem;align-items:flex-start}
  .bay-actions{display:flex;gap:.4rem;align-items:flex-start}
  .bay-actions form{display:inline}
  .bay-meta{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:.9rem;font-size:.8rem;color:var(--dim)}
  .bay-fault{grid-column:1/-1;color:var(--red);font-size:.78rem;white-space:pre-wrap;
             border-left:2px solid var(--red);padding-left:.6rem;margin-top:.3rem}

  .chip{font-family:var(--mono);font-size:.68rem;letter-spacing:.12em;text-transform:uppercase;
        padding:.25rem .5rem;border:1px solid var(--rule);color:var(--dim)}
  .chip-ready,.chip-starting{color:var(--amber);border-color:var(--amber)}
  .chip-failed{color:var(--red);border-color:var(--red)}
  .chip-home{color:var(--teal);border-color:var(--teal)}

  .rails{display:grid;gap:1rem}
  .rail-label{display:flex;justify-content:space-between;font-family:var(--mono);
              font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
  .rail-track{height:10px;border:1px solid var(--rule);background:var(--raise);margin-top:.35rem}
  .rail-fill{height:100%}
  .rail-gpu{background:repeating-linear-gradient(135deg,var(--amber) 0 9px,transparent 9px 11px)}
  .rail-system{background:repeating-linear-gradient(90deg,var(--teal) 0 3px,transparent 3px 6px)}

  table{width:100%;border-collapse:collapse;font-size:.9rem}
  th{text-align:left;font-family:var(--mono);font-size:.68rem;letter-spacing:.14em;text-transform:uppercase;
     color:var(--dim);font-weight:500;padding:.4rem .6rem;border-bottom:1px solid var(--rule)}
  td{padding:.6rem;border-bottom:1px solid rgba(57,65,75,.5);vertical-align:middle}
  .mono{font-family:var(--mono)} .strong{font-weight:500} .dim{color:var(--dim)}
  .dot{display:inline-block;width:7px;height:7px;margin-right:.5rem;border-radius:50%;background:var(--dim)}
  .dot-ready{background:var(--amber)} .dot-loading,.dot-starting{background:var(--teal)}
  .dot-failed{background:var(--red)}
  .aliases{font-size:.8rem;color:var(--dim)} code{font-family:var(--mono);color:var(--ink)}

  .btn{font-family:var(--mono);font-size:.72rem;letter-spacing:.06em;background:transparent;
       color:var(--ink);border:1px solid var(--rule);padding:.4rem .7rem;cursor:pointer}
  .btn:hover{border-color:var(--amber);color:var(--amber)}
  .btn:focus-visible{outline:2px solid var(--teal);outline-offset:2px}
  .btn-danger:hover{border-color:var(--red);color:var(--red)}
  .actions{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem}

  .log{list-style:none;margin:0;padding:0;font-size:.84rem}
  .log li{padding:.3rem 0;border-bottom:1px solid rgba(57,65,75,.4)}
  .log-warn{color:var(--amber)} .log-error{color:var(--red)}

  .live{display:inline-flex;align-items:center;gap:.45rem;font-family:var(--mono);
        font-size:.7rem;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
  .live::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--teal);animation:pulse 2s infinite}
  @keyframes pulse{50%{opacity:.25}}
  @media (prefers-reduced-motion:reduce){.live::before{animation:none}.bay::before{transition:none}}
  @media (max-width:640px){.bay{grid-template-columns:1fr}.bay-state{margin-top:.4rem}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="eyebrow">llm-loader · engine bay · <span class="live">live</span></div>
    <h1>${headline}</h1>
    <p class="subline">${subline}</p>
  </header>

  <h2>Engine bays</h2>
  <div class="bays">${bayBoard(scheduler)}</div>
  ${memoryBlock}
  <div class="actions">
    <button class="btn btn-danger" id="evict">Release the engine</button>
    <button class="btn" id="reload">Refresh</button>
    ${residentName
      ? `<a class="btn" href="/">Open ${escapeHtml(residentName)}'s dashboard</a>`
      : ""}
  </div>

  <h2>Models</h2>
  ${modelTable(scheduler)}

  <h2>Recent decisions</h2>
  ${eventLog(events)}

  <h2>API</h2>
  <p class="dim mono" style="font-size:.8rem">
    OpenAI-compatible base URL: <code>/v1</code> (this host) ·
    state: <code>/loader/state</code> · events: <code>/loader/events</code> ·
    this page: <code>/loader/status</code>
  </p>
</div>
<script>
const post = async (path, body) => {
  const r = await fetch(path, { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify(body||{}) });
  if (!r.ok) { const t = await r.text(); alert(t); }
  setTimeout(() => location.reload(), 400);
};
document.getElementById("evict").onclick = () => post("/loader/evict", {});
document.getElementById("reload").onclick = () => location.reload();
document.querySelectorAll("[data-warm]").forEach(b => { b.onclick = () => post("/loader/switch", { model: b.dataset.warm }); });
setTimeout(() => location.reload(), 15000);
</script>
</body>
</html>`;
}
