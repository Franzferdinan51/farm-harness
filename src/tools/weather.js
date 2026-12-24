// Weather, alerts, geocoding, frost/zone — all keyless public APIs:
// Open-Meteo (forecast + geocoding), NWS api.weather.gov (US alerts),
// CropGraph (zone + frost dates).

import { fetchJson, fetchText, cToF, round1, ToolError } from "../util.js";
import { alertRouting, US_CODES, inConus, normalizeCountryCode } from "../region.js";
import { climateFrostDates } from "./climate.js";

export async function geocode(place, { count = 1, country = "" } = {}) {
  const params = new URLSearchParams({
    name: place,
    count: String(count),
    language: "en",
    format: "json",
  });
  if (country) params.set("country", country);
  const data = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?${params}`);
  const seen = new Set();
  const results = [];
  for (const r of data.results || []) {
    const row = {
      name: r.name,
      latitude: r.latitude,
      longitude: r.longitude,
      country: r.country,
      countryCode: r.country_code || "",
      admin1: r.admin1,
      admin2: r.admin2,
      timezone: r.timezone,
      population: r.population ?? null,
    };
    // Open-Meteo sometimes returns the same settlement twice (e.g. a suburb + the place).
    const key = `${row.name}|${row.admin1 || ""}|${row.countryCode}|${Number(row.latitude).toFixed(2)}|${Number(row.longitude).toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(row);
  }
  return { ok: true, source: "Open-Meteo geocoding", query: place, results };
}

export async function weatherForecast(lat, lon, { days = 7, units = "fahrenheit" } = {}) {
  const d = Math.min(Math.max(days, 1), 16);
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    daily: "temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,et0_fao_evapotranspiration,weather_code,uv_index_max,sunrise,sunset",
    current: "temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,apparent_temperature,dew_point_2m,uv_index,wind_gusts_10m,cloud_cover",
    timezone: "auto",
    forecast_days: String(d),
  });
  const data = await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`);
  const imperial = units === "fahrenheit";
  const conv = (c) => (imperial ? round1(cToF(c)) : round1(c));
  const daily = (data.daily?.time || []).map((date, i) => ({
    date,
    maxTemp: conv(data.daily.temperature_2m_max[i]),
    minTemp: conv(data.daily.temperature_2m_min[i]),
    unit: imperial ? "F" : "C",
    precipitationProbabilityPct: data.daily.precipitation_probability_max?.[i] ?? null,
    precipitationMm: data.daily.precipitation_sum?.[i] ?? null,
    et0Mm: data.daily.et0_fao_evapotranspiration?.[i] ?? null,
    weatherCode: data.daily.weather_code?.[i] ?? null,
    uvIndexMax: data.daily.uv_index_max?.[i] ?? null,
    sunrise: data.daily.sunrise?.[i] ?? null,
    sunset: data.daily.sunset?.[i] ?? null,
    frostRisk: imperial
      ? data.daily.temperature_2m_min[i] <= 0 // 32F in C
      : data.daily.temperature_2m_min[i] <= 0,
  }));
  const current = data.current
    ? {
        time: data.current.time,
        temperature: conv(data.current.temperature_2m),
        unit: imperial ? "F" : "C",
        apparentTemperature: data.current.apparent_temperature != null ? conv(data.current.apparent_temperature) : null,
        dewPoint: data.current.dew_point_2m != null ? conv(data.current.dew_point_2m) : null,
        relativeHumidityPct: data.current.relative_humidity_2m,
        precipitationMm: data.current.precipitation,
        windSpeed: data.current.wind_speed_10m, // km/h as returned
        windUnit: "km/h",
        windGust: data.current.wind_gusts_10m ?? null,
        uvIndex: data.current.uv_index ?? null,
        cloudCoverPct: data.current.cloud_cover ?? null,
      }
    : null;
  return {
    ok: true,
    source: "Open-Meteo",
    location: { latitude: data.latitude, longitude: data.longitude, timezone: data.timezone },
    current,
    daily,
    frostRiskDays: daily.filter((x) => x.frostRisk).map((x) => x.date),
    note: "Forecast, not observation. ET0 is reference evapotranspiration (mm/day).",
  };
}

const stripTags = (s) =>
  String(s || "")
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

async function nwsAlerts(lat, lon) {
  const data = await fetchJson(`https://api.weather.gov/alerts/active?point=${lat},${lon}`, {
    headers: { "User-Agent": "farm-harness/0.4 (local farm assistant)" },
  });
  const features = (data.features || []).map((f) => ({
    headline: f.properties?.headline,
    area: f.properties?.areaDesc,
    severity: f.properties?.severity,
    event: f.properties?.event,
    effective: f.properties?.effective,
    expires: f.properties?.expires,
    description: (f.properties?.description || "").slice(0, 800),
  }));
  return { ok: true, source: "NWS api.weather.gov", coverage: "point", count: features.length, alerts: features };
}

async function ecccAlerts(lat, lon, routing) {
  const pad = 0.75;
  const bbox = `${Number(lon) - pad},${Number(lat) - pad},${Number(lon) + pad},${Number(lat) + pad}`;
  const url = `https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=50&bbox=${bbox}`;
  const data = await fetchJson(url, { timeoutMs: 20000 });
  const now = Date.now();
  const alerts = (data.features || [])
    .filter((f) => {
      const ex = f.properties?.expiration_datetime || f.properties?.event_end_datetime;
      return !ex || Date.parse(ex) > now - 3600 * 1000;
    })
    .map((f) => {
      const p = f.properties || {};
      return {
        event: p.alert_name_en || p.alert_short_name_en || p.alert_type,
        type: p.alert_type,
        headline: p.alert_short_name_en || p.alert_name_en,
        area: p.feature_name_en || p.province,
        severity: p.risk_colour_en || null,
        effective: p.validity_datetime || p.publication_datetime,
        expires: p.expiration_datetime || p.event_end_datetime,
        description: String(p.alert_text_en || "").slice(0, 800),
        impact: p.impact_en || null,
      };
    });
  return {
    ok: true,
    source: "Environment and Climate Change Canada — GeoMet weather-alerts",
    coverage: "bbox",
    count: alerts.length,
    alerts: alerts.slice(0, 20),
    note: "Alerts within about 0.75° (~80 km) of the coordinate; check the area name against where you are.",
  };
}

async function meteoalarmAlerts(slug, routing, { region = "" } = {}) {
  const url = `https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-${slug}`;
  const xml = await fetchText(url, { timeoutMs: 20000 });
  const entries = xml
    .split("<entry>")
    .slice(1)
    .map((chunk) => {
      const grab = (tag) => {
        const m = chunk.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
        return m ? stripTags(m[1]) : "";
      };
      return {
        event: grab("cap:event"),
        area: grab("cap:areaDesc"),
        severity: grab("cap:severity"),
        effective: grab("cap:onset") || grab("cap:effective"),
        expires: grab("cap:expires"),
        headline: grab("title") || grab("cap:event"),
        description: (grab("cap:instruction") || grab("cap:description") || grab("content")).slice(0, 800),
        instruction: grab("cap:instruction") || null,
      };
    })
    .filter((e) => e.event);
  const now = Date.now();
  const live = entries.filter((e) => !e.expires || Date.parse(e.expires) > now);
  const norm = (s) => String(s || "").toLowerCase();
  const regionMatches = region
    ? live.filter((e) => norm(e.area).includes(norm(region)) || norm(e.description).includes(norm(region)))
    : [];
  const alerts = (regionMatches.length ? regionMatches : live).slice(0, 25);
  return {
    ok: true,
    source: routing.label,
    coverage: regionMatches.length ? "area-match" : "national",
    count: alerts.length,
    alerts,
    note: regionMatches.length
      ? routing.note
      : `${routing.note || ""} Showing the whole national feed${region ? ` — no entry named "${region}" in the area text` : ""}.`,
  };
}

/**
 * Active official weather alerts for any coordinate.
 * US: NWS · Canada: ECCC GeoMet · Europe (31 countries): Meteoalarm ·
 * elsewhere: honest "no feed wired" with the national-service hint.
 */
export async function weatherAlerts(lat, lon, { countryCode = "", region = "" } = {}) {
  const routing = alertRouting(countryCode, lat, lon);
  try {
    if (routing.provider === "nws") return await nwsAlerts(lat, lon);
    if (routing.provider === "eccc") return await ecccAlerts(lat, lon, routing);
    if (routing.provider === "meteoalarm") return await meteoalarmAlerts(routing.slug, routing, { region });
  } catch (err) {
    return {
      ok: false,
      source: routing.label,
      provider: routing.provider,
      error: `Alert feed request failed: ${err.message}`,
      note: "The feed is optional/third-party; weather_forecast still shows the outlook.",
    };
  }
  return {
    ok: true,
    source: routing.label,
    provider: "none",
    coverage: "none",
    count: 0,
    alerts: [],
    note: routing.note,
  };
}

export async function frostDates(lat, lon, { countryCode = "" } = {}) {
  const code = normalizeCountryCode(countryCode);
  const us = US_CODES.has(code) || (!code && inConus(lat, lon));
  if (us) {
    try {
      const data = await fetchJson(`https://api.cropgraph.com/api/zone?lat=${lat}&lng=${lon}`);
      return {
        ok: true,
        source: "CropGraph (USDA 2023 hardiness zones / NOAA frost normals)",
        method: "usda-cropgraph",
        coordinates: data.coordinates,
        zone: data.zone,
        frostDates: data.frostDates,
        seasonDays: data.seasonDays,
        climateType: data.climateType,
      };
    } catch (err) {
      // US lookup failed — use the global ERA5 computation (better than a latitude guess).
      try {
        const global = await climateFrostDates(lat, lon);
        global.usSurveyNote = `USDA/CropGraph zone lookup failed (${err.message}); using computed ERA5 normals instead.`;
        return global;
      } catch (err2) {
        const zoneNumber = Math.min(11, Math.max(1, Math.round(12 - (lat - 25) * 0.32)));
        return {
          ok: true,
          source: "offline estimate (CropGraph and ERA5 both unreachable) — LOW CONFIDENCE",
          warning: "Live zone lookup failed. This is a rough latitude-only estimate, not a USDA zone. Verify before making planting decisions.",
          estimate: { zoneApprox: `${zoneNumber}`, latitude: lat },
          error: `${err.message}; ${err2.message}`,
        };
      }
    }
  }
  // Outside the US (USDA zones / CropGraph frost normals don't apply): compute from ERA5.
  return climateFrostDates(lat, lon);
}

/** Hourly forecast temperatures for GDD work (Open-Meteo, 16 days max). */
export async function forecastHourlyTemps(lat, lon, { days = 16 } = {}) {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    hourly: "temperature_2m",
    timezone: "auto",
    forecast_days: String(Math.min(Math.max(days, 1), 16)),
  });
  const data = await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`);
  return { times: data.hourly?.time || [], tempsC: data.hourly?.temperature_2m || [], timezone: data.timezone };
}
