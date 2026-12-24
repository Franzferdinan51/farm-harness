// Weather, alerts, geocoding, frost/zone — all keyless public APIs:
// Open-Meteo (forecast + geocoding), NWS api.weather.gov (US alerts),
// CropGraph (zone + frost dates).

import { fetchJson, cToF, round1, ToolError } from "../util.js";

export async function geocode(place, { count = 1, country = "" } = {}) {
  const params = new URLSearchParams({
    name: place,
    count: String(count),
    language: "en",
    format: "json",
  });
  if (country) params.set("country", country);
  const data = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?${params}`);
  const results = (data.results || []).map((r) => ({
    name: r.name,
    latitude: r.latitude,
    longitude: r.longitude,
    country: r.country,
    admin1: r.admin1,
    admin2: r.admin2,
    timezone: r.timezone,
  }));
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

export async function weatherAlerts(lat, lon) {
  // NWS serves CONUS only. Outside that, say so instead of failing weirdly.
  if (lat < 24 || lat > 50 || lon < -125 || lon > -66) {
    return { ok: false, reason: "NWS alerts cover the US only; coordinates are outside CONUS.", source: "NWS" };
  }
  const data = await fetchJson(`https://api.weather.gov/alerts/active?point=${lat},${lon}`, {
    headers: { "User-Agent": "farm-harness/0.1 (local farm assistant)" },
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
  return { ok: true, source: "NWS api.weather.gov", count: features.length, alerts: features };
}

export async function frostDates(lat, lon) {
  try {
    const data = await fetchJson(
      `https://api.cropgraph.com/api/zone?lat=${lat}&lng=${lon}`,
    );
    return {
      ok: true,
      source: "CropGraph (USDA 2023 hardiness zones / NOAA frost normals)",
      coordinates: data.coordinates,
      zone: data.zone,
      frostDates: data.frostDates,
      seasonDays: data.seasonDays,
      climateType: data.climateType,
    };
  } catch (err) {
    // Honest offline fallback: latitude-only estimate, clearly low-confidence.
    // Never present this as a real zone lookup.
    const zoneNumber = Math.min(11, Math.max(1, Math.round(12 - (lat - 25) * 0.32)));
    return {
      ok: true,
      source: "offline estimate (CropGraph unreachable) — LOW CONFIDENCE",
      warning: "Live zone lookup failed. This is a rough latitude-only estimate, not a USDA zone. Verify before making planting decisions.",
      estimate: { zoneApprox: `${zoneNumber}`, latitude: lat },
      error: err.message,
    };
  }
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
