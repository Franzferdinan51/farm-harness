// Local farm journal: a single JSON file, atomic writes, no server.
// Default path: $FARM_JOURNAL or ~/.farm-harness/journal.json

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ToolError, todayISO } from "./util.js";

export function journalPath(env = process.env) {
  if (env.FARM_JOURNAL) return env.FARM_JOURNAL;
  return join(homedir(), ".farm-harness", "journal.json");
}

function emptyJournal() {
  return { version: 1, entries: [] };
}

export function loadJournal(path = journalPath()) {
  if (!existsSync(path)) return emptyJournal();
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(data.entries)) return emptyJournal();
    return data;
  } catch {
    throw new ToolError(`Journal file is corrupt: ${path}`, "journal_corrupt");
  }
}

export function saveJournal(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  // rename is atomic on the same filesystem
  renameSync(tmp, path);
}

export function addEntry(path, entry) {
  const data = loadJournal(path);
  const record = {
    id: `j-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    date: entry.date || todayISO(),
    type: entry.type || "note",
    title: String(entry.title || "").trim(),
    plot: entry.plot || "",
    crop: entry.crop || "",
    details: entry.details || "",
    createdAt: new Date().toISOString(),
  };
  if (!record.title) throw new ToolError("journal_add needs a title", "bad_args");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(record.date)) throw new ToolError("date must be YYYY-MM-DD", "bad_args");
  data.entries.push(record);
  saveJournal(path, data);
  return record;
}

const sortNewest = (entries) =>
  [...entries].sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

export function listEntries(path, { type = "", plot = "", crop = "", search = "", since = "", limit = 20 } = {}) {
  const data = loadJournal(path);
  let entries = sortNewest(data.entries);
  if (type) entries = entries.filter((e) => e.type === type);
  if (plot) entries = entries.filter((e) => e.plot === plot);
  if (crop) entries = entries.filter((e) => e.crop === crop);
  if (since) entries = entries.filter((e) => e.date >= since);
  if (search) {
    const q = String(search).toLowerCase();
    entries = entries.filter((e) =>
      [e.title, e.details, e.plot, e.crop, e.type, e.date].some((v) => String(v || "").toLowerCase().includes(q)),
    );
  }
  const total = entries.length;
  return { ok: true, source: "local journal", path, count: total, entries: entries.slice(0, Math.max(0, Number(limit) || 20)) };
}

export function getEntry(path, id) {
  const data = loadJournal(path);
  const entry = data.entries.find((e) => e.id === id) || null;
  if (!entry) throw new ToolError(`No journal entry with id "${id}"`, "not_found");
  return { ok: true, source: "local journal", path, entry };
}

export function searchEntries(path, query, { limit = 20 } = {}) {
  if (!String(query || "").trim()) throw new ToolError("journal search needs a query", "bad_args");
  return listEntries(path, { search: query, limit });
}

export function journalSummary(path) {
  const data = loadJournal(path);
  const byType = {};
  const byPlot = {};
  for (const e of data.entries) {
    byType[e.type] = (byType[e.type] || 0) + 1;
    if (e.plot) byPlot[e.plot] = (byPlot[e.plot] || 0) + 1;
  }
  const recent = sortNewest(data.entries).slice(0, 5);
  return {
    ok: true,
    source: "local journal",
    path,
    totalEntries: data.entries.length,
    byType,
    byPlot,
    recent,
  };
}
