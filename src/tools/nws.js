// NWS connector: api.weather.gov — official US forecasts and station
// observations. Requires a User-Agent header; points requests 301-redirect
// to the nearest gridpoint, which fetch follows automatically.

import { fetchJson, cToF, round1, ToolError } from "../util.js";

const HEADERS = { "User-Agent": "farm-harness/0.1 (local farm assistant)" };

function requireUS(lat, lon) {
  if (lat < 24 || lat > 50 || lon < -125 || lon > -66) {
    throw new ToolError("NWS only covers the US. Use weather_forecast (Open-Meteo) outside CONUS.", "out_of_area");
  }
}

async function points(lat, lon) {
  const data = await fetchJson(`https://api.weather.gov/points/${lat},${lon}`, { headers: HEADERS });
  return data.properties;
}

export async function nwsForecast(lat, lon, { hourly = false, periods = 12 } = {}) {
  requireUS(lat, lon);
  const props = await points(lat, lon);
  const url = hourly ? props.forecastHourly : props.forecast;
  if (!url) throw new ToolError("NWS returned no forecast URL for this point", "nws_error");
  const data = await fetchJson(url, { headers: HEADERS });
  const list = (data.properties?.periods || []).slice(0, periods).map((p) => ({
    name: p.name,
    startTime: p.startTime,
    endTime: p.endTime,
    temperature: p.temperature,
    temperatureUnit: p.temperatureUnit,
    windSpeed: p.windSpeed,
    windDirection: p.windDirection,
    shortForecast: p.shortForecast,
    detailedForecast: p.detailedForecast,
  }));
  return {
    ok: true,
    source: "NWS api.weather.gov",
    kind: hourly ? "hourly" : "daily",
    grid: props.gridId ? `${props.gridId} ${props.gridX},${props.gridY}` : null,
    periods: list,
  };
}

export async function nwsObservation(lat, lon) {
  requireUS(lat, lon);
  const props = await points(lat, lon);
  if (!props.observationStations) throw new ToolError("NWS returned no observation stations for this point", "nws_error");
  const stationsData = await fetchJson(props.observationStations, { headers: HEADERS });
  const stationUrl = stationsData.features?.[0]?.id;
  if (!stationUrl) throw new ToolError("No NWS station found near this point", "nws_error");
  const obsData = await fetchJson(`${stationUrl}/observations?limit=1`, { headers: HEADERS });
  const f = obsData.features?.[0]?.properties;
  if (!f) throw new ToolError("No recent observation from the nearest station", "nws_error");
  const val = (x) => (x && typeof x === "object" && "value" in x ? x.value : null);
  return {
    ok: true,
    source: "NWS api.weather.gov",
    station: stationUrl.split("/").pop(),
    timestamp: f.timestamp,
    temperatureF: val(f.temperature) !== null ? round1(cToF(val(f.temperature))) : null,
    windMph: val(f.windSpeed) !== null ? round1(val(f.windSpeed) * 0.621371) : null, // km/h -> mph
    relativeHumidityPct: val(f.relativeHumidity) !== null ? round1(val(f.relativeHumidity)) : null,
    dewpointF: val(f.dewpoint) !== null ? round1(cToF(val(f.dewpoint))) : null,
    description: f.textDescription || null,
    note: "Latest observation from the nearest NWS station (not a forecast).",
  };
}
