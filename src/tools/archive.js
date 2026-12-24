// Historical weather (Open-Meteo ERA5 archive) and sun data.
// The archive is what makes real growing-degree-day accumulation
// possible over a whole season, not just the 16-day forecast.

import { fetchJson, fToC, cToF, round1, round2, ToolError } from "../util.js";
import { findBundled } from "./crops.js";

const ARCHIVE = "https://archive-api.open-meteo.com/v1/archive";

function validateRange(startDate, endDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new ToolError("Dates must be YYYY-MM-DD", "bad_args");
  }
  if (endDate < startDate) throw new ToolError("endDate must be on or after startDate", "bad_args");
  const days = (Date.parse(endDate) - Date.parse(startDate)) / 86400000;
  if (days > 366) throw new ToolError("Archive range is capped at 366 days", "bad_args");
}

export async function historicalWeather(lat, lon, { startDate, endDate } = {}) {
  validateRange(startDate, endDate);
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    start_date: startDate,
    end_date: endDate,
    daily: "temperature_2m_max,temperature_2m_min,precipitation_sum",
    timezone: "auto",
  });
  const data = await fetchJson(`${ARCHIVE}?${params}`);
  const daily = (data.daily?.time || []).map((date, i) => ({
    date,
    maxTempF: round1(cToF(data.daily.temperature_2m_max[i])),
    minTempF: round1(cToF(data.daily.temperature_2m_min[i])),
    precipitationMm: data.daily.precipitation_sum?.[i] ?? null,
  }));
  const frostDays = daily.filter((d) => d.minTempF <= 32).length;
  const totalPrecip = round2(daily.reduce((s, d) => s + (d.precipitationMm || 0), 0));
  return {
    ok: true,
    source: "Open-Meteo ERA5 archive (reanalysis, not station observation)",
    range: { startDate, endDate },
    days: daily.length,
    frostDays,
    totalPrecipitationMm: totalPrecip,
    daily,
  };
}

/** Accumulate GDD from archive daily max/min temps. */
export function accumulateGddDaily(daily, baseF) {
  const baseC = fToC(baseF);
  let total = 0;
  const series = [];
  for (const d of daily) {
    const meanC = (fToC(d.maxTempF) + fToC(d.minTempF)) / 2;
    const gdd = Math.max(0, meanC - baseC);
    total += gdd;
    series.push({ date: d.date, gdd: round2(gdd) });
  }
  return { totalGdd: round2(total), daily: series };
}

export async function gddHistory(lat, lon, { crop = "", baseF = null, startDate, endDate } = {}) {
  let record = null;
  if (crop) record = findBundled(crop);
  const base = baseF ?? record?.gddBaseF ?? 50;
  const hist = await historicalWeather(lat, lon, { startDate, endDate });
  const { totalGdd, daily } = accumulateGddDaily(hist.daily, base);
  const out = {
    ok: true,
    source: "Open-Meteo ERA5 archive",
    baseF: base,
    range: { startDate, endDate },
    totalGdd,
    daily,
    note: "GDD accumulated from reanalysis daily means. For a harvest estimate, compare against the crop's GDD-to-maturity (gdd_predict uses climate normals; gdd_forecast uses the live forecast).",
  };
  if (record) {
    out.crop = record.commonName;
    out.gddToMaturityApprox = record.gddToMaturity;
    out.progressPct = round1(Math.min(100, (totalGdd / record.gddToMaturity) * 100));
  }
  return out;
}

export async function sunInfo(lat, lon, { date = null } = {}) {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    daily: "sunrise,sunset,daylight_duration",
    timezone: "auto",
    forecast_days: "1",
  });
  if (date) {
    // Archive path for a past date; forecast path covers today/tomorrow.
    params.set("start_date", date);
    params.set("end_date", date);
    const data = await fetchJson(`${ARCHIVE}?${params}`);
    return {
      ok: true,
      source: "Open-Meteo ERA5 archive",
      date,
      sunrise: data.daily?.sunrise?.[0] || null,
      sunset: data.daily?.sunset?.[0] || null,
      daylightDurationSeconds: data.daily?.daylight_duration?.[0] ?? null,
    };
  }
  const data = await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`);
  return {
    ok: true,
    source: "Open-Meteo",
    date: data.daily?.time?.[0] || null,
    sunrise: data.daily?.sunrise?.[0] || null,
    sunset: data.daily?.sunset?.[0] || null,
    daylightDurationSeconds: data.daily?.daylight_duration?.[0] ?? null,
    note: "Sunrise/sunset are local solar times in the location's timezone.",
  };
}
