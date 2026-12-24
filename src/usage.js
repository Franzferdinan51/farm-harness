// Token/usage accounting and small formatting helpers for the status line,
// /usage command, exec --json and doctor timing output.

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

export function createUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, estimated: false };
}

export function createSessionUsage() {
  return { ...createUsage(), turns: 0, toolCalls: 0, startedAt: Date.now() };
}

/** Add an OpenAI-style usage object or a plain {promptTokens,...} note into a running total. */
export function addUsage(total, u) {
  if (!u) return total;
  const p = Number(u.promptTokens ?? u.prompt_tokens ?? 0) || 0;
  const c = Number(u.completionTokens ?? u.completion_tokens ?? 0) || 0;
  const t = Number(u.totalTokens ?? u.total_tokens ?? p + c) || 0;
  total.promptTokens += p;
  total.completionTokens += c;
  total.totalTokens += t;
  if (u.estimated) total.estimated = true;
  return total;
}

export function addCall(total) {
  total.calls = (total.calls || 0) + 1;
  return total;
}

export function mergeUsage(into, from) {
  if (!from) return into;
  addUsage(into, from);
  into.calls = (into.calls || 0) + (from.calls || 0);
  if (from.estimated) into.estimated = true;
  return into;
}

export function normalizeUsage(raw) {
  if (!raw) return null;
  const promptTokens = Number(raw.prompt_tokens ?? raw.promptTokens ?? 0) || 0;
  const completionTokens = Number(raw.completion_tokens ?? raw.completionTokens ?? 0) || 0;
  const totalTokens = Number(raw.total_tokens ?? raw.totalTokens ?? promptTokens + completionTokens) || 0;
  if (!promptTokens && !completionTokens && !totalTokens) return null;
  return { promptTokens, completionTokens, totalTokens, estimated: false };
}

export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 10000) return `${(v / 1000).toFixed(1)}k`;
  if (v < 1000000) return `${Math.round(v / 1000)}k`;
  return `${(v / 1000000).toFixed(1)}M`;
}

export function formatDuration(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60000) return `${(v / 1000).toFixed(1)}s`;
  const m = Math.floor(v / 60000);
  const s = Math.round((v % 60000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/** One-line usage summary, e.g. "1.2k tok (in 900 · out 300) · est." */
export function formatUsage(u, { short = false } = {}) {
  if (!u) return "0 tok";
  const total = u.totalTokens || (u.promptTokens || 0) + (u.completionTokens || 0);
  const tilde = u.estimated ? "~" : "";
  if (short) return `${tilde}${formatTokens(total)} tok`;
  return `${tilde}${formatTokens(total)} tok (in ${formatTokens(u.promptTokens || 0)} · out ${formatTokens(u.completionTokens || 0)})${u.estimated ? " est." : ""}`;
}

export function formatSessionUsage(s) {
  const elapsed = formatDuration(Date.now() - (s.startedAt || Date.now()));
  return [
    `turns: ${s.turns} · tool calls: ${s.toolCalls} · llm calls: ${s.calls}`,
    `tokens: ${formatUsage(s)}`,
    `session: ${elapsed}`,
  ].join("\n");
}
