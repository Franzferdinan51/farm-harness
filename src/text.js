// Terminal text helpers: display width, ANSI-safe wrapping and truncation,
// and terminal sanitising. Zero dependencies, zero assumptions about locale:
// wide CJK/emoji characters count as 2 columns so frames never overflow.

const ANSI_TOKEN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

export function stripAnsi(str) {
  return String(str ?? "").replace(ANSI_TOKEN, "");
}

/** Remove escape sequences and control characters from untrusted text (model/tool output). */
export function sanitizeText(str) {
  return String(str ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "  ")
    .replace(ANSI_TOKEN, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** Strip ANSI sequences from a chunk of stdin/paste before inserting it into the editor. */
export function sanitizeInput(str) {
  return String(str ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "  ")
    .replace(ANSI_TOKEN, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function isWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isZeroWidth(cp) {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0xfe0f ||
    cp === 0x200d ||
    cp === 0x20e3
  );
}

export function charWidth(cp) {
  if (isZeroWidth(cp)) return 0;
  if (isWide(cp)) return 2;
  return 1;
}

/** Visible column width of a string (ANSI sequences count as 0). */
export function displayWidth(str) {
  let w = 0;
  for (const ch of stripAnsi(str)) w += charWidth(ch.codePointAt(0));
  return w;
}

/** Split into display tokens: ANSI sequences (width 0) and single code points. */
function tokenize(str) {
  const out = [];
  let i = 0;
  const s = String(str);
  while (i < s.length) {
    if (s[i] === "\x1b") {
      ANSI_TOKEN.lastIndex = i;
      const m = ANSI_TOKEN.exec(s);
      if (m && m.index === i) {
        out.push({ ansi: m[0], w: 0 });
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    out.push({ ch, w: charWidth(cp) });
    i += ch.length;
  }
  return out;
}

const isReset = (seq) => seq === "\x1b[0m" || seq === "\x1b[m";

/** Word-wrap text to `width` visible columns. Keeps paragraphs (blank lines). */
export function wrapText(text, width) {
  const maxW = Math.max(1, Math.floor(width) || 1);
  const out = [];
  for (const para of String(text ?? "").split("\n")) {
    if (!para.trim()) {
      out.push("");
      continue;
    }
    // Build words (each a list of tokens) split on runs of spaces.
    const words = [];
    let word = [];
    let wordW = 0;
    let leadAnsi = []; // ANSI codes seen before any visible char of this paragraph
    for (const tok of tokenize(para)) {
      if (tok.ansi !== undefined) {
        word.push(tok);
        continue;
      }
      if (tok.ch === " " || tok.ch === "\u00a0") {
        if (word.some((t) => t.ch !== undefined && t.ch.trim())) {
          words.push({ toks: word, w: wordW });
          word = [];
          wordW = 0;
        } else {
          // leading ANSI before a space: carry into the next word
          leadAnsi.push(...word);
          word = [];
        }
        continue;
      }
      word.push(tok);
      wordW += tok.w;
    }
    if (word.some((t) => t.ch !== undefined && t.ch.trim())) words.push({ toks: word, w: wordW });
    else if (word.length) leadAnsi.push(...word);

    if (!words.length) {
      out.push(para);
      continue;
    }
    if (leadAnsi.length) words[0].toks.unshift(...leadAnsi);

    // Active SGR state, carried across line breaks so styled spans survive wrapping.
    let active = [];
    const applyAnsi = (tok) => {
      if (isReset(tok.ansi)) active = [];
      else if (!/^\x1b\[[0-9;]*m$/.test(tok.ansi)) active.push(tok.ansi);
      else if (/^\x1b\[(0|00|22|23|24|39|49)?m$/.test(tok.ansi)) {
        // partial resets: drop tracking conservatively (renderer only emits full resets)
        active = [];
      } else active.push(tok.ansi);
      return tok;
    };

    let lineToks = [];
    let lineW = 0;

    const emitLine = () => {
      // Trim trailing spaces.
      while (lineToks.length && lineToks[lineToks.length - 1].ch === " ") lineToks.pop();
      let text = lineToks.map((t) => t.ansi ?? t.ch).join("");
      if (active.length) text += "\x1b[0m";
      out.push(text);
      lineToks = active.map((seq) => ({ ansi: seq, w: 0 }));
      lineW = 0;
    };

    const appendWord = (toks) => {
      for (const tok of toks) {
        if (tok.ansi !== undefined) applyAnsi(tok);
        lineToks.push(tok);
        lineW += tok.w;
      }
    };

    for (const w of words) {
      if (w.w <= maxW) {
        if (lineW > 0 && lineW + 1 + w.w > maxW) emitLine();
        if (lineW > 0) {
          lineToks.push({ ch: " ", w: 1 });
          lineW += 1;
        }
        appendWord(w.toks);
        continue;
      }
      // Word wider than the line: hard-split it token by token.
      if (lineW > 0) emitLine();
      for (const tok of w.toks) {
        if (tok.ansi !== undefined) {
          applyAnsi(tok);
          lineToks.push(tok);
          continue;
        }
        if (lineW + tok.w > maxW && lineW > 0) emitLine();
        lineToks.push(tok);
        lineW += tok.w;
      }
    }
    // Emit the final line.
    while (lineToks.length && lineToks[lineToks.length - 1].ch === " ") lineToks.pop();
    let text = lineToks.map((t) => t.ansi ?? t.ch).join("");
    if (active.length) text += "\x1b[0m";
    out.push(text);
  }
  return out;
}

/** Wrap a line to `width` columns without collapsing internal spacing (help text, tables). */
export function wrapPreserve(text, width) {
  const maxW = Math.max(1, Math.floor(width) || 1);
  const out = [];
  for (const para of String(text ?? "").split("\n")) {
    if (displayWidth(para) <= maxW) {
      out.push(para);
      continue;
    }
    let line = "";
    let lineW = 0;
    for (const tok of tokenize(para)) {
      if (tok.ansi !== undefined) {
        line += tok.ansi;
        continue;
      }
      if (lineW + tok.w > maxW && lineW > 0) {
        const sp = line.lastIndexOf(" ");
        if (sp > 0) {
          out.push(line.slice(0, sp));
          line = line.slice(sp + 1).replace(/^ +/, "");
          lineW = displayWidth(line);
        } else {
          out.push(line);
          line = "";
          lineW = 0;
        }
      }
      line += tok.ch;
      lineW += tok.w;
    }
    out.push(line.replace(/\s+$/, ""));
  }
  return out;
}

/** Truncate a (possibly ANSI-styled) string to `width` visible columns. */
export function truncateAnsi(str, width, ellipsis = "…") {
  const maxW = Math.max(1, Math.floor(width) || 1);
  const s = String(str ?? "");
  if (displayWidth(s) <= maxW) return s;
  const ellW = displayWidth(ellipsis);
  const limit = Math.max(0, maxW - ellW);
  let w = 0;
  let out = "";
  let truncated = false;
  for (const tok of tokenize(s)) {
    if (tok.ansi !== undefined) {
      out += tok.ansi;
      continue;
    }
    if (w + tok.w > limit) {
      truncated = true;
      break;
    }
    out += tok.ch;
    w += tok.w;
  }
  return out + (truncated || displayWidth(out) < maxW ? ellipsis : "") + "\x1b[0m";
}

/** Fit a line to exactly `width` columns: truncate ANSI-aware, pad with spaces. */
export function fitLine(str, width, { align = "left" } = {}) {
  const w = Math.max(1, Math.floor(width) || 1);
  let s = sanitizeTextKeepAnsi(str);
  if (displayWidth(s) > w) s = truncateAnsi(s, w);
  const pad = Math.max(0, w - displayWidth(s));
  if (align === "right") return " ".repeat(pad) + s;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + s + " ".repeat(pad - left);
  }
  return s + " ".repeat(pad);
}

/** Sanitise control characters but keep SGR styling we generated ourselves. */
export function sanitizeTextKeepAnsi(str) {
  return String(str ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "  ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

export function padEndDisplay(str, width) {
  const pad = width - displayWidth(str);
  return pad > 0 ? str + " ".repeat(pad) : str;
}

export function padStartDisplay(str, width) {
  const pad = width - displayWidth(str);
  return pad > 0 ? " ".repeat(pad) + str : str;
}

/** Align rows into a table (array of cells -> array of display lines). */
export function tableLines(headers, rows, { divider = true } = {}) {
  const all = [headers, ...rows];
  const cols = headers.length;
  const widths = Array.from({ length: cols }, (_, i) => Math.max(...all.map((r) => displayWidth(String(r[i] ?? "")))));
  const fmt = (r) => r.map((c, i) => padEndDisplay(String(c ?? ""), widths[i])).join("  ").replace(/\s+$/, "");
  const lines = [];
  if (headers?.some((h) => h !== "")) {
    lines.push(fmt(headers));
    if (divider) lines.push(widths.map((w) => "─".repeat(w)).join("  "));
  }
  for (const r of rows) lines.push(fmt(r));
  return lines;
}
