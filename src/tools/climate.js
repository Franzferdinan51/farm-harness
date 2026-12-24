// Global climate normals computed from the Open-Meteo ERA5 reanalysis archive.
// Gives users outside the US (where CropGraph/USDA/SSURGO don't apply) real,
// source-named frost dates, a USDA-scale hardiness zone estimate, and
// climate-normal GDD harvest predictions. Everything says how it was made.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { fetchJson, round1, ToolError, addDays, slugify } from "../util.js";
import { hemisphereFor } from "../region.js";

const ARCHIVE = "https://archive-api.open-meteo.com/v1/archive";
const CROPS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "knowledge", "crops.json");
let bundledCache = null;
function findBundled(query) {
  if (!bundledCache) bundledCache = JSON.parse(readFileSync(CROPS_PATH, "utf8")).crops;
  const q = String(query).toLowerCase().trim();
  const slug = slugify(query);
  return (
    bundledCache.find((c) => c.slug === slug || c.commonName.toLowerCase() === q || c.scientificName.toLowerCase() === q) ||
    bundledCache.find((c) => c.commonName.toLowerCase().includes(q) || c.slug.includes(slug))
  );
}

/** USDA hardiness zone from an average annual minimum temperature (°F). */
export function zoneFromMinTempF(minF) {
  const f = Number(minF);
  if (!Number.isFinite(f)) return null;
  const step = Math.max(0, Math.min(25, Math.floor((f + 60) / 5)));
  const zoneNumber = Math.max(1, Math.min(13, Math.floor(step / 2) + 1));
  const subzone = step % 2 === 0 ? "a" : "b";
  const baseF = -60 + (zoneNumber - 1) * 10 + (subzone === "b" ? 5 : 0);
  return {
    zone: `${zoneNumber}${subzone}`,
    zoneNumber,
    subzone,
    minTempF: baseF,
    maxTempF: baseF + 5,
    system: "USDA hardiness zone scale",
  };
}

const dayOfYear = (mmdd) => {
  const [m, d] = mmdd.split("-").map(Number);
  const ref = new Date(Date.UTC(2001, m - 1, d));
  return Math.round((ref - Date.UTC(2001, 0, 1)) / 86400000) + 1; // 1..365
};
const mmddFromDayOfYear = (n) => {
  const d = new Date(Date.UTC(2001, 0, 1) + (n - 1) * 86400000);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
};
const median = (arr) => {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
};

/**
 * Frost statistics from daily minimum temperatures (°C).
 * Hemisphere-aware:
 *   north: spring = Jan-Jun (last ≤0°C), autumn = Jul-Dec (first ≤0°C)
 *   south: spring (end of winter) = Jul-Dec (last ≤0°C), autumn = Jan-Jun (first ≤0°C)
 * Returns median last-spring and first-fall dates (MM-DD), season length,
 * year spread, and a frost-free flag when no ≤0°C day occurred.
 */
export function computeFrostStats(dates, minsC, { hemisphere = "north" } = {}) {
  const byYear = new Map();
  for (let i = 0; i < dates.length; i++) {
    const t = minsC[i];
    if (t === null || t === undefined || !Number.isFinite(Number(t))) continue;
    const y = dates[i].slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push({ mmdd: dates[i].slice(5), min: Number(t) });
  }
  const lastSprings = [];
  const firstFalls = [];
  const seasonDays = [];
  const annualMins = [];
  const yearsUsed = [];
  const hemi = hemisphere === "south" ? "south" : "north";
  const inFirstHalf = (mmdd) => mmdd <= "06-30";

  for (const [year, rows] of [...byYear.entries()].sort()) {
    if (rows.length < 300) continue; // need a full year
    yearsUsed.push(Number(year));
    annualMins.push(Math.min(...rows.map((r) => r.min)));
    const cold = rows.filter((r) => r.min <= 0);
    if (!cold.length) continue;
    const firstHalf = cold.filter((r) => inFirstHalf(r.mmdd)).map((r) => r.mmdd).sort();
    const secondHalf = cold.filter((r) => !inFirstHalf(r.mmdd)).map((r) => r.mmdd).sort();
    if (hemi === "north") {
      const ls = firstHalf.at(-1) || null;
      const ff = secondHalf[0] || null;
      if (ls) lastSprings.push(ls);
      if (ff) firstFalls.push(ff);
      if (ls && ff) {
        seasonDays.push(dayOfYear(ff) - dayOfYear(ls));
      }
    } else {
      // Southern hemisphere: last frost of the cold season sits in Jul-Dec
      // (end of winter), first frost of the next cold season in Jan-Jun.
      const ls = secondHalf.at(-1) || null;
      const ff = firstHalf[0] || null;
      if (ls) lastSprings.push(ls);
      if (ff) firstFalls.push(ff);
      if (ls) seasonDays.push(365 - dayOfYear(ls) + 0); // placeholder, refined below
    }
  }
  // Southern season length needs last-spring of year Y paired with first-fall of year Y+1.
  if (hemi === "south") {
    seasonDays.length = 0;
    const ys = yearsUsed.map(String);
    for (const y of ys) {
      const rows = byYear.get(y) || [];
      const nextRows = byYear.get(String(Number(y) + 1)) || [];
      const ls = rows.filter((r) => r.min <= 0 && !inFirstHalf(r.mmdd)).map((r) => r.mmdd).sort().at(-1);
      const ffNext = nextRows.filter((r) => r.min <= 0 && inFirstHalf(r.mmdd)).map((r) => r.mmdd).sort()[0];
      if (ls && ffNext) seasonDays.push(365 - dayOfYear(ls) + dayOfYear(ffNext));
    }
  }

  const medLsDoy = median(lastSprings.map(dayOfYear));
  const medFfDoy = median(firstFalls.map(dayOfYear));
  const frostFree = lastSprings.length === 0 && firstFalls.length === 0;
  const medSeason = median(seasonDays);
  return {
    frostFree,
    lastSpring: medLsDoy ? mmddFromDayOfYear(Math.round(medLsDoy)) : null,
    firstFall: medFfDoy ? mmddFromDayOfYear(Math.round(medFfDoy)) : null,
    seasonDays: frostFree ? 365 : medSeason != null ? Math.round(medSeason) : null,
    lastSpringRange: lastSprings.length
      ? { earliest: [...lastSprings].sort()[0], latest: [...lastSprings].sort().at(-1) }
      : null,
    firstFallRange: firstFalls.length
      ? { earliest: [...firstFalls].sort()[0], latest: [...firstFalls].sort().at(-1) }
      : null,
    annualMinAvgC: annualMins.length ? annualMins.reduce((a, b) => a + b, 0) / annualMins.length : null,
    years: yearsUsed.length,
    hemisphere: hemi,
  };
}

/** Fetch daily tmin/tmax (°C) from the ERA5 archive for a date range. */
export async function era5Daily(lat, lon, startDate, endDate) {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    start_date: startDate,
    end_date: endDate,
    daily: "temperature_2m_min,temperature_2m_max",
    timezone: "auto",
  });
  const data = await fetchJson(`${ARCHIVE}?${params}`, { timeoutMs: 30000 });
  const d = data.daily || {};
  return { time: d.time || [], tminC: d.temperature_2m_min || [], tmaxC: d.temperature_2m_max || [] };
}

/**
 * Frost dates + hardiness zone computed from the last `years` complete years
 * of ERA5 reanalysis at this coordinate. Global, keyless.
 */
export async function climateFrostDates(lat, lon, { years = 10 } = {}) {
  const n = Math.max(3, Math.min(30, Number(years) || 10));
  const endYear = new Date().getUTCFullYear() - 1;
  const startYear = endYear - n + 1;
  const hemi = hemisphereFor(lat) || "north";
  let daily;
  try {
    daily = await era5Daily(lat, lon, `${startYear}-01-01`, `${endYear}-12-31`);
  } catch (err) {
    throw new ToolError(`ERA5 archive request failed: ${err.message}`, "climate_archive_error");
  }
  if (!daily.time.length) {
    throw new ToolError("ERA5 archive returned no daily data for this coordinate", "climate_archive_empty");
  }
  const stats = computeFrostStats(daily.time, daily.tminC, { hemisphere: hemi });
  const zone = stats.annualMinAvgC != null ? zoneFromMinTempF(round1((stats.annualMinAvgC * 9) / 5 + 32)) : null;
  return {
    ok: true,
    source: `computed from ERA5 reanalysis daily minimums, ${stats.years} years ${startYear}-${endYear} (Open-Meteo archive)`,
    method: "era5-normals",
    coordinates: { latitude: Number(lat), longitude: Number(lon) },
    zone: zone
      ? { ...zone, minTempF: zone.minTempF, maxTempF: zone.maxTempF, source: "era5-normals" }
      : null,
    frostDates: {
      zone: zone?.zone || null,
      lastSpring: stats.lastSpring,
      firstFall: stats.firstFall,
      seasonDays: stats.seasonDays,
    },
    seasonDays: stats.seasonDays,
    frostFree: stats.frostFree,
    lastSpringRange: stats.lastSpringRange,
    firstFallRange: stats.firstFallRange,
    years: stats.years,
    hemisphere: hemi,
    confidence: "moderate",
    note:
      "Estimated from gridded reanalysis averages, not an official national zone map or station record. " +
      "Frost dates shift year to year and by microclimate — treat as a planning average" +
      (stats.frostFree ? ". No air frost (≤0°C) was recorded in these years." : "") + ".",
  };
}

/**
 * Climate-normal GDD harvest prediction from ERA5 reanalysis — the global
 * counterpart to CropGraph's NOAA-normals /api/gdd (US only).
 */
export async function climateGddPredict(lat, lon, crop, plantDate, { years = 5 } = {}) {
  if (!plantDate || !/^\d{4}-\d{2}-\d{2}$/.test(plantDate)) {
    throw new ToolError("gdd_predict needs plantDate as YYYY-MM-DD", "bad_args");
  }
  const bundled = findBundled(crop);
  if (bundled && (!bundled.gddToMaturity || bundled.gddToMaturity === 0 || bundled.indoorOnly)) {
    return {
      ok: false,
      error: `${bundled.commonName} is harvested by size (microgreen/shoot), not by accumulated heat — no GDD-to-maturity value exists. Grow it indoors on a tray and cut at the size in crop_info (${bundled.slug}).`,
      code: "no_gdd",
      crop,
      commonName: bundled.commonName,
      method: "era5-gdd-normals",
      notes: bundled.notes,
    };
  }
  const baseF = bundled?.gddBaseF ?? 50;
  const baseC = ((baseF - 32) * 5) / 9;
  const targetRaw = bundled?.gddToMaturity;
  const target = typeof targetRaw === "object" && targetRaw
    ? { min: targetRaw.min ?? 1200, max: targetRaw.max ?? 1800 }
    : { min: typeof targetRaw === "number" ? targetRaw : 1200, max: typeof targetRaw === "number" ? Math.round(targetRaw * 1.4) : 1800 };

  const n = Math.max(2, Math.min(10, Number(years) || 5));
  const plantYear = Number(plantDate.slice(0, 4));
  const endYear = Math.min(new Date().getUTCFullYear() - 1, plantYear + 1);
  const startYear = endYear - n + 1;
  let daily;
  try {
    daily = await era5Daily(lat, lon, `${startYear}-01-01`, `${endYear}-12-31`);
  } catch (err) {
    throw new ToolError(`ERA5 archive request failed: ${err.message}`, "climate_archive_error");
  }
  if (!daily.time.length) throw new ToolError("ERA5 archive returned no daily data for this coordinate", "climate_archive_empty");

  // Index by date for O(1) lookups.
  const idx = new Map();
  daily.time.forEach((d, i) => idx.set(d, i));
  const harvestMin = [];
  const harvestMax = [];
  const seasonTries = [];
  for (let y = startYear; y <= endYear; y++) {
    const tryYear = y;
    const start = `${tryYear}${plantDate.slice(4)}`;
    if (!idx.has(start)) continue;
    let cum = 0;
    let hitMin = null;
    let hitMax = null;
    let gddTotal = 0;
    for (let k = 0; k < 365; k++) {
      const date = addDays(start, k);
      const i = idx.get(date);
      if (i === undefined) break;
      const tmin = daily.tminC[i];
      const tmax = daily.tmaxC[i];
      if (tmin == null || tmax == null) continue;
      const meanC = (tmin + tmax) / 2;
      const gdd = Math.max(0, meanC - baseC);
      gddTotal += gdd;
      cum += gdd;
      if (hitMin === null && cum >= target.min) hitMin = date;
      if (hitMax === null && cum >= target.max) hitMax = date;
    }
    // Offsets in days from sowing keep the calendar year honest across New Year
    // (southern-hemisphere summer harvests and fall-planted crops wrap into plantYear+1).
    harvestMin.push(hitMin ? { date: hitMin, offset: Math.round((Date.parse(hitMin) - Date.parse(start)) / 86400000) } : null);
    harvestMax.push(hitMax ? { date: hitMax, offset: Math.round((Date.parse(hitMax) - Date.parse(start)) / 86400000) } : null);
    seasonTries.push({ year: tryYear, gddTotal: round1(gddTotal) });
  }
  const minOk = harvestMin.filter(Boolean);
  const maxOk = harvestMax.filter(Boolean);
  // Turn a median day-offset from sowing into a full YYYY-MM-DD date.
  const startRef = `${plantYear}${plantDate.slice(4)}`;
  const medianHarvestDate = (arr) => {
    const m = median(arr.map((x) => x.offset));
    return m == null || !Number.isFinite(m) ? null : addDays(startRef, Math.max(0, Math.round(m)));
  };
  const out = {
    ok: true,
    source: `computed from ERA5 reanalysis normals ${startYear}-${endYear} via Open-Meteo archive${bundled ? " + bundled crop GDD targets" : ""}`,
    method: "era5-gdd-normals",
    crop,
    commonName: bundled?.commonName || crop,
    plantDate,
    location: { latitude: Number(lat), longitude: Number(lon), hemisphere: hemisphereFor(lat) },
    gddModel: {
      baseTempF: baseF,
      gddToMaturity: target,
      notes:
        (bundled ? `From the bundled crop record (${bundled.commonName}).` : "No bundled crop record — generic defaults (base 50°F, 1200-1800 GDD). Use crop_info for better numbers.") +
        (bundled?.perennial ? " Perennial crop: GDD counts the first season from planting; trees/vines take years to reach cropping size (see crop_info notes)." : "") +
        (bundled?.category === "cannabis" ? " Cannabis/hemp: days and GDD vary widely by variety (autoflower, CBD, fiber vs grain) — check local rules before planting." : ""),
    },
    prediction: {
      estimatedHarvestEarliest: minOk.length ? medianHarvestDate(minOk) : null,
      estimatedHarvestLatest: maxOk.length ? medianHarvestDate(maxOk) : null,
      confidence: minOk.length >= 3 ? "moderate" : "low",
      yearsEvaluated: seasonTries.length,
      note:
        "Median harvest date across reanalysis years at the same calendar plant date. Reanalysis averages, not a station forecast; a cold or hot year will differ.",
    },
  };
  return out;
}
