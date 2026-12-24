// Farmers' Almanac connector: the Almanac publishes no API, so this is
// a themed web connector — search their site, fetch the top article(s),
// and return excerpts. Plus an offline moon-phase calculator.
//
// Honesty note built into the tool: lunar-planting lore is tradition,
// not established science. The tool says so when it returns phases.

import { fetchJson, ToolError } from "../util.js";
import { webSearch, webFetch } from "./web.js";

const SYNODIC_DAYS = 29.53058867;
// Known new moon: 2000-01-06 18:14 UTC (Julian date 2451550.1)
const REFERENCE_NEW_MOON_UTC = Date.UTC(2000, 0, 6, 18, 14) / 86400000;

export function moonPhase(dateStr) {
  const d = dateStr ? new Date(`${dateStr}T12:00:00Z`) : new Date();
  if (Number.isNaN(d.getTime())) throw new ToolError("moon_phase date must be YYYY-MM-DD", "bad_args");
  const ageDays = ((d.getTime() / 86400000 - REFERENCE_NEW_MOON_UTC) % SYNODIC_DAYS + SYNODIC_DAYS) % SYNODIC_DAYS;
  const phaseAngle = (ageDays / SYNODIC_DAYS) * 360;
  const names = ["New Moon", "Waxing Crescent", "First Quarter", "Waxing Gibbous", "Full Moon", "Waning Gibbous", "Last Quarter", "Waning Crescent"];
  const index = Math.floor(((ageDays / SYNODIC_DAYS) * 8 + 0.5) % 8);
  const illumination = Math.round((1 - Math.cos((ageDays / SYNODIC_DAYS) * 2 * Math.PI)) / 2 * 1000) / 10;
  return {
    ok: true,
    source: "computed astronomically (synodic month, no API)",
    date: d.toISOString().slice(0, 10),
    phase: names[index],
    moonAgeDays: Math.round(ageDays * 10) / 10,
    illuminationPct: illumination,
    note: "Moon-phase planting (seeds by moon, roots by moon) is a long-standing farming tradition. Scientific evidence for lunar effects on germination is weak — treat phase advice as folklore, not agronomy.",
  };
}

export async function almanacLookup(topic) {
  const search = await webSearch(`site:farmersalmanac.com ${topic}`);
  if (!search.ok || !search.results?.length) {
    return {
      ok: false,
      source: "Farmers' Almanac (web)",
      topic,
      error: search.error || "No Almanac results found for this topic.",
      hint: "The Almanac has no API; web search is best-effort. Try web_search without the site restriction, or web_fetch on a known farmersalmanac.com article.",
    };
  }
  const articles = [];
  for (const r of search.results.slice(0, 2)) {
    try {
      const page = await webFetch(r.url);
      articles.push({ title: page.title || r.title, url: r.url, excerpt: page.text.slice(0, 1200) });
    } catch {
      /* skip unreadable articles */
    }
  }
  return {
    ok: true,
    source: "Farmers' Almanac (web scrape — best effort, may change)",
    topic,
    articles,
    note: "Excerpts from farmersalmanac.com. The Almanac's seasonal and lunar advice mixes practical gardening guidance with tradition; use judgment, and cross-check planting dates with your local frost dates (frost_dates tool).",
  };
}
