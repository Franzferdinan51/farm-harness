// Soil + air connectors: CropGraph's SSURGO soil profile, Open-Meteo
// modelled soil moisture, and Open-Meteo air quality.

import { fetchJson, ToolError, round2 } from "../util.js";

export async function soilProfile(lat, lon) {
  try {
    const data = await fetchJson(`https://api.cropgraph.com/api/soil?lat=${lat}&lng=${lon}`);
    if (!data || data.error) throw new Error(data?.message || "no soil record");
    return { ok: true, source: "CropGraph (USDA NRCS SSURGO via SDA REST)", ...data };
  } catch (err) {
    return {
      ok: false,
      source: "CropGraph",
      error: `Soil lookup failed: ${err.message}. SSURGO coverage may not include this coordinate.`,
    };
  }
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
