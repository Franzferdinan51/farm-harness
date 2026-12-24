// Soil + air connectors: CropGraph's SSURGO soil profile, Open-Meteo
// modelled soil moisture, and Open-Meteo air quality.

import { fetchJson, ToolError, round1, round2 } from "../util.js";
import { US_CODES, inConus, normalizeCountryCode } from "../region.js";

function textureClass(sand, clay, silt) {
  if (sand == null || clay == null || silt == null) return null;
  if (clay >= 40) return silt >= 40 ? "Silty clay" : sand >= 45 ? "Sandy clay" : "Clay";
  if (clay >= 27) return silt >= 40 ? "Silty clay loam" : sand >= 45 ? "Sandy clay loam" : "Clay loam";
  if (clay >= 20) return silt >= 53 ? "Silt loam" : sand >= 45 ? "Sandy clay loam" : "Loam";
  if (silt >= 80) return "Silt";
  if (silt >= 50) return "Silt loam";
  if (sand >= 85) return "Sand";
  if (sand >= 70) return "Loamy sand";
  if (sand >= 52 || clay >= 7) return "Sandy loam";
  return "Loam";
}

function phNote(ph) {
  if (ph == null) return null;
  if (ph < 5.0) return "Strongly acidic — many vegetables struggle; lime may be needed.";
  if (ph < 5.8) return "Acidic — fine for blueberries, potatoes, conifers; most vegetables prefer a bit higher.";
  if (ph < 6.6) return "Slightly acidic — good all-round range for most crops.";
  if (ph <= 7.3) return "Neutral — good for most vegetables and many fruits.";
  if (ph <= 8.4) return "Alkaline — iron/zinc/manganese availability drops; some crops may show chlorosis.";
  return "Strongly alkaline — nutrient lock-up likely; choosing adapted crops or adding organic matter helps.";
}

const DIR_NAMES = { N: "north", NE: "north-east", E: "east", SE: "south-east", S: "south", SW: "south-west", W: "west", NW: "north-west" };

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Global soil profile from ISRIC SoilGrids 250 m (0-5 cm, mean prediction).
 * Used outside the US (SSURGO is US-only) or when CropGraph/SSURGO fails.
 */
export async function soilGridsProfile(lat, lon) {
  const attempt = async (la, lo, timeoutMs = 25000) => {
    const params = new URLSearchParams({ lon: String(lo), lat: String(la), depth: "0-5cm", value: "mean" });
    for (const p of ["phh2o", "sand", "clay", "silt", "soc", "nitrogen"]) params.append("property", p);
    const data = await fetchJson(`https://rest.isric.org/soilgrids/v2.0/properties/query?${params}`, { timeoutMs });
    const layers = data?.properties?.layers || [];
    const raw = {};
    for (const l of layers) raw[l.name] = l.depths?.find((d) => d.label === "0-5cm")?.values?.mean ?? null;
    return raw;
  };
  const summarize = (raw) => ({
    ph: raw.phh2o != null ? round2(raw.phh2o / 10) : null,
    sand: raw.sand != null ? Math.round(raw.sand / 10) : null,
    clay: raw.clay != null ? Math.round(raw.clay / 10) : null,
    silt: raw.silt != null ? Math.round(raw.silt / 10) : null,
    soc: raw.soc != null ? round1(raw.soc / 10) : null, // dg/kg -> g/kg
    nitrogen: raw.nitrogen != null ? round2(raw.nitrogen / 100) : null, // cg/kg -> g/kg
  });
  let raw;
  try {
    raw = await attempt(lat, lon);
  } catch (err) {
    return { ok: false, source: "ISRIC SoilGrids 250 m", error: `SoilGrids request failed: ${err.message}.` };
  }
  let vals = summarize(raw);
  let usedLat = lat;
  let usedLon = lon;
  let gapKm = null;
  let gapDir = null;
  if (vals.ph == null && vals.sand == null) {
    // SoilGrids is a 250 m grid and has data gaps (cities, water, ice, and patchy
    // no-data cells — observed around Beijing, Tokyo, Delhi, Iowa…). Probe a
    // small ring around the point, nearest-first, and only accept a close cell.
    const DIRS = [["N", 1, 0], ["NE", 0.7, 0.7], ["E", 0, 1], ["SE", -0.7, 0.7], ["S", -1, 0], ["SW", -0.7, -0.7], ["W", 0, -1], ["NW", 0.7, -0.7]];
    // Probe nearest ring first, then wider (~2 km, ~9 km, ~22 km). Each ring is one
    // parallel burst; stop at the first ring that has any data so the result is the
    // closest available cell. The service occasionally returns all-null payloads
    // even where data exists, so a cell gap is reported honestly, never filled with a guess.
    const ringStart = Date.now();
    outer: for (const r of [0.02, 0.08, 0.2]) {
      if (Date.now() - ringStart > 12000) break; // keep interactive soil lookups bounded
      const settled = await Promise.allSettled(
        DIRS.map(([dir, ns, ew]) => attempt(Number(lat) + ns * r, Number(lon) + ew * r, 5000)),
      );
      let best = null;
      for (let i = 0; i < settled.length; i++) {
        if (settled[i].status !== "fulfilled") continue;
        const v2 = summarize(settled[i].value);
        if (v2.ph == null && v2.sand == null) continue;
        const la2 = Number(lat) + DIRS[i][1] * r;
        const lo2 = Number(lon) + DIRS[i][2] * r;
        const km = haversineKm(lat, lon, la2, lo2);
        if (!best || km < best.km) best = { km, dir: DIRS[i][0], la: la2, lo: lo2, vals: v2 };
      }
      if (best) {
        vals = best.vals;
        usedLat = best.la;
        usedLon = best.lo;
        gapKm = round1(best.km);
        gapDir = best.dir;
        break outer;
      }
    }
  }
  const nudged = usedLat !== lat || usedLon !== lon;
  if (vals.ph == null && vals.sand == null) {
    return {
      ok: false,
      source: "ISRIC SoilGrids 250 m",
      error:
        `SoilGrids has no data at ${lat},${lon} (or within ~22 km). The 250 m grid has real gaps — cities, water, ice and patchy no-data cells — ` +
        "so this is a source gap, not a statement about your soil. A local soil test kit or your national soil survey will be more reliable.",
    };
  }
  const texture = textureClass(vals.sand, vals.clay, vals.silt);
  const interpretation = [texture ? `Approx. USDA texture: ${texture}.` : null, phNote(vals.ph)].filter(Boolean).join(" ");
  return {
    ok: true,
    source: "ISRIC SoilGrids 250 m (global, 0-5 cm depth, mean prediction)",
    coverage: "global",
    method: "soilgrids",
    coordinates: {
      latitude: round2(usedLat),
      longitude: round2(usedLon),
      nudged,
      ...(nudged ? { offsetKm: gapKm, direction: gapDir, requested: { latitude: round2(lat), longitude: round2(lon) } } : {}),
    },
    ph: vals.ph,
    texture,
    sandPct: vals.sand,
    clayPct: vals.clay,
    siltPct: vals.silt,
    organicCarbonPct: vals.soc != null ? round2(vals.soc / 10) : null,
    organicCarbonGkg: vals.soc,
    nitrogenGkg: vals.nitrogen,
    interpretation,
    note:
      "Global 250 m modelled prediction, not a field survey. Texture class is approximate " +
      "(from sand/clay/silt percentages). Confirm pH and nutrients with your own soil test." +
      (nudged
        ? ` SoilGrids had a grid gap at your exact coordinate; this is the nearest cell with data (~${gapKm} km ${DIR_NAMES[gapDir] || gapDir} at ${round2(usedLat)},${round2(usedLon)}) — treat it as a regional value, not your plot.`
        : ""),
  };
}

export async function soilProfile(lat, lon, { countryCode = "" } = {}) {
  const code = normalizeCountryCode(countryCode);
  const us = US_CODES.has(code) || (!code && inConus(lat, lon));
  if (us) {
    try {
      const data = await fetchJson(`https://api.cropgraph.com/api/soil?lat=${lat}&lng=${lon}`);
      if (!data || data.error) throw new Error(data?.message || "no soil record");
      return { ok: true, source: "CropGraph (USDA NRCS SSURGO via SDA REST)", ...data };
    } catch (err) {
      // SSURGO can be missing even in the US (urban, islands); fall back to the global grid.
      const global = await soilGridsProfile(lat, lon);
      if (global.ok) {
        global.usSurveyNote = `USDA SSURGO lookup failed (${err.message}); showing SoilGrids instead.`;
        return global;
      }
      return {
        ok: false,
        source: "CropGraph / SoilGrids",
        error: `Soil lookup failed: ${err.message}. ${global.error}`,
      };
    }
  }
  return soilGridsProfile(lat, lon);
}

export async function soilMoisture(lat, lon, { days = 3 } = {}) {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    hourly: "soil_moisture_0_to_1cm,soil_moisture_3_to_9cm,soil_moisture_9_to_27cm,soil_moisture_27_to_81cm",
    timezone: "auto",
    forecast_days: String(Math.min(Math.max(days, 1), 16)),
  });
  const data = await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`);
  const times = data.hourly?.time || [];
  const pick = (key) => data.hourly?.[key] || [];
  const latest = (arr) => (arr.length ? arr[arr.length - 1] : null);
  const meanOfLast24 = (arr) => {
    const slice = arr.slice(-24);
    return slice.length ? round2(slice.reduce((a, b) => a + b, 0) / slice.length) : null;
  };
  const layers = {
    "0-1cm": { latest: latest(pick("soil_moisture_0_to_1cm")), last24hMean: meanOfLast24(pick("soil_moisture_0_to_1cm")) },
    "3-9cm": { latest: latest(pick("soil_moisture_3_to_9cm")), last24hMean: meanOfLast24(pick("soil_moisture_3_to_9cm")) },
    "9-27cm": { latest: latest(pick("soil_moisture_9_to_27cm")), last24hMean: meanOfLast24(pick("soil_moisture_9_to_27cm")) },
    "27-81cm": { latest: latest(pick("soil_moisture_27_to_81cm")), last24hMean: meanOfLast24(pick("soil_moisture_27_to_81cm")) },
  };
  const top = layers["0-1cm"].latest;
  return {
    ok: true,
    source: "Open-Meteo (modelled soil moisture, volumetric m³/m³)",
    asOf: times.at(-1) || null,
    layers,
    interpretation:
      top === null
        ? "No data"
        : top < 0.12
          ? "Topsoil looks dry by model estimate — check with a finger test before irrigating."
          : top < 0.25
            ? "Topsoil moisture looks moderate by model estimate."
            : "Topsoil looks wet by model estimate.",
    note: "Modelled, not measured. Confirm with a soil probe or finger test. Soil type changes what these numbers mean.",
  };
}

const AQI_CATEGORIES = [
  [50, "Good"],
  [100, "Moderate"],
  [150, "Unhealthy for sensitive groups"],
  [200, "Unhealthy"],
  [300, "Very unhealthy"],
  [Infinity, "Hazardous"],
];

export async function airQuality(lat, lon) {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: "us_aqi,pm2_5,pm10,ozone",
    timezone: "auto",
  });
  const data = await fetchJson(`https://air-quality-api.open-meteo.com/v1/air-quality?${params}`);
  const cur = data.current || {};
  const aqi = cur.us_aqi ?? null;
  return {
    ok: true,
    source: "Open-Meteo air quality",
    asOf: cur.time || null,
    usAqi: aqi,
    category: aqi === null ? null : (AQI_CATEGORIES.find(([max]) => aqi <= max)?.[1] ?? "Unknown"),
    pm2_5: cur.pm2_5 ?? null,
    pm10: cur.pm10 ?? null,
    ozone: cur.ozone ?? null,
    note: "Useful for deciding whether to work outdoors, spray, or harvest leafy greens. High ozone/PM often coincides with hot, dry afternoons.",
  };
}
