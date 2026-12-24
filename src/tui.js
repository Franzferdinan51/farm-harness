// Full-screen terminal UI for Farm Harness — zero dependencies, raw ANSI
// rendering on the alternate screen buffer. Same agent loop and tools as
// the headless CLI. Features: a real line editor (cursor movement, word
// delete, kill/yank, multiline input, paste), history, Tab completion,
// mouse wheel + PageUp/PageDown scrolling, markdown-lite assistant text,
// live tool-call feed with timings, token/usage status line, cancel with
// Ctrl+C, and slash commands shared with the plain REPL.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { runAgent } from "./agent.js";
import { buildSystemPrompt } from "./prompts.js";
import { buildToolRegistry } from "./tools.js";
import { journalPath, journalSummary } from "./journal-store.js";
import {
  wrapText as textWrap,
  wrapPreserve,
  displayWidth,
  fitLine,
  sanitizeText,
  sanitizeInput,
  truncateAnsi,
} from "./text.js";
import { createTheme, colorEnabled } from "./theme.js";
import { createSessionUsage, createUsage, mergeUsage, formatDuration, formatTokens, formatUsage } from "./usage.js";
import { parseSlashCommand as parseSlash, commandCompletions, runSlashCommand, helpText } from "./commands.js";
const parseSlashCommandForSubmit = (line) => parseSlash(line);
import { VERSION } from "./version.js";
import {
  extractImageRefs,
  mergeAttachments,
  buildUserContent,
  attachmentLabels,
  imageErrorHint,
  DEFAULT_IMAGE_PROMPT,
} from "./images.js";
import { readClipboardImage } from "./clipboard.js";

const ESC = "\x1b";
const RESET = `${ESC}[0m`;

// Re-exported for tests and callers that imported them from tui.js.
export const parseSlashCommand = parseSlash;
export function wrapText(text, width) {
  return textWrap(text, width);
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// ─────────────────────────── key parsing ───────────────────────────

/**
 * Turn one stdin chunk into semantic key events. Handles:
 *  - SGR mouse wheel (`ESC [ < 64 ; x ; y M`)
 *  - bracketed paste (`ESC [ 200 ~ ... ESC [ 201 ~`)
 *  - CSI arrows / Home / End / Delete / PgUp / PgDn
 *  - Alt+Enter as newline, Alt+B/Alt+F as word jumps
 *  - Ctrl keys: C D L A E U K W
 */
export function parseKeys(chunk) {
  const s = String(chunk ?? "");
  const keys = [];
  let i = 0;
  while (i < s.length) {
    const code = s.codePointAt(i);
    const ch = String.fromCodePoint(code);
    if (code === 0x1b) {
      const rest = s.slice(i);
      let m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
      if (m) {
        keys.push({ name: "mouse", button: Number(m[1]), x: Number(m[2]), y: Number(m[3]), release: m[4] === "m" });
        i += m[0].length;
        continue;
      }
      if (rest.startsWith("\x1b[200~")) {
        const end = s.indexOf("\x1b[201~", i + 6);
        if (end !== -1) {
          keys.push({ name: "paste", text: s.slice(i + 6, end) });
          i = end + 6;
        } else {
          keys.push({ name: "paste", text: s.slice(i + 6) });
          i = s.length;
        }
        continue;
      }
      m = /^\x1b\[([0-9;]*)([A-Za-z~])/.exec(rest);
      if (m) {
        const params = m[1].split(";").map((v) => Number(v) || 0);
        const final = m[2];
        if (final === "A") keys.push({ name: "up" });
        else if (final === "B") keys.push({ name: "down" });
        else if (final === "C") keys.push({ name: "right" });
        else if (final === "D") keys.push({ name: "left" });
        else if (final === "H") keys.push({ name: "home" });
        else if (final === "F") keys.push({ name: "end" });
        else if (final === "~") {
          const n = params[0];
          if (n === 1 || n === 7) keys.push({ name: "home" });
          else if (n === 4 || n === 8) keys.push({ name: "end" });
          else if (n === 3) keys.push({ name: "delete" });
          else if (n === 5) keys.push({ name: "pageup" });
          else if (n === 6) keys.push({ name: "pagedown" });
          else keys.push({ name: "unknown" });
        } else keys.push({ name: "unknown" });
        i += m[0].length;
        continue;
      }
      const nxt = rest[1];
      if (nxt === "b" || nxt === "B") { keys.push({ name: "word-left" }); i += 2; continue; }
      if (nxt === "f" || nxt === "F") { keys.push({ name: "word-right" }); i += 2; continue; }
      if (nxt === "\r" || nxt === "\n") { keys.push({ name: "newline" }); i += 2; continue; }
      keys.push({ name: "escape" });
      i += 1;
      continue;
    }
    if (ch === "\r") { keys.push({ name: "enter" }); i += 1; continue; }
    if (ch === "\n") { keys.push({ name: "newline" }); i += 1; continue; }
    if (ch === "\x03") { keys.push({ name: "ctrl-c" }); i += 1; continue; }
    if (ch === "\x04") { keys.push({ name: "ctrl-d" }); i += 1; continue; }
    if (ch === "\x0c") { keys.push({ name: "ctrl-l" }); i += 1; continue; }
    if (ch === "\x01") { keys.push({ name: "home" }); i += 1; continue; }
    if (ch === "\x05") { keys.push({ name: "end" }); i += 1; continue; }
    if (ch === "\x15") { keys.push({ name: "kill-to-start" }); i += 1; continue; }
    if (ch === "\x0b") { keys.push({ name: "kill-to-end" }); i += 1; continue; }
    if (ch === "\x17") { keys.push({ name: "kill-word" }); i += 1; continue; }
    if (ch === "\x7f" || ch === "\x08") { keys.push({ name: "backspace" }); i += 1; continue; }
    if (ch === "\t") { keys.push({ name: "tab" }); i += 1; continue; }
    if (code < 0x20) { i += 1; continue; }
    keys.push({ name: "char", ch });
    i += ch.length;
  }
  return keys;
}

// ─────────────────────────── line editor ───────────────────────────

/** Index of the code point before `i` (handles surrogate pairs). */
function prevIndex(str, i) {
  if (i <= 0) return 0;
  const c = str.charCodeAt(i - 1);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) {
    const p = str.charCodeAt(i - 2);
    if (p >= 0xd800 && p <= 0xdbff) return i - 2;
  }
  return i - 1;
}

/** Index of the code point after `i`. */
function nextIndex(str, i) {
  if (i >= str.length) return str.length;
  const c = str.charCodeAt(i);
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) return i + 2;
  return i + 1;
}

const isWordChar = (ch) => /[A-Za-z0-9_\-./:]/.test(ch || "");

function lineBounds(str, cursor) {
  const start = str.lastIndexOf("\n", cursor - 1) + 1;
  let end = str.indexOf("\n", cursor);
  if (end === -1) end = str.length;
  return { start, end };
}

/**
 * Pure line-editor reducer. Returns a new { input, cursor, handled }.
 * Supported keys: char, paste, left, right, home, end, backspace, delete,
 * kill-to-start, kill-to-end, kill-word, word-left, word-right, newline.
 */
export function editLine(input, cursor, key) {
  const s = String(input ?? "");
  const c = Math.max(0, Math.min(Number(cursor) || 0, s.length));
  const out = (ni, nc) => ({ input: ni, cursor: Math.max(0, Math.min(nc, ni.length)), handled: true });
  switch (key.name) {
    case "char":
      return out(s.slice(0, c) + key.ch + s.slice(c), c + key.ch.length);
    case "paste": {
      const text = sanitizeInput(key.text).slice(0, 20000);
      return out(s.slice(0, c) + text + s.slice(c), c + text.length);
    }
    case "newline":
      return out(s.slice(0, c) + "\n" + s.slice(c), c + 1);
    case "left": {
      if (c === 0) return out(s, c);
      return out(s, prevIndex(s, c));
    }
    case "right": {
      if (c >= s.length) return out(s, c);
      return out(s, nextIndex(s, c));
    }
    case "home": {
      const { start } = lineBounds(s, c);
      return out(s, start);
    }
    case "end": {
      const { end } = lineBounds(s, c);
      return out(s, end);
    }
    case "backspace": {
      if (c === 0) return out(s, c);
      const p = prevIndex(s, c);
      return out(s.slice(0, p) + s.slice(c), p);
    }
    case "delete": {
      if (c >= s.length) return out(s, c);
      const n = nextIndex(s, c);
      return out(s.slice(0, c) + s.slice(n), c);
    }
    case "kill-to-start": {
      const { start } = lineBounds(s, c);
      return out(s.slice(0, start) + s.slice(c), start);
    }
    case "kill-to-end": {
      const { end } = lineBounds(s, c);
      return out(s.slice(0, c) + s.slice(end), c);
    }
    case "kill-word": {
      let p = c;
      while (p > 0 && /\s/.test(s[p - 1])) p = prevIndex(s, p);
      while (p > 0 && isWordChar(s[p - 1])) p = prevIndex(s, p);
      return out(s.slice(0, p) + s.slice(c), p);
    }
    case "word-left": {
      let p = c;
      while (p > 0 && /\s/.test(s[p - 1])) p = prevIndex(s, p);
      while (p > 0 && isWordChar(s[p - 1])) p = prevIndex(s, p);
      return out(s, p);
    }
    case "word-right": {
      let p = c;
      while (p < s.length && /\s/.test(s[p])) p = nextIndex(s, p);
      while (p < s.length && !/\s/.test(s[p])) p = nextIndex(s, p);
      return out(s, p);
    }
    default:
      return { input: s, cursor: c, handled: false };
  }
}

/**
 * Lay a (possibly multiline) input string out into wrapped visual lines for
 * an input box `width` columns wide (the prompt prefix is drawn separately,
 * so callers pass cols - 2). Returns segments with the offsets they cover,
 * the cursor's visual line/column, and the window start that keeps the
 * cursor visible inside `maxLines`.
 */
export function layoutInput(input, cursor, width, maxLines = 4) {
  const s = String(input ?? "");
  const maxW = Math.max(4, Math.floor(width) || 1);
  const cur = Math.max(0, Math.min(Number(cursor) || 0, s.length));
  const segs = [];
  let offset = 0;
  for (const logical of s.split("\n")) {
    const lineStart = offset;
    const lineEnd = offset + logical.length;
    if (logical.length === 0) {
      segs.push({ text: "", start: lineStart, end: lineEnd });
    } else {
      let segStart = lineStart;
      let segText = "";
      let segW = 0;
      let i = 0;
      while (i < logical.length) {
        const ch = String.fromCodePoint(logical.codePointAt(i));
        const cw = displayWidth(ch);
        if (segW + cw > maxW && segText.length) {
          segs.push({ text: segText, start: segStart, end: lineStart + i });
          segStart = lineStart + i;
          segText = "";
          segW = 0;
        }
        segText += ch;
        segW += cw;
        i += ch.length;
      }
      segs.push({ text: segText, start: segStart, end: lineEnd });
    }
    offset = lineEnd + 1; // skip "\n"
  }
  let cursorLine = segs.length - 1;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    // Cursor at a segment boundary belongs to the earlier segment's end
    // (shell-style wrap) — the first containing segment wins.
    if (cur >= seg.start && cur <= seg.end) {
      cursorLine = i;
      break;
    }
  }
  const cursorSeg = segs[cursorLine] || segs[0];
  const cursorCol = displayWidth(s.slice(cursorSeg.start, Math.min(cur, cursorSeg.end)));
  const limit = Math.max(1, maxLines);
  let windowStart = Math.max(0, cursorLine - limit + 1);
  windowStart = Math.min(windowStart, Math.max(0, segs.length - limit));
  return {
    lines: segs.map((x) => x.text),
    segs,
    cursorLine,
    cursorCol,
    windowStart,
    total: segs.length,
  };
}

// ─────────────────────────── markdown-lite ───────────────────────────

function inlineStyle(text, theme) {
  const parts = String(text).split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
        return theme.cyan(part.slice(1, -1));
      }
      let s = part.replace(/\*\*([^*]+)\*\*/g, (_, t) => theme.bold(t));
      s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, (_, pre, t) => pre + theme.italic(t));
      return s;
    })
    .join("");
}

/**
 * Render assistant markdown-lite into display lines wrapped to `width`.
 * Handles: fenced code blocks, # headings, bullets, numbered lists,
 * blockquotes, horizontal rules, **bold**, *italic*, `inline code`.
 */
export function renderAssistant(text, width, theme) {
  const src = sanitizeText(text || "");
  const lines = [];
  const w = Math.max(8, width);
  let inFence = false;
  for (const raw of src.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      for (const part of textWrap(line || " ", w - 4)) lines.push(`  ${theme.dim("│")} ${theme.cyan(part)}`);
      continue;
    }
    if (!line.trim()) {
      lines.push("");
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      lines.push(`  ${theme.dim("─".repeat(Math.min(w, 40)))}`);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const t = inlineStyle(heading[2].replace(/\s+#+\s*$/, ""), theme);
      const wrapped = textWrap(t, w);
      wrapped.forEach((part, i) => lines.push(i === 0 ? `  ${theme.paint(["bold", "brightGreen"], part)}` : `  ${part}`));
      continue;
    }
    const bullet = /^(\s*)[-*+•]\s+(.*)$/.exec(line);
    if (bullet) {
      const indent = "  " + " ".repeat(Math.min(4, bullet[1].length));
      const styled = inlineStyle(bullet[2], theme);
      const wrapped = textWrap(styled, w - indent.length - 2);
      wrapped.forEach((part, i) => lines.push(i === 0 ? `${indent}${theme.green("•")} ${part}` : `${indent}  ${part}`));
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line.trim());
    if (quote) {
      for (const part of textWrap(inlineStyle(quote[1], theme), w - 4)) lines.push(`  ${theme.dim("│")} ${theme.dim(part)}`);
      continue;
    }
    const styled = inlineStyle(line, theme);
    for (const part of textWrap(styled, w)) lines.push(`  ${part}`);
  }
  return lines;
}

// ─────────────────────────── persistence helpers ───────────────────────────

function stateDir() {
  return join(homedir(), ".farm-harness");
}

function defaultHistoryPath(env = process.env) {
  return env.FARM_HISTORY || join(stateDir(), "history.json");
}

function loadHistoryFile(path) {
  try {
    if (!existsSync(path)) return [];
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data) ? data.filter((x) => typeof x === "string").slice(-100) : [];
  } catch {
    return [];
  }
}

function saveHistoryFile(path, history) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(history.slice(-100), null, 1) + "\n");
  } catch {
    /* history is a nicety, never fatal */
  }
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  const parts = Object.entries(args)
    .slice(0, 3)
    .map(([k, v]) => {
      const val = typeof v === "string" ? v : JSON.stringify(v);
      return `${k}=${val.length > 24 ? val.slice(0, 21) + "…" : val}`;
    });
  return parts.length ? `(${parts.join(", ")})` : "";
}

// ─────────────────────────── the TUI ───────────────────────────

export async function runTui({
  client,
  cfg,
  input = process.stdin,
  output = process.stdout,
  journal = null,
  historyPath = null,
  color = null,
  initialImages = [],
}) {
  const jp = journal || journalPath();
  const theme = createTheme({ color: color === null ? colorEnabled(output) : color });
  const hpath = historyPath || defaultHistoryPath();

  let model = client.model || "";
  let modelError = "";
  if (!model) {
    try {
      model = await client.discoverModel();
    } catch (err) {
      model = "";
      modelError = err.message;
    }
  }

  let entrySeq = 0;
  const state = {
    entries: [],
    draft: "",
    input: "",
    cursor: 0,
    history: loadHistoryFile(hpath),
    histIdx: -1,
    histDraft: "",
    scroll: 0,
    busy: false,
    running: false,
    status: "",
    spinnerIdx: 0,
    step: 0,
    maxSteps: cfg.maxSteps || 8,
    turnUsage: createUsage(),
    turnStartedAt: 0,
    sessionUsage: createSessionUsage(),
    lastPrompt: null,
    lastImages: [],
    attachments: [],
    lastAnswer: "",
    lastTurn: null,
    abort: null,
    viewportH: 10,
    totalLines: 0,
    toolEntries: new Map(),
  };

  if (Array.isArray(initialImages) && initialImages.length) {
    const seed = mergeAttachments([], initialImages);
    state.attachments = seed.attachments;
  }

  let finished = false;
  let redrawScheduled = false;
  let redrawTimer = null;
  let spinnerTimer = null;
  let resolveDone;
  let toolCount = 0;
  try {
    toolCount = buildToolRegistry({ config: cfg }).list.length;
  } catch {
    toolCount = 0;
  }

  const donePromise = new Promise((r) => { resolveDone = r; });

  function nextId() {
    return `e${++entrySeq}`;
  }

  function pushEntry(kind, text, extra = {}) {
    const entry = { id: nextId(), kind, text: text == null ? "" : String(text), ...extra };
    state.entries.push(entry);
    return entry;
  }

  // ── rendering ──

  function terminalSize() {
    return {
      cols: Math.max(40, output.columns || 80),
      rows: Math.max(12, output.rows || 24),
    };
  }

  function transcriptLines(cols) {
    const width = cols - 2;
    const lines = [];
    for (const e of state.entries) {
      if (e.kind === "user") {
        const wrapped = textWrap(sanitizeText(e.text), width);
        wrapped.forEach((l, i) => lines.push(i === 0 ? `${theme.paint(["bold", "green"], "❯")} ${l}` : `  ${l}`));
        if (e.images?.length) {
          lines.push(`  ${theme.cyan(truncateAnsi(attachmentLabels(e.images), width))}`);
        }
      } else if (e.kind === "assistant") {
        lines.push(...renderAssistant(e.text, width, theme));
      } else if (e.kind === "tool") {
        const spin = SPINNER[state.spinnerIdx % SPINNER.length];
        const icon =
          e.status === "running"
            ? theme.cyan(spin)
            : e.status === "fail"
              ? theme.red("✗")
              : theme.green("✓");
        const args = e.args ? ` ${theme.dim(summarizeArgs(e.args))}` : "";
        const ms = e.ms != null ? theme.dim(` ${formatDuration(e.ms)}`) : "";
        let line = `  ${theme.dim("↳")} ${icon} ${theme.bold(sanitizeText(e.name))}${args}${ms}`;
        if (e.status === "fail" && e.error) line += theme.red(` — ${truncateAnsi(sanitizeText(e.error), 100)}`);
        lines.push(line);
      } else if (e.kind === "error") {
        for (const l of textWrap(theme.red(`✗ ${sanitizeText(e.text)}`), width)) lines.push(`  ${l}`);
      } else {
        // system / formatted command output: honour its own line structure
        for (const raw of sanitizeText(e.text).split("\n")) {
          if (!raw) { lines.push(""); continue; }
          for (const l of wrapPreserve(raw, width)) lines.push(`  ${l}`);
        }
      }
      lines.push("");
    }
    if (state.draft) {
      lines.push(...renderAssistant(state.draft, width, theme));
    }
    return lines;
  }

  function statusLine(cols) {
    const leftText = state.busy
      ? `${SPINNER[state.spinnerIdx % SPINNER.length]} ${state.status || "thinking…"}`
      : stateHint();
    let left = state.busy ? theme.cyan(leftText) : theme.dim(leftText);
    const rightBits = [];
    if (state.busy) {
      const elapsed = state.turnStartedAt ? Date.now() - state.turnStartedAt : 0;
      if (elapsed > 0) rightBits.push(formatDuration(elapsed));
      if (state.step > 0) rightBits.push(`step ${state.step}/${state.maxSteps}`);
      if (state.turnUsage?.totalTokens) rightBits.push(formatUsage(state.turnUsage, { short: true }));
    } else {
      if (state.scroll > 0) rightBits.push(`↑ ${state.scroll} lines · PgDn to follow`);
      if (state.sessionUsage.totalTokens) rightBits.push(formatUsage(state.sessionUsage, { short: true }));
    }
    const right = theme.dim(rightBits.join(" · "));
    const lw = displayWidth(left);
    const rw = displayWidth(right);
    if (!rightBits.length) return left;
    if (lw + rw + 1 > cols) return left;
    return left + " ".repeat(cols - lw - rw) + right;
  }

  function stateHint() {
    if (state.input.startsWith("/") && !state.input.includes(" ")) {
      const items = commandCompletions(state.input.slice(1));
      if (items.length) {
        const shown = items.slice(0, 6).map((n) => "/" + n).join(" ");
        return `Tab: ${shown}${items.length > 6 ? " …" : ""}`;
      }
    }
    if (modelError) return `ready · model discovery failed (${modelError}) — /doctor to check · Ctrl+C to exit`;
    if (state.attachments.length) return `ready · ${state.attachments.length} photo${state.attachments.length === 1 ? "" : "s"} attached to next message · Enter send · /image clear to drop`;
    return "ready · Enter send · Ctrl+J newline · @path attaches a photo · /help commands · Ctrl+C exit";
  }

  function render() {
    if (finished) return;
    const { cols, rows } = terminalSize();
    const inputWidth = Math.max(10, cols - 3);
    const maxInputLines = Math.min(4, Math.max(1, rows - 14));
    const lay = layoutInput(state.input, state.cursor, inputWidth, maxInputLines);
    const inputH = Math.max(1, Math.min(lay.total, maxInputLines));
    const attachH = state.attachments.length ? 1 : 0;
    const viewportH = Math.max(1, rows - 4 - inputH - attachH);
    state.viewportH = viewportH;

    const body = transcriptLines(cols);
    state.totalLines = body.length;
    const maxScroll = Math.max(0, body.length - viewportH);
    if (state.scroll > maxScroll) state.scroll = maxScroll;
    const viewEnd = Math.max(0, body.length - state.scroll);
    const viewStart = Math.max(0, viewEnd - viewportH);
    const view = body.slice(viewStart, viewEnd);

    const frame = [];
    // header
    const modelLabel = model || "no model";
    const hdrLeft =
      `${theme.paint(["bold", "brightGreen"], "🌱 Farm Harness")} ${theme.dim(`v${VERSION}`)}` +
      ` ${theme.dim("·")} ${theme.cyan(modelLabel)}` +
      ` ${theme.dim("·")} ${theme.dim(truncateAnsi(cfg.baseUrl, Math.max(12, cols - 44)))}` +
      ` ${theme.dim("·")} ${theme.dim(`${toolCount} tools`)}`;
    const hdrRight = state.sessionUsage.totalTokens
      ? theme.dim(`${formatTokens(state.sessionUsage.totalTokens)} tok total`)
      : "";
    let header = hdrLeft;
    if (hdrRight) {
      const gap = cols - displayWidth(hdrLeft) - displayWidth(hdrRight);
      if (gap >= 2) header = hdrLeft + " ".repeat(gap) + hdrRight;
    }
    frame.push(header);
    frame.push(theme.dim("─".repeat(cols)));
    // transcript viewport
    for (let i = 0; i < viewportH; i++) frame.push(view[i] ?? "");
    // input rule
    frame.push(theme.dim("─".repeat(cols)));
    if (attachH) {
      const chips = `📎 ${state.attachments.length} photo${state.attachments.length === 1 ? "" : "s"} ready: ${attachmentLabels(state.attachments)}  (/image clear to drop)`;
      frame.push("  " + theme.cyan(truncateAnsi(chips, Math.max(10, cols - 4))));
    }
    // input box
    const visibleInput = lay.lines.slice(lay.windowStart, lay.windowStart + maxInputLines);
    const placeholder = "Ask about weather, planting, soil, pests, animals…  (@path / /image attaches a photo · /help)";
    for (let i = 0; i < inputH; i++) {
      const isPromptRow = lay.windowStart === 0 && i === 0;
      const prefix = isPromptRow ? theme.paint(["bold", "green"], "❯") + " " : "  ";
      let text = visibleInput[i] ?? "";
      if (!text && state.input === "") {
        text = theme.dim(truncateAnsi(placeholder, Math.max(10, cols - 4)));
      }
      frame.push(prefix + text);
    }
    // status
    frame.push(statusLine(cols));

    expectFrameSize(frame, rows, cols);
    if (!state.busy) output.write(`${ESC}[?25h`);
    else output.write(`${ESC}[?25l`);
    let out = `${ESC}[?2026h${ESC}[H`;
    out += frame.map((l) => fitLine(l, cols)).join("\r\n");
    out += `${ESC}[?2026l`;
    // cursor position
    const inputTop = 2 + viewportH + 1 + attachH; // 0-based row of the first input line
    const curRow = inputTop + Math.min(inputH - 1, Math.max(0, lay.cursorLine - lay.windowStart));
    const curCol = Math.min(cols, 2 + lay.cursorCol + 1);
    if (!state.busy) out += `${ESC}[${curRow + 1};${curCol}H${ESC}[?25h`;
    output.write(out);
  }

  /** Guard: the frame must be exactly `rows` lines; pad or trim defensively. */
  function expectFrameSize(frame, rows, cols) {
    while (frame.length < rows) frame.push("");
    if (frame.length > rows) frame.length = rows;
    for (let i = 0; i < frame.length; i++) {
      if (frame[i] == null) frame[i] = "";
    }
    void cols;
  }

  function scheduleRender() {
    if (redrawScheduled || finished) return;
    redrawScheduled = true;
    redrawTimer = setTimeout(() => {
      redrawScheduled = false;
      redrawTimer = null;
      render();
    }, 30);
    if (redrawTimer?.unref) redrawTimer.unref();
  }

  function setBusy(busy, status = "") {
    state.busy = busy;
    state.status = busy ? status : "";
    if (busy) {
      if (!spinnerTimer) {
        spinnerTimer = setInterval(() => {
          state.spinnerIdx++;
          render();
        }, 90);
        if (spinnerTimer.unref) spinnerTimer.unref();
      }
    } else if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  }

  function scrollBy(delta) {
    const maxScroll = Math.max(0, state.totalLines - state.viewportH);
    state.scroll = Math.min(Math.max(0, state.scroll + delta), maxScroll);
    render();
  }

  // ── transcript / history ──

  function saveTranscript() {
    if (!state.entries.length) return null;
    const dir = join(stateDir(), "transcripts");
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = join(dir, `farm-${stamp}.md`);
    const lines = [`# Farm Harness transcript — ${new Date().toLocaleString()}`, `model: ${model || "unknown"} · endpoint: ${cfg.baseUrl}`, ""];
    for (const e of state.entries) {
      if (e.kind === "user") lines.push(`## You\n\n${e.text}${e.images?.length ? `\n\n_[photos: ${e.images.map((i) => i.filename).join(", ")}]_` : ""}\n`);
      else if (e.kind === "assistant") lines.push(`## Farm Harness\n\n${e.text}\n`);
      else if (e.kind === "tool") lines.push(`- tool: ${e.name}${e.status ? ` (${e.status}${e.ms != null ? `, ${formatDuration(e.ms)}` : ""})` : ""}`);
      else if (e.kind === "error") lines.push(`> error: ${e.text}\n`);
      else lines.push(e.text, "");
    }
    writeFileSync(path, lines.join("\n"));
    return path;
  }

  function historyFromEntries() {
    const h = [];
    for (const e of state.entries) {
      if (e.kind === "user") h.push({ role: "user", content: buildUserContent(e.text, e.images || []) });
      else if (e.kind === "assistant") h.push({ role: "assistant", content: e.text });
    }
    for (let i = h.length - 1; i >= 0; i--) {
      if (h[i].role === "user") {
        h.splice(i, 1);
        break;
      }
    }
    return h;
  }

  // ── turn execution ──

  async function runTurn(prompt, images = []) {
    if (state.running) return;
    state.running = true;
    state.draft = "";
    state.step = 0;
    state.turnUsage = createUsage();
    state.lastTurn = null;
    const history = historyFromEntries();
    const abort = new AbortController();
    state.abort = abort;
    state.turnStartedAt = Date.now();
    const turnStart = state.turnStartedAt;
    setBusy(true, "thinking…");
    render();

    let finalUsage = createUsage();
    try {
      const result = await runAgent({
        client,
        prompt,
        images,
        history,
        systemPrompt: buildSystemPrompt(cfg),
        maxSteps: cfg.maxSteps,
        temperature: cfg.temperature,
        signal: abort.signal,
        onEvent: (ev) => {
          if (ev.type === "token") {
            state.draft += sanitizeText(ev.text);
            scheduleRender();
          } else if (ev.type === "step") {
            state.step = ev.step;
            state.status = ev.step > 1 ? `thinking · step ${ev.step}/${ev.maxSteps}…` : "thinking…";
            scheduleRender();
          } else if (ev.type === "tool_call") {
            const entry = { id: nextId(), kind: "tool", name: ev.name, args: ev.args, status: "running" };
            state.entries.push(entry);
            if (ev.id) state.toolEntries.set(ev.id, entry);
            state.status = `running ${ev.name}…`;
            render();
          } else if (ev.type === "tool_result") {
            let entry = ev.id ? state.toolEntries.get(ev.id) : null;
            if (!entry) {
              for (let i = state.entries.length - 1; i >= 0; i--) {
                const e = state.entries[i];
                if (e.kind === "tool" && e.name === ev.name && e.status === "running") { entry = e; break; }
              }
            }
            if (entry) {
              entry.status = ev.result?.ok === false ? "fail" : "ok";
              entry.ms = ev.ms;
              entry.error = ev.result?.ok === false ? ev.result?.error || "failed" : "";
            }
            state.status = "thinking…";
            render();
          } else if (ev.type === "usage") {
            state.turnUsage = { ...ev.usage };
            scheduleRender();
          }
        },
      });
      state.draft = "";
      pushEntry("assistant", result.answer);
      state.lastAnswer = result.answer;
      finalUsage = result.usage || state.turnUsage;
      state.sessionUsage.turns += 1;
      state.sessionUsage.toolCalls += result.toolCalls.length;
      state.lastTurn = {
        durationMs: Date.now() - turnStart,
        usage: finalUsage,
        steps: result.steps,
        toolCalls: result.toolCalls.length,
        tools: result.toolCalls.map((t) => t.name),
      };
    } catch (err) {
      state.draft = "";
      if (err?.aborted || err?.code === "aborted") {
        pushEntry("system", "Cancelled — the answer was stopped.");
        state.sessionUsage.turns += 1;
      } else {
        const hint = imageErrorHint(err, images.length);
        const msg = hint && !String(err?.message || "").includes("vision-capable") ? `${err?.message || String(err)} — ${hint}` : err?.message || String(err);
        pushEntry("error", msg);
        state.sessionUsage.turns += 1;
      }
      finalUsage = err?.usage || state.turnUsage;
      state.lastTurn = { durationMs: Date.now() - turnStart, usage: finalUsage, error: true };
    } finally {
      mergeUsage(state.sessionUsage, finalUsage);
      state.draft = "";
      state.running = false;
      state.abort = null;
      state.toolEntries.clear();
      setBusy(false);
      render();
    }
  }

  async function submit(line) {
    const rawPrompt = String(line ?? "").trim();
    if (!rawPrompt) return;
    const slash = parseSlashCommandForSubmit(rawPrompt);
    if (slash) {
      pushEntry("user", rawPrompt);
      state.scroll = 0;
      if (state.history[state.history.length - 1] !== rawPrompt) state.history.push(rawPrompt);
      if (state.history.length > 100) state.history = state.history.slice(-100);
      state.histIdx = -1;
      state.histDraft = "";
      saveHistoryFile(hpath, state.history);
      setBusy(true, `/${slash.name}…`);
      render();
      try {
        await runSlashCommand(slash, slashCtx);
      } catch (err) {
        pushEntry("error", err?.message || String(err));
      } finally {
        if (!state.running) setBusy(false);
        render();
      }
      return;
    }

    // Photo references typed, pasted (@path, dragged path, quoted path) attach to this message.
    const parsed = extractImageRefs(rawPrompt);
    let promptText = parsed.text.trim();
    if (parsed.specs.length) {
      const res = slashCtx.attachImages(parsed.specs);
      for (const e of res.errors || []) pushEntry("error", e.error);
      if (res.added?.length) pushEntry("system", `Attached: ${res.added.join("   ")}`);
      if (!promptText) {
        // Only photo path(s) were submitted: keep them pending until the question arrives.
        state.input = "";
        state.cursor = 0;
        render();
        return;
      }
    }

    const images = state.attachments.slice();
    if (!promptText) {
      if (!images.length) return;
      promptText = DEFAULT_IMAGE_PROMPT;
    }
    state.attachments = [];

    pushEntry("user", promptText, images.length ? { images } : {});
    state.scroll = 0;
    if (state.history[state.history.length - 1] !== rawPrompt) state.history.push(rawPrompt);
    if (state.history.length > 100) state.history = state.history.slice(-100);
    state.histIdx = -1;
    state.histDraft = "";
    saveHistoryFile(hpath, state.history);

    state.lastPrompt = promptText;
    state.lastImages = images;
    await runTurn(promptText, images);
  }

  const slashCtx = {
    client,
    cfg,
    journalPath: jp,
    get model() {
      return model;
    },
    say: (kind, text) => {
      pushEntry(kind === "error" ? "error" : "system", text);
      scheduleRender();
    },
    clear: () => {
      state.entries = [];
      state.scroll = 0;
      render();
    },
    newSession: () => {
      state.entries = [];
      state.draft = "";
      state.scroll = 0;
      state.lastPrompt = null;
      state.lastImages = [];
      state.attachments = [];
      state.lastAnswer = "";
      state.lastTurn = null;
      state.sessionUsage = createSessionUsage();
      render();
    },
    exit: () => exit(),
    retry: async () => {
      if (!state.lastPrompt) {
        pushEntry("error", "Nothing to retry yet.");
        return;
      }
      pushEntry("user", state.lastPrompt, state.lastImages?.length ? { images: state.lastImages } : {});
      state.scroll = 0;
      await runTurn(state.lastPrompt, state.lastImages || []);
    },
    saveTranscript: () => saveTranscript(),
    setModel: async (id) => {
      client.model = id;
      model = id;
      modelError = "";
    },
    usage: () => state.sessionUsage,
    history: () => state.history,
    lastAnswer: () => state.lastAnswer,
    pendingAttachments: () => state.attachments.slice(),
    clearAttachments: () => {
      state.attachments = [];
    },
    attachImages: (specs) => {
      const before = state.attachments.length;
      const res = mergeAttachments(state.attachments, specs);
      state.attachments = res.attachments;
      render();
      return { attachmentImages: res.attachments, added: res.attachments.slice(before).map((a) => a.label), errors: res.errors };
    },
    pasteImage: () => {
      const r = readClipboardImage();
      if (!r.ok) return r;
      const before = state.attachments.length;
      const res = mergeAttachments(state.attachments, [r.image.path]);
      state.attachments = res.attachments;
      if (res.errors?.length) return { ok: false, error: res.errors[0].error };
      if (state.attachments.length === before) return { ok: true, label: `${r.image.label} (already attached)` };
      render();
      return { ok: true, label: r.image.label };
    },
  };

  // ── keyboard ──

  function handleTab() {
    if (!state.input.startsWith("/") || state.input.includes(" ")) return;
    const prefix = state.input.slice(1).toLowerCase();
    const items = commandCompletions(prefix);
    if (!items.length) return;
    // Complete to the longest common prefix, or to the single match.
    let common = items[0];
    for (const it of items) {
      let i = 0;
      while (i < common.length && i < it.length && common[i] === it[i]) i++;
      common = common.slice(0, i);
    }
    const chosen = items.length === 1 ? items[0] : common.length > prefix.length ? common : items[0];
    state.input = `/${chosen}${items.length === 1 ? " " : ""}`;
    state.cursor = state.input.length;
    render();
  }

  function moveVertically(dir) {
    if (!state.input.includes("\n")) return false;
    const { cols } = terminalSize();
    const maxInputLines = 4;
    const lay = layoutInput(state.input, state.cursor, Math.max(10, cols - 3), maxInputLines);
    const target = lay.cursorLine + dir;
    if (target < 0 || target >= lay.segs.length) return false;
    const seg = lay.segs[target];
    const colWanted = lay.cursorCol;
    // Walk the target segment until its width reaches colWanted.
    let idx = seg.start;
    let w = 0;
    while (idx < seg.end) {
      const ch = String.fromCodePoint(state.input.codePointAt(idx));
      const cw = displayWidth(ch);
      if (w + cw > colWanted) break;
      w += cw;
      idx += ch.length;
    }
    state.cursor = idx;
    return true;
  }

  function navigateHistory(dir) {
    if (!state.history.length) return;
    if (dir < 0) {
      if (state.histIdx === -1) state.histDraft = state.input;
      if (state.histIdx < state.history.length - 1) state.histIdx++;
      state.input = state.history[state.history.length - 1 - state.histIdx];
    } else {
      if (state.histIdx > 0) {
        state.histIdx--;
        state.input = state.history[state.history.length - 1 - state.histIdx];
      } else if (state.histIdx === 0) {
        state.histIdx = -1;
        state.input = state.histDraft;
      } else {
        return;
      }
    }
    state.cursor = state.input.length;
    render();
  }

  function handleKey(key) {
    if (finished) return;
    // Global keys
    if (key.name === "ctrl-c") {
      if (state.busy || state.running) {
        if (state.abort) state.abort.abort();
        state.status = "cancelling…";
        render();
      } else if (state.input) {
        state.input = "";
        state.cursor = 0;
        render();
      } else {
        exit();
      }
      return;
    }
    if (key.name === "ctrl-d") {
      if (!state.input) { exit(); return; }
      const r = editLine(state.input, state.cursor, { name: "delete" });
      state.input = r.input;
      state.cursor = r.cursor;
      render();
      return;
    }
    if (key.name === "ctrl-l") {
      state.entries = [];
      state.scroll = 0;
      if (!state.running) state.draft = "";
      render();
      return;
    }
    if (key.name === "pageup") { scrollBy(state.viewportH - 2); return; }
    if (key.name === "pagedown") { scrollBy(-(state.viewportH - 2)); return; }
    if (key.name === "mouse") {
      if (key.button === 64) scrollBy(3);
      else if (key.button === 65) scrollBy(-3);
      return;
    }
    if (key.name === "escape") return;

    if (key.name === "enter") {
      if (state.busy) return;
      const line = state.input;
      state.input = "";
      state.cursor = 0;
      state.histIdx = -1;
      state.histDraft = "";
      submit(line);
      return;
    }
    if (key.name === "tab") { handleTab(); return; }
    if (key.name === "up") {
      if (state.busy) return;
      if (moveVertically(-1)) render();
      else navigateHistory(-1);
      return;
    }
    if (key.name === "down") {
      if (state.busy) return;
      if (moveVertically(1)) render();
      else navigateHistory(1);
      return;
    }
    // Editing keys work even while busy (the prompt is kept for the next turn)
    const r = editLine(state.input, state.cursor, key);
    if (r.handled) {
      state.input = r.input;
      state.cursor = r.cursor;
      render();
    }
  }

  const decoder = new StringDecoder("utf8");
  function onData(chunk) {
    if (finished) return;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (!text) return;
    for (const key of parseKeys(text)) handleKey(key);
  }

  // ── terminal lifecycle ──

  function restoreTerminal() {
    try {
      if (input.isRaw && typeof input.setRawMode === "function") input.setRawMode(false);
    } catch { /* ignore */ }
    try {
      output.write(`${ESC}[?25h${ESC}[?2004l${ESC}[?1000l${ESC}[?1006l${ESC}[?1049l`);
    } catch { /* ignore */ }
  }

  function cleanup() {
    output.removeListener("resize", onResize);
    input.removeListener("data", onData);
    process.removeListener("SIGINT", onSig);
    process.removeListener("SIGTERM", onSig);
    process.removeListener("exit", onExit);
    if (redrawTimer) clearTimeout(redrawTimer);
    if (spinnerTimer) { clearInterval(spinnerTimer); spinnerTimer = null; }
    resolveDone?.();
    resolveDone = null;
  }

  function exit() {
    if (finished) return;
    finished = true;
    saveHistoryFile(hpath, state.history);
    restoreTerminal();
    try {
      if (typeof input.setRawMode === "function") input.setRawMode(false);
      input.pause();
    } catch { /* ignore */ }
    output.write("Goodbye. 🌱\n");
    cleanup();
  }

  const onResize = () => render();
  const onSig = () => exit();
  const onExit = () => restoreTerminal();

  // Take over input first; if raw mode is unavailable (some consoles,
  // redirected stdin), bail before touching the screen so the caller
  // can fall back to the readline REPL.
  if (typeof input.setRawMode !== "function") throw new Error("raw mode unsupported by this input stream");
  input.setRawMode(true);
  input.resume();
  output.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?2004h${ESC}[?1000h${ESC}[?1006h`);
  input.on("data", onData);
  output.on("resize", onResize);
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  process.on("exit", onExit);

  const jInfo = (() => {
    try {
      const s = journalSummary(jp);
      return `${s.totalEntries} journal entr${s.totalEntries === 1 ? "y" : "ies"}`;
    } catch {
      return "journal unavailable";
    }
  })();
  pushEntry(
    "system",
    [
      `Farm Harness v${VERSION} — model: ${model || "(none found — /model or /doctor)"} · ${toolCount} farm tools · ${jInfo}`,
      "Ask about weather, planting, soil, pests, grow rooms or your animals. /help for commands · /doctor to check the sources.",
    ].join("\n"),
  );
  render();
  await donePromise;
}

export { helpText };
