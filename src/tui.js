// Full-screen terminal UI for Farm Harness — zero dependencies, raw ANSI
// rendering on the alternate screen buffer. Same agent loop and tools as
// the headless CLI; the TUI adds streaming output, a live tool-call feed,
// a scrollable transcript, and slash commands that skip the model.

import { runAgent } from "./agent.js";
import { buildToolRegistry } from "./tools.js";
import { geocode, weatherForecast, frostDates } from "./tools/weather.js";
import { moonPhase } from "./tools/almanac.js";
import { soilProfile } from "./tools/soil.js";
import { journalPath, listEntries, journalSummary } from "./journal-store.js";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;
const BOLD = `${ESC}[1m`;
const DIM = `${ESC}[2m`;
const GREEN = `${ESC}[32m`;
const CYAN = `${ESC}[36m`;
const RED = `${ESC}[31m`;
const YELLOW = `${ESC}[33m`;

export function parseSlashCommand(line) {
  const m = String(line).trim().match(/^\/(\S+)(?:\s+(.*))?$/);
  if (!m) return null;
  return { name: m[1].toLowerCase(), args: (m[2] || "").trim() };
}

/** Word-wrap text to `width` columns. */
export function wrapText(text, width) {
  const lines = [];
  for (const para of String(text).split("\n")) {
    if (!para.trim()) { lines.push(""); continue; }
    let cur = "";
    for (const word of para.split(/\s+/)) {
      if (!cur) cur = word;
      else if (cur.length + 1 + word.length <= width) cur += " " + word;
      else { lines.push(cur); cur = word; }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function summarizeForecast(w) {
  const lines = [];
  if (w.current) {
    lines.push(`Now: ${w.current.temperature}${w.current.unit ?? ""}${w.current.description ? ` — ${w.current.description}` : ""}`);
  }
  for (const d of (w.daily || []).slice(0, 3)) {
    lines.push(
      `${d.date ?? ""}  high ${d.maxTemp ?? "?"}°  low ${d.minTemp ?? "?"}°${d.precipitationProbabilityPct != null ? `  rain ${d.precipitationProbabilityPct}%` : ""}${d.et0Mm != null ? `  ET₀ ${d.et0Mm} mm` : ""}`,
    );
  }
  return lines.join("\n");
}

export async function runTui({ client, cfg, input = process.stdin, output = process.stdout, journal = null }) {
  const jp = journal || journalPath();
  let model = client.model || "";
  if (!model) {
    try { model = await client.discoverModel(); } catch { model = "(model discovery failed)"; }
  }

  const state = {
    entries: [],          // { kind: "user" | "assistant" | "tool" | "system" | "error", text }
    draft: "",            // in-progress streamed assistant text
    input: "",
    cursor: 0,
    history: [],
    histIdx: -1,
    scroll: 0,            // lines scrolled up from the bottom
    busy: false,
    status: "",
    spinnerIdx: 0,
  };

  let finished = false;
  let redrawScheduled = false;
  let spinnerTimer = null;

  function pushEntry(kind, text) {
    state.entries.push({ kind, text });
    state.scroll = 0;
  }

  function render() {
    const cols = Math.max(20, output.columns || 80);
    const rows = Math.max(6, output.rows || 24);
    const viewportH = rows - 3; // header, input, status
    const lines = [];
    // Header
    lines.push(`${BOLD}${GREEN}🌱 Farm Harness${RESET} ${DIM}· model: ${model} · ${cfg.baseUrl}${RESET}`);
    // Transcript (word-wrapped)
    const rendered = [];
    for (const e of state.entries) {
      if (e.kind === "user") {
        const wrapped = wrapText(e.text, cols - 2);
        wrapped.forEach((l, i) => rendered.push(i === 0 ? `${BOLD}${GREEN}❯ ${RESET}${l}` : `  ${l}`));
      } else if (e.kind === "assistant") {
        for (const l of wrapText(e.text, cols - 2)) rendered.push(`  ${l}`);
      } else if (e.kind === "tool") {
        rendered.push(`${DIM}  ↳ ${e.text}${RESET}`);
      } else if (e.kind === "error") {
        rendered.push(`${RED}  ✗ ${e.text}${RESET}`);
      } else {
        rendered.push(`${DIM}  ${e.text}${RESET}`);
      }
    }
    if (state.draft) {
      for (const l of wrapText(state.draft, cols - 2)) rendered.push(`  ${l}`);
    }
    // Blank separator between multi-line user entries is handled by
    // rendering each entry's wrapped lines contiguously.
    const start = Math.max(0, rendered.length - viewportH - state.scroll);
    const end = Math.max(start, rendered.length - state.scroll);
    const view = rendered.slice(start, end);
    while (view.length < viewportH) view.push("");
    let frame = `${ESC}[H${ESC}[2J`;
    frame += lines[0] + "\n";
    frame += view.join("\n");
    frame += `\n${BOLD}${GREEN}farm>${RESET} ${state.input}`;
    if (state.busy) {
      const frameChar = SPINNER[state.spinnerIdx % SPINNER.length];
      frame += `\n${CYAN}${frameChar} ${state.status || "thinking…"}${RESET}`;
    } else {
      frame += `\n${DIM}ready · type a question, or /help for commands · Ctrl+C to exit${RESET}`;
    }
    output.write(frame);
    // Position cursor at the input line.
    const inputRow = rows - 1;
    const col = `farm> `.length + state.cursor + 1;
    output.write(`${ESC}[${inputRow};${Math.min(col, cols)}H`);
    if (!state.busy) output.write(`${ESC}[?25h`); else output.write(`${ESC}[?25l`);
  }

  function scheduleRender() {
    if (redrawScheduled) return;
    redrawScheduled = true;
    setTimeout(() => { redrawScheduled = false; render(); }, 30);
  }

  function setBusy(busy, status = "") {
    state.busy = busy;
    state.status = status;
    if (busy) {
      if (!spinnerTimer) {
        spinnerTimer = setInterval(() => { state.spinnerIdx++; render(); }, 90);
      }
    } else if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
      state.status = "";
    }
  }

  async function handleSlash({ name, args }) {
    const sys = (text) => pushEntry("system", text);
    switch (name) {
      case "help": {
        sys([
          "Commands:",
          "  /weather <place>   forecast for a place (Open-Meteo)",
          "  /frost <place>     hardiness zone + frost dates",
          "  /soil <place>      SSURGO soil profile",
          "  /moon [YYYY-MM-DD] moon phase (offline, astronomical)",
          "  /journal           journal summary + recent entries",
          "  /tools             list the farm tools",
          "  /doctor            check model endpoint + live sources",
          "  /model             show model + endpoint",
          "  /clear             clear the transcript",
          "  /exit, /quit       leave the TUI",
          "Anything else is sent to the model as a question.",
        ].join("\n"));
        break;
      }
      case "tools": {
        sys(buildToolRegistry().list.map((t) => `${t.name} — ${t.description}`).join("\n"));
        break;
      }
      case "model": {
        sys(`model: ${model}\nendpoint: ${cfg.baseUrl}`);
        break;
      }
      case "clear": {
        state.entries = [];
        state.draft = "";
        break;
      }
      case "exit": case "quit": case "q": {
        exit();
        return;
      }
      case "moon": {
        try {
          const r = moonPhase(args || null);
          sys(`Moon phase ${r.date}: ${r.phase} (age ${r.moonAgeDays} days, ${r.illuminationPct}% illuminated)\n${r.note}`);
        } catch (err) { pushEntry("error", err.message); }
        break;
      }
      case "weather": case "frost": case "soil": {
        if (!args) { pushEntry("error", `Usage: /${name} <place>, e.g. /${name} Huber Heights, Ohio`); break; }
        try {
          const g = await geocode(args);
          const first = g.results?.[0];
          if (!first) { pushEntry("error", `No place found for "${args}"`); break; }
          if (name === "weather") {
            const w = await weatherForecast(first.latitude, first.longitude, { days: 3 });
            sys(`Weather — ${first.name || args} (${w.source})\n${summarizeForecast(w)}`);
          } else if (name === "frost") {
            const z = await frostDates(first.latitude, first.longitude);
            if (z.zone) sys(`Zone ${z.zone.zone} — ${first.name || args}\n${JSON.stringify(z.frostDates ?? z, null, 1).slice(0, 600)}`);
            else sys(z.warning || "Zone lookup failed.");
          } else {
            const s = await soilProfile(first.latitude, first.longitude);
            sys(s.ok ? `Soil — ${first.name || args}\n${JSON.stringify(s, null, 1).slice(0, 800)}` : `Soil lookup failed: ${s.error}`);
          }
        } catch (err) { pushEntry("error", err.message); }
        break;
      }
      case "journal": {
        try {
          const summary = journalSummary(jp);
          const recent = listEntries(jp, { limit: 5 });
          sys(`Journal: ${JSON.stringify(summary).slice(0, 300)}\nRecent:\n${recent.map((e) => `• ${e.date} [${e.type}] ${e.title}${e.plot ? ` — ${e.plot}` : ""}`).join("\n") || "(empty)"}`);
        } catch (err) { pushEntry("error", err.message); }
        break;
      }
      case "doctor": {
        try {
          await client.ping();
          sys("doctor: LLM endpoint reachable ✓");
        } catch (err) { pushEntry("error", `doctor: LLM endpoint unreachable — ${err.message}`); }
        break;
      }
      default:
        pushEntry("error", `Unknown command /${name}. Try /help.`);
    }
  }

  async function submit(line) {
    const prompt = line.trim();
    if (!prompt) return;
    pushEntry("user", prompt);
    const slash = parseSlashCommand(prompt);
    if (slash) {
      setBusy(true, `/${slash.name}…`);
      try { await handleSlash(slash); } catch (err) { pushEntry("error", err.message); }
      setBusy(false);
      render();
      return;
    }
    state.history.push(prompt);
    setBusy(true, "thinking…");
    const history = [];
    for (const e of state.entries) {
      if (e.kind === "user") history.push({ role: "user", content: e.text });
      else if (e.kind === "assistant") history.push({ role: "assistant", content: e.text });
    }
    // Drop the just-added user entry from history — runAgent appends it.
    history.pop();
    state.draft = "";
    try {
      const result = await runAgent({
        client,
        prompt,
        history,
        maxSteps: cfg.maxSteps,
        onEvent: (ev) => {
          if (ev.type === "token") { state.draft += ev.text; scheduleRender(); }
          else if (ev.type === "tool_call") {
            state.status = `running ${ev.name}…`;
            pushEntry("tool", `${ev.name} …`);
            render();
          } else if (ev.type === "tool_result") {
            const last = [...state.entries].reverse().find((e) => e.kind === "tool" && e.text.startsWith(`${ev.name} `));
            if (last) last.text = `${ev.name} ${ev.result?.ok === false ? "✗ " + (ev.result.error || "failed") : "✓"}`;
            render();
          }
        },
      });
      state.draft = "";
      pushEntry("assistant", result.answer);
    } catch (err) {
      state.draft = "";
      pushEntry("error", err.message);
    }
    setBusy(false);
    render();
  }

  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });

  function cleanup() {
    output.removeListener("resize", onResize);
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    resolveDone();
  }

  function exit() {
    if (finished) return;
    finished = true;
    if (spinnerTimer) clearInterval(spinnerTimer);
    if (input.isRaw) input.setRawMode(false);
    input.removeAllListeners("data");
    input.pause();
    output.write(`${ESC}[?25h${ESC}[?1049l`);
    output.write("Goodbye. 🌱\n");
    cleanup();
  }

  function historyUp() {
    if (state.history.length && state.histIdx < state.history.length - 1) {
      state.histIdx++;
      state.input = state.history[state.history.length - 1 - state.histIdx];
      state.cursor = state.input.length;
      render();
    }
  }
  function historyDown() {
    if (state.histIdx > 0) {
      state.histIdx--;
      state.input = state.history[state.history.length - 1 - state.histIdx];
      state.cursor = state.input.length;
      render();
    } else if (state.histIdx === 0) {
      state.histIdx = -1;
      state.input = "";
      state.cursor = 0;
      render();
    }
  }

  function onKey(data) {
    if (finished) return;
    // Tokenize the chunk: escape sequences (ESC + [ + params + final byte),
    // single control characters, and runs of printable characters.
    const str = data.toString();
    let i = 0;
    while (i < str.length) {
      if (str[i] === ESC) {
        const m = str.slice(i).match(/^\x1b\[[0-9;]*([A-Za-z~])/);
        if (!m) { i++; continue; }
        if (m[1] === "A") historyUp();
        else if (m[1] === "B") historyDown();
        else if (str.slice(i).includes("[5~")) { state.scroll = Math.min(state.scroll + 5, Math.max(0, state.entries.length)); render(); }
        else if (str.slice(i).includes("[6~")) { state.scroll = Math.max(0, state.scroll - 5); render(); }
        i += m[0].length;
        continue;
      }
      const ch = str[i];
      if (ch === "\x03" || ch === "\x04") { exit(); return; } // Ctrl+C / Ctrl+D
      if (ch === "\x0c") { state.entries = []; state.draft = ""; state.scroll = 0; render(); i++; continue; } // Ctrl+L
      if (ch === "\x15") { state.input = ""; state.cursor = 0; render(); i++; continue; } // Ctrl+U
      if (ch === "\r" || ch === "\n") {
        if (!state.busy) {
          const line = state.input;
          state.input = "";
          state.cursor = 0;
          state.histIdx = -1;
          submit(line);
        }
        i++;
        continue;
      }
      if (ch === "\x7f" || ch === "\x08") { // backspace
        if (state.cursor > 0) {
          state.input = state.input.slice(0, state.cursor - 1) + state.input.slice(state.cursor);
          state.cursor--;
          render();
        }
        i++;
        continue;
      }
      if (ch >= " " && ch !== "\x7f") {
        state.input = state.input.slice(0, state.cursor) + ch + state.input.slice(state.cursor);
        state.cursor++;
      }
      i++;
    }
    if (state.input) render();
  }

  // Take over input first; if raw mode is unavailable (some consoles,
  // redirected stdin), bail before touching the screen so the caller
  // can fall back to the readline REPL.
  if (typeof input.setRawMode !== "function") throw new Error("raw mode unsupported by this input stream");
  input.setRawMode(true);
  input.resume();
  output.write(`${ESC}[?1049h${ESC}[?25l`);
  input.on("data", onKey);
  const onResize = () => render();
  output.on("resize", onResize);
  const onSig = () => exit();
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  pushEntry("system", `Farm Harness · model: ${model} · ${buildToolRegistry().list.length} farm tools · /help for commands`);
  render();
  await donePromise;
}
