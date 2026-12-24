// Shared helpers. No dependencies — Node 20+ stdlib only.

export class ToolError extends Error {
  constructor(message, code = "tool_error") {
    super(message);
    this.code = code;
  }
}

export async function fetchJson(url, { timeoutMs = 15000, headers = {}, method = "GET", body = undefined } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, body, signal: ctrl.signal, headers });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new ToolError(`HTTP ${res.status} from ${url}${detail ? `: ${detail.slice(0, 160)}` : ""}`, "http_error");
    }
    return await res.json();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (err?.name === "AbortError") throw new ToolError(`Request timed out: ${url}`, "timeout");
    throw new ToolError(`Request failed: ${url} — ${err.message}`, "network_error");
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchText(url, { timeoutMs = 15000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers });
    if (!res.ok) throw new ToolError(`HTTP ${res.status} from ${url}`, "http_error");
    return await res.text();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (err?.name === "AbortError") throw new ToolError(`Request timed out: ${url}`, "timeout");
    throw new ToolError(`Request failed: ${url} — ${err.message}`, "network_error");
  } finally {
    clearTimeout(timer);
  }
}

export const cToF = (c) => (c * 9) / 5 + 32;
export const fToC = (f) => ((f - 32) * 5) / 9;
export const mmToIn = (mm) => mm / 25.4;
export const inToMm = (inch) => inch * 25.4;

export function round1(n) {
  return Math.round(n * 10) / 10;
}
export function round2(n) {
  return Math.round(n * 100) / 100;
}

export function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "04-15" + year -> "YYYY-04-15" (next occurrence if in the past? No — exact year). */
export function mmddToDate(mmdd, year) {
  const [m, d] = mmdd.split("-");
  return `${year}-${m}-${d}`;
}

export function todayISO(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

export function slugify(name) {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Simple keyword-overlap score between a query string and a record's searchable text. */
export function keywordScore(query, text) {
  const q = String(query).toLowerCase().split(/\W+/).filter((w) => w.length > 1);
  const hay = String(text).toLowerCase();
  let score = 0;
  for (const w of q) if (hay.includes(w)) score++;
  return score;
}
