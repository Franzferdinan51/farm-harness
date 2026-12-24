// Human-readable formatting for slash commands, CLI subcommands and doctor.
// Pure functions returning strings (no colours) so both the TUI (which adds
// its own theme) and the plain CLI can share them.

import { tableLines, displayWidth, padEndDisplay, padStartDisplay } from "./text.js";
import { round1 } from "./util.js";
import { TOOL_CATEGORIES } from "./tools.js";

const WMO = {
  0: "clear", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "freezing fog", 51: "light drizzle", 53: "drizzle", 55: "dense drizzle",
  56: "freezing drizzle", 57: "freezing drizzle", 61: "light rain", 63: "rain", 65: "heavy rain",
  66: "freezing rain", 67: "freezing rain", 71: "light snow", 73: "snow", 75: "heavy snow",
  77: "snow grains", 80: "rain showers", 81: "rain showers", 82: "violent showers",
  85: "snow showers", 86: "snow showers", 95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
};

export function weatherCodeText(code) {
  if (code === null || code === undefined) return "";
  return WMO[Number(code)] || "";
}

export function prettyDate(dateStr) {
  if (!dateStr) return "";
  const s = String(dateStr);
  const d = /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(`${s.slice(0, 10)}T12:00:00`) : new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" }).format(d);
}

export function prettyMmdd(mmdd, year = new Date().getFullYear()) {
  if (!mmdd) return "";
  const m = String(mmdd).match(/^(\d{2})-(\d{2})$/);
  if (!m) return String(mmdd);
  return prettyDate(`${year}-${m[1]}-${m[2]}`);
}

function deg(v) {
  return v === null || v === undefined ? "?" : `${Math.round(Number(v) * 10) / 10}°`;
}

/** Forecast block: current line + aligned daily table. */
export function formatWeather(w, place = "") {
  if (!w) return "No weather data.";
  if (w.ok === false) return `Weather lookup failed: ${w.error || w.reason || "unknown error"}`;
  const unit = w.current?.unit || w.daily?.[0]?.unit || "F";
  const lines = [];
  lines.push(`${place || "Forecast"}${w.source ? `  ·  ${w.source}` : ""}`);
  const c = w.current;
  if (c) {
    const bits = [`Now ${deg(c.temperature)}${unit}`];
    if (c.apparentTemperature != null) bits.push(`feels ${deg(c.apparentTemperature)}`);
    if (c.relativeHumidityPct != null) bits.push(`RH ${Math.round(c.relativeHumidityPct)}%`);
    if (c.dewPoint != null) bits.push(`dew ${deg(c.dewPoint)}`);
    if (c.windSpeed != null) bits.push(`wind ${round1(c.windSpeed)} km/h${c.windGust != null ? ` (gust ${round1(c.windGust)})` : ""}`);
    if (c.uvIndex != null) bits.push(`UV ${c.uvIndex}`);
    if (c.precipitationMm != null) bits.push(`rain ${c.precipitationMm} mm`);
    lines.push(bits.join("  ·  "));
  }
  const days = (w.daily || []).slice(0, 7);
  if (days.length) {
    lines.push("");
    const rows = days.map((d) => {
      const desc = weatherCodeText(d.weatherCode);
      return [
        prettyDate(d.date),
        `${deg(d.minTemp)}/${deg(d.maxTemp)}`,
        d.precipitationProbabilityPct != null ? `${Math.round(d.precipitationProbabilityPct)}%` : "–",
        d.et0Mm != null ? `${round1(d.et0Mm)}` : "–",
        d.uvIndexMax != null ? `${round1(d.uvIndexMax)}` : "–",
        d.frostRisk ? "frost" : "",
        desc,
      ];
    });
    lines.push(...tableLines(["Day", `Low/High°${unit}`, "Rain", "ET₀", "UV", "Risk", ""], rows));
  }
  if (w.frostRiskDays?.length) lines.push("", `Frost-risk nights: ${w.frostRiskDays.map(prettyDate).join(", ")}`);
  lines.push("", "Forecast, not observation. ET₀ in mm/day (reference evapotranspiration).");
  return lines.join("\n");
}

export function formatAlerts(r, place = "") {
  if (!r) return "No alert data.";
  if (r.ok === false) return `Alerts unavailable: ${r.reason || r.error || "NWS error"}`;
  if (!r.count) return `No active NWS alerts${place ? ` for ${place}` : ""}.`;
  const lines = [`${r.count} active NWS alert${r.count === 1 ? "" : "s"}${place ? ` — ${place}` : ""}`, ""];
  for (const a of r.alerts || []) {
    lines.push(`• [${a.severity || "?"}] ${a.event || "Alert"}`);
    if (a.headline) lines.push(`  ${a.headline}`);
    if (a.expires) lines.push(`  expires ${new Date(a.expires).toLocaleString()}`);
    if (a.description) lines.push(...String(a.description).split("\n").slice(0, 3).map((l) => `  ${l.trim()}`));
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export function formatFrost(z, place = "") {
  if (!z) return "No zone data.";
  if (z.ok === false) return `Zone lookup failed: ${z.error || "unknown error"}`;
  if (z.zone) {
    const zone = z.zone;
    const fd = z.frostDates || {};
    const lines = [
      `USDA hardiness zone ${zone.zone}${zone.zoneNumber ? ` (zone ${zone.zoneNumber}${zone.subzone || ""})` : ""}${place ? ` — ${place}` : ""}`,
    ];
    if (zone.minTempF != null || zone.maxTempF != null) {
      lines.push(`  annual min temp range: ${zone.minTempF}°F to ${zone.maxTempF}°F`);
    }
    lines.push(`  last spring frost (avg): ${prettyMmdd(fd.lastSpring) || "?"}`);
    lines.push(`  first fall frost (avg): ${prettyMmdd(fd.firstFall) || "?"}`);
    lines.push(`  growing season: ${z.seasonDays ?? fd.seasonDays ?? "?"} days`);
    if (z.climateType) lines.push(`  climate type: ${z.climateType}`);
    lines.push(`  source: ${z.source || "CropGraph"}`);
    if (z.warning) lines.push(`  warning: ${z.warning}`);
    return lines.join("\n");
  }
  return z.warning || z.error || "Zone lookup failed.";
}

export function formatSoil(s, place = "") {
  if (!s) return "No soil data.";
  if (s.ok === false) return s.error || "Soil lookup failed.";
  const lines = [`Soil${place ? ` — ${place}` : ""}  ·  ${s.source || ""}`];
  if (s.soilType) lines.push(`  ${s.soilType}`);
  if (s.component?.name) lines.push(`  Map unit component: ${s.component.name}${s.component.percent ? ` (${s.component.percent}% of map unit)` : ""}`);
  const bits = [];
  if (s.texture) bits.push(`texture ${s.texture}`);
  if (s.drainageClass) bits.push(`drainage ${s.drainageClass}`);
  if (s.depth) bits.push(`depth ${s.depth}`);
  if (s.organicMatter) bits.push(`organic matter ${s.organicMatter}`);
  if (s.ph) bits.push(`pH ${s.ph.min}–${s.ph.max}`);
  for (const b of bits) lines.push(`  ${b}`);
  if (s.recommendations?.length) {
    lines.push("");
    for (const r of s.recommendations.slice(0, 6)) lines.push(`  • ${r}`);
  }
  return lines.join("\n");
}

export function formatMoon(r) {
  if (!r) return "No moon data.";
  return `Moon ${r.date}: ${r.phase} — age ${r.moonAgeDays} days, ${r.illuminationPct}% illuminated\n${r.note}`;
}

export function formatJournalEntryLine(e) {
  const bits = [`${e.date}`, `[${e.type || "note"}]`, e.title || "(untitled)"];
  if (e.plot) bits.push(`— ${e.plot}`);
  if (e.crop) bits.push(`(${e.crop})`);
  return `• ${bits.join(" ")}`;
}

export function formatJournalList(result) {
  if (!result) return "No journal data.";
  const entries = result.entries || [];
  if (!entries.length) return `No journal entries${result.path ? ` at ${result.path}` : ""} yet. Add one with: farm-harness journal add --title "..."`;
  const lines = [`Journal — ${entries.length}${result.count && result.count > entries.length ? ` of ${result.count}` : ""} entr${entries.length === 1 ? "y" : "ies"}  ·  ${result.path || ""}`, ""];
  const rows = entries.map((e) => [e.date || "", e.type || "", (e.title || "").slice(0, 48), e.plot || "", e.crop || ""]);
  lines.push(...tableLines(["Date", "Type", "Title", "Plot", "Crop"], rows));
  return lines.join("\n");
}

export function formatJournalDetails(e) {
  const lines = [`${e.date} · ${e.type || "note"} · ${e.title}`];
  if (e.plot) lines.push(`plot: ${e.plot}`);
  if (e.crop) lines.push(`crop: ${e.crop}`);
  if (e.details) lines.push("", e.details);
  lines.push("", `id: ${e.id}`);
  return lines.join("\n");
}

export function formatJournalSummary(summary, recent = null) {
  if (!summary) return "No journal data.";
  const lines = [`Farm journal — ${summary.totalEntries} entr${summary.totalEntries === 1 ? "y" : "ies"}  ·  ${summary.path || ""}`];
  const byType = Object.entries(summary.byType || {});
  if (byType.length) lines.push(`  by type: ${byType.map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  const byPlot = Object.entries(summary.byPlot || {});
  if (byPlot.length) lines.push(`  by plot: ${byPlot.map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  const recentList = recent || summary.recent || [];
  if (recentList.length) {
    lines.push("", "Recent:");
    for (const e of recentList) lines.push(`  ${formatJournalEntryLine(e)}`);
  }
  return lines.join("\n");
}

/** Grouped or filtered tool listing. */
export function formatTools(tools, { search = "", category = "" } = {}) {
  let list = tools;
  if (category) list = list.filter((t) => t.category === category);
  if (search) {
    const q = search.toLowerCase();
    list = list.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q) || (t.category || "").includes(q));
  }
  if (!list.length) return `No tools match${search ? ` "${search}"` : ""}${category ? ` in category ${category}` : ""}.`;
  if (search) {
    return list.map((t) => `- ${t.name} (${t.category}): ${t.description}`).join("\n");
  }
  const groups = new Map();
  for (const t of list) {
    const cat = t.category || "other";
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(t);
  }
  const order = Object.keys(TOOL_CATEGORIES).filter((k) => groups.has(k));
  for (const k of groups.keys()) if (!order.includes(k)) order.push(k);
  const lines = [];
  for (const cat of order) {
    const catTools = groups.get(cat);
    lines.push(`${TOOL_CATEGORIES[cat] || cat} (${catTools.length})`);
    for (const t of catTools) {
      const name = padEndDisplay(t.name, 20);
      lines.push(`  ${name} ${t.description.length > 110 ? t.description.slice(0, 107) + "…" : t.description}`);
    }
    lines.push("");
  }
  lines.push(`${list.length} tools in ${order.length} groups. Filter with: farm-harness tools --search <term> or --category <name>.`);
  return lines.join("\n").trimEnd();
}

/** Doctor checks block: ✓/✗, timing, detail. */
export function formatDoctor(result) {
  const lines = [`Farm Harness doctor${result.version ? ` v${result.version}` : ""} — Node ${result.node || process.version}`, ""];
  for (const c of result.checks || []) {
    const mark = c.skipped ? "–" : c.ok ? "✓" : "✗";
    const ms = c.ms != null ? ` (${c.ms}ms)` : "";
    lines.push(`${mark} ${c.name}: ${c.detail}${ms}`);
  }
  lines.push("");
  lines.push(result.ok ? "All core checks passed." : `${result.checks.filter((c) => !c.ok && !c.skipped).length} check(s) failed — see above.`);
  return lines.join("\n");
}

/** Generic compact fallback for tool results without a bespoke formatter. */
export function formatGeneric(value, maxLines = 30) {
  if (value === null || value === undefined) return "(no result)";
  if (typeof value === "string") return value;
  const text = JSON.stringify(value, null, 1);
  const lines = text.split("\n");
  return lines.length > maxLines ? lines.slice(0, maxLines).join("\n") + `\n… (${lines.length - maxLines} more lines)` : text;
}

export { displayWidth, padStartDisplay };
