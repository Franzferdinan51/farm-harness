// Crop facts: live from CropGraph (5,006 crops, no key) when reachable,
// otherwise the bundled offline catalog in src/knowledge/crops.json.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { fetchJson, slugify, keywordScore, addDays, mmddToDate, todayISO } from "../util.js";
import { US_CODES, inConus, normalizeCountryCode } from "../region.js";

const CROPS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "knowledge", "crops.json");
let bundledCache = null;
function bundled() {
  if (!bundledCache) bundledCache = JSON.parse(readFileSync(CROPS_PATH, "utf8")).crops;
  return bundledCache;
}

export function findBundled(query) {
  const q = String(query).toLowerCase().trim();
  const slug = slugify(query);
  return bundled().find(
    (c) => c.slug === slug || c.commonName.toLowerCase() === q || c.scientificName.toLowerCase() === q,
  ) || bundled().find((c) => c.commonName.toLowerCase().includes(q) || c.slug.includes(slug));
}

export async function cropInfo(name) {
  const slug = slugify(name);
  try {
    const data = await fetchJson(`https://api.cropgraph.com/api/crop/${encodeURIComponent(slug)}`);
    if (!data?.crop) throw new Error("no crop record");
    return { ok: true, source: "CropGraph", crop: data.crop };
  } catch {
    const local = findBundled(name);
    if (local) return { ok: true, source: "bundled offline catalog (CropGraph unreachable)", crop: local };
    return {
      ok: false,
      error: `No crop record found for "${name}". Try a common name (tomato, kale, sweet corn) or crop_search.`,
    };
  }
}

export async function cropSearch(query, { limit = 8 } = {}) {
  try {
    const data = await fetchJson(
      `https://api.cropgraph.com/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
    const results = (data.results || data.crops || data || []).slice(0, limit);
    if (Array.isArray(results) && results.length) return { ok: true, source: "CropGraph", query, results };
    throw new Error("empty");
  } catch {
    const scored = bundled()
      .map((c) => ({ c, s: keywordScore(query, `${c.commonName} ${c.scientificName} ${c.slug}`) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((x) => x.c);
    return { ok: true, source: "bundled offline catalog (CropGraph unreachable)", query, results: scored };
  }
}

export async function companions(crop, other = "") {
  const slug = slugify(crop);
  try {
    const data = await fetchJson(`https://api.cropgraph.com/api/companions/${encodeURIComponent(slug)}`);
    return { ok: true, source: "CropGraph", crop, ...data };
  } catch {
    const local = findBundled(crop);
    if (!local) return { ok: false, error: `No companion data for "${crop}".` };
    const out = {
      ok: true,
      source: "bundled offline catalog (CropGraph unreachable)",
      crop: local.commonName,
      companions: local.companions,
      antagonists: local.antagonists,
    };
    if (other) {
      const otherLocal = findBundled(other);
      out.pairCheck = otherLocal
        ? {
            other: otherLocal.commonName,
            verdict: local.companions.includes(otherLocal.slug)
              ? "good companion"
              : local.antagonists.includes(otherLocal.slug)
                ? "antagonist — avoid planting together"
                : "no recorded relationship in bundled catalog",
          }
        : { other, verdict: "unknown crop" };
    }
    return out;
  }
}

/** What to plant at a coordinate, right now (CropGraph) with an honest bundled fallback. */
export async function plantingPlan(lat, lon, { countryCode = "" } = {}) {
  const code = normalizeCountryCode(countryCode);
  const us = US_CODES.has(code) || (!code && inConus(lat, lon));
  if (us) {
    try {
      const data = await fetchJson(`https://api.cropgraph.com/api/planting?lat=${lat}&lng=${lon}`);
      return { ok: true, source: "CropGraph", ...data };
    } catch {
      /* fall through to the global frost-date plan below */
    }
  }
  // Global fallback (also covers US when CropGraph is down): compute frost dates
  // from ERA5 normals, then date the bundled crop windows from the last frost.
  try {
    const { climateFrostDates } = await import("./climate.js");
    const frost = await climateFrostDates(lat, lon);
    const year = Number(todayISO().slice(0, 4));
    const today = todayISO();
    const lastSpring = frost.frostDates?.lastSpring || null;
    const firstFall = frost.frostDates?.firstFall || null;
    const hemi = frost.hemisphere || "north";
    let candidates;
    if (lastSpring) {
      const lf = mmddToDate(lastSpring, year);
      let ff = firstFall ? mmddToDate(firstFall, year) : null;
      // Southern hemisphere: first fall frost comes in the calendar year AFTER last spring frost.
      if (ff && ff < lf) ff = mmddToDate(firstFall, year + 1);
      const daysLeft = ff ? Math.round((Date.parse(ff) - Date.parse(lf)) / 86400000) : 200;
      candidates = bundled()
        .filter((c) => !c.perennial && !c.indoorOnly)
        .map((c) => {
          const w = windowsFromLastFrost(c, lastSpring, year);
          return { slug: c.slug, commonName: c.commonName, season: c.season, category: c.category || null, windows: w, daysToHarvest: c.daysToHarvest, frostTolerant: c.frostTolerant };
        })
        // Keep crops whose frost-relative window makes sense in this growing season.
        .filter((c) => {
          const dth = c.daysToHarvest?.min ?? 0;
          if (c.windows.directSow) return dth <= daysLeft + 60;
          if (c.windows.transplant) return dth <= daysLeft;
          return c.frostTolerant;
        })
        .sort((a, b) => (a.daysToHarvest?.min ?? 999) - (b.daysToHarvest?.min ?? 999))
        .slice(0, 14);
    } else {
      // Frost-free tropical/subtropical: cool-season crops are the useful answer.
      candidates = bundled()
        .filter((c) => !c.perennial && !c.indoorOnly)
        .filter((c) => c.season === "cool" || (c.daysToHarvest?.min ?? 200) <= 90)
        .slice(0, 14)
        .map((c) => ({ slug: c.slug, commonName: c.commonName, season: c.season, category: c.category || null, daysToHarvest: c.daysToHarvest, note: "Frost-free climate: year-round window; time it to your wet/dry season." }));
    }
    return {
      ok: true,
      source: "computed from ERA5 climate normals + bundled crop catalog (global plan; CropGraph planting plan is US-only)",
      method: "era5-frost-plan",
      coordinates: { latitude: Number(lat), longitude: Number(lon) },
      hemisphere: hemi,
      frostDates: frost.frostDates,
      zone: frost.zone?.zone || null,
      asOf: today,
      seasonDays: frost.seasonDays,
      candidates,
      note: "Dated windows are relative to the median last-spring frost from ERA5 reanalysis, not an official local planting calendar. Adjust for your microclimate.",
    };
  } catch (err) {
    // Last resort: warm/cool season heuristic by month + bundled catalog.
    const month = Number(todayISO().slice(5, 7));
    const warmSeason = month >= 4 && month <= 9;
    const candidates = bundled()
      .filter((c) => !c.perennial && !c.indoorOnly)
      .filter((c) => (warmSeason ? c.season === "warm" : c.season === "cool"))
      .slice(0, 14)
      .map((c) => ({
        slug: c.slug,
        commonName: c.commonName,
        season: c.season,
        daysToHarvest: c.daysToHarvest,
        note: "Season heuristic only — live planting windows unavailable offline.",
      }));
    return {
      ok: true,
      source: "bundled offline catalog (no live source reachable)",
      warning: "Live planting plan unavailable. Results are a season heuristic, not dated windows.",
      month, warmSeason, candidates,
      error: err.message,
    };
  }
}

/**
 * Compute dated windows for a bundled crop from a last-spring-frost date.
 * Used when CropGraph is down but the user knows (or we looked up) frost dates.
 */
export function windowsFromLastFrost(crop, lastSpringMmdd, year = Number(todayISO().slice(0, 4))) {
  const lastFrost = mmddToDate(lastSpringMmdd, year);
  const out = { crop: crop.commonName, lastSpringFrost: lastFrost };
  if (crop.startIndoorsWeeksBeforeLastFrost) {
    const [lo, hi] = crop.startIndoorsWeeksBeforeLastFrost;
    out.startIndoors = { from: addDays(lastFrost, -hi * 7), to: addDays(lastFrost, -lo * 7) };
  }
  if (crop.transplantDaysAfterLastFrost) {
    const [lo, hi] = crop.transplantDaysAfterLastFrost;
    out.transplant = { from: addDays(lastFrost, lo), to: addDays(lastFrost, hi) };
  }
  if (crop.directSowDaysRelativeToLastFrost) {
    const [lo, hi] = crop.directSowDaysRelativeToLastFrost;
    out.directSow = { from: addDays(lastFrost, lo), to: addDays(lastFrost, hi) };
  }
  if (crop.daysToHarvest) {
    out.daysToHarvest = crop.daysToHarvest;
  }
  return out;
}
