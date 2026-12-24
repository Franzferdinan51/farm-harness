// Sensor & equipment connectors for real growers' hardware — zero dependencies.
// Read-only: Farm Harness never switches actuators on or off.
// Presets: Ecowitt gateway, Home Assistant (covers ESPHome/Zigbee/MQTT/anything
// bridged into HA), Ambient Weather, Weather Underground PWS, Shelly, Tasmota,
// and a generic HTTP/JSON endpoint for DIY probes (ESP32, Arduino, Pi, …).
// Secrets come from env vars only (FARM_HA_TOKEN, FARM_AMBIENT_APP_KEY, …).

import { fetchJson } from "../util.js";
import { loadSensors, appendSensorLog, summarizeSensorLog } from "../sensors-store.js";
import { vpdCalc } from "./growroom.js";

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[^0-9eE.+-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Convert a temperature value to °C given its unit string (handles °F / ℉ / F). */
export function tempToC(val, unit = "") {
  const n = num(val);
  if (n === null) return null;
  const u = String(unit || "");
  const isF = /℉|°\s*F|(^|[^a-z])F($|[^a-z])/i.test(u);
  return round1(isF ? ((n - 32) * 5) / 9 : n);
}

function pressureHpa(val, unit = "") {
  const n = num(val);
  if (n === null) return null;
  return /inhg/i.test(String(unit)) || n < 40 ? round1(n * 33.8639) : round1(n);
}
function speedKmh(val, unit = "") {
  const n = num(val);
  if (n === null) return null;
  const u = String(unit);
  if (/mph/i.test(u)) return round1(n * 1.60934);
  if (/m\/s/i.test(u)) return round1(n * 3.6);
  return round1(n);
}
function rainMm(val, unit = "") {
  const n = num(val);
  if (n === null) return null;
  return /in/i.test(String(unit)) ? round2(n * 25.4) : round2(n);
}

function put(obj, key, value) {
  if (value === null || value === undefined || value === "" || Number.isNaN(value)) return;
  if (obj[key] === undefined) obj[key] = value;
  else obj[`${key}#2`] = value;
}

/** Canonical metric names this tool understands. */
export const SENSOR_METRICS = [
  "temperatureC", "humidityPct", "soilMoisturePct", "soilTempC", "lightLux", "ppfd", "co2Ppm",
  "rainfallMm", "windKmh", "pressureHpa", "powerW", "energyKwh", "batteryPct", "ph", "ec",
  "tankLevelPct", "pm25", "dewPointC", "indoorTemperatureC", "indoorHumidityPct",
];

const METRIC_ALIASES = {
  temp: "temperatureC", temperature: "temperatureC", tempc: "temperatureC", temperaturec: "temperatureC",
  tempf: "temperatureF", temperaturef: "temperatureF",
  hum: "humidityPct", humidity: "humidityPct", rh: "humidityPct", humiditypct: "humidityPct", relative_humidity: "humidityPct",
  moisture: "soilMoisturePct", soilmoisture: "soilMoisturePct", soil_moisture: "soilMoisturePct", vwc: "soilMoisturePct",
  soiltemp: "soilTempC", soiltempc: "soilTempC", soil_temp: "soilTempC",
  lux: "lightLux", light: "lightLux", lightlux: "lightLux", illuminance: "lightLux",
  co2: "co2Ppm", co2ppm: "co2Ppm", eco2: "co2Ppm",
  rain: "rainfallMm", rainfall: "rainfallMm", rainfallmm: "rainfallMm", precip: "rainfallMm", precipitation: "rainfallMm",
  wind: "windKmh", windspeed: "windKmh", windkmh: "windKmh", windspeedkmh: "windKmh",
  pressure: "pressureHpa", pressurehpa: "pressureHpa", baro: "pressureHpa",
  power: "powerW", powerw: "powerW", watts: "powerW",
  energy: "energyKwh", energykwh: "energyKwh", kwh: "energyKwh",
  battery: "batteryPct", battery_pct: "batteryPct", batterypercent: "batteryPct", batt: "batteryPct",
  ph: "ph", ec: "ec", tds: "ec",
  ppfd: "ppfd", pm25: "pm25", dewpoint: "dewPointC", dewpointc: "dewPointC",
  tank: "tankLevelPct", tanklevel: "tankLevelPct", tanklevelpct: "tankLevelPct", level: "tankLevelPct",
};

/** Normalize an arbitrary metric key to a canonical name (or null). */
export function canonicalMetric(key) {
  const k = String(key || "").trim();
  if (!k) return null;
  if (SENSOR_METRICS.includes(k)) return k;
  const low = k.toLowerCase();
  return METRIC_ALIASES[low.replace(/[\s-]+/g, "_")] || METRIC_ALIASES[low.replace(/[\s_-]+/g, "")] || METRIC_ALIASES[low] || null;
}

/** Safe dot-path getter: "current.temperature" over any object/array. */
export function pickPath(obj, path) {
  if (!path) return undefined;
  let cur = obj;
  for (const part of String(path).split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[/^\d+$/.test(part) ? Number(part) : part];
  }
  return cur;
}

/** Generic HTTP JSON/text payload -> metrics using a {metric: dot.path} map or alias detection. */
export function parseGenericPayload(payload, fields = null) {
  const metrics = {};
  const extras = {};
  if (fields && typeof fields === "object" && Object.keys(fields).length) {
    for (const [rawKey, path] of Object.entries(fields)) {
      const metric = canonicalMetric(rawKey) || rawKey;
      let v = typeof path === "string" ? pickPath(payload, path) : num(payload);
      if (v === null || v === undefined) continue;
      v = num(v);
      if (v === null) continue;
      if (/temperatureF$/i.test(rawKey) || metric === "temperatureC" && /tempf/i.test(rawKey)) {
        metrics.temperatureC = round1(((v - 32) * 5) / 9);
      } else if (metric === "temperatureF") {
        metrics.temperatureC = round1(((v - 32) * 5) / 9);
      } else if (SENSOR_METRICS.includes(metric)) {
        metrics[metric] = v;
      } else {
        extras[rawKey] = v;
      }
    }
    return { metrics, extras };
  }
  // No explicit map: accept a flat JSON object (or wrapper objects) and match by key name.
  const visit = (obj, depth = 0) => {
    if (!obj || typeof obj !== "object" || depth > 3) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        visit(v, depth + 1);
        continue;
      }
      const n = typeof v === "number" ? v : typeof v === "string" ? num(v) : null;
      if (n === null) continue;
      const metric = canonicalMetric(k);
      if (metric === "temperatureF") put(metrics, "temperatureC", round1(((n - 32) * 5) / 9));
      else if (metric && metric !== "temperatureF") put(metrics, metric, n);
      else extras[k] = n;
    }
  };
  visit(payload);
  if (typeof payload === "number" || (typeof payload === "string" && num(payload) !== null)) {
    extras.value = num(payload);
  }
  return { metrics, extras };
}

/** Ecowitt gateway /get_livedata_info JSON. */
export function parseEcowitt(payload) {
  const metrics = {};
  const extras = {};
  const idMap = {
    "0x01": ["indoorTemperatureC", "temp"], "0x02": ["temperatureC", "temp"], "0x03": ["dewPointC", "temp"],
    "0x06": ["indoorHumidityPct", "num"], "0x07": ["humidityPct", "num"], "0x09": ["pressureHpa", "pressure"],
    "0x0b": ["windKmh", "speed"], "0x0d": ["rainfallMm", "rain"], "0x15": ["lightLux", "num"],
    "0x16": ["uvIndex", "num"],
  };
  const idNumeric = {
    2: ["temperatureC", "temp"], 3: ["dewPointC", "temp"], 7: ["humidityPct", "num"], 9: ["pressureHpa", "pressure"],
    11: ["windKmh", "speed"], 13: ["rainfallMm", "rain"], 21: ["lightLux", "num"],
  };
  const list = Array.isArray(payload?.common_list) ? payload.common_list : [];
  for (const item of list) {
    const rawId = String(item.id || "").toLowerCase();
    const map = idMap[rawId] || (/^\d+$/.test(rawId) ? idNumeric[Number(rawId)] : null);
    if (!map) continue;
    const [metric, type] = map;
    if (type === "temp") put(metrics, metric, tempToC(item.val, item.unit));
    else if (type === "pressure") put(metrics, "pressureHpa", pressureHpa(item.val, item.unit));
    else if (type === "speed") put(metrics, "windKmh", speedKmh(item.val, item.unit));
    else if (type === "rain") put(metrics, "rainfallMm", rainMm(item.val, item.unit));
    else put(metrics, metric, num(item.val));
  }
  for (const w of Array.isArray(payload?.wh25) ? payload.wh25 : []) {
    if (w?.intemp) put(metrics, "indoorTemperatureC", tempToC(w.intemp.value ?? w.intemp, w.intemp.unit || ""));
    if (w?.inhumi != null) put(metrics, "indoorHumidityPct", num(w.inhumi));
    if (w?.rel != null) put(metrics, "pressureHpa", pressureHpa(w.rel, ""));
  }
  const soil = Array.isArray(payload?.ch_soil) ? payload.ch_soil : [];
  soil.forEach((s, i) => {
    const suffix = i === 0 ? "" : `${i + 1}`;
    if (s?.temp) put(metrics, `soilTempC${suffix}`, tempToC(s.temp.value ?? s.temp, s.temp.unit || ""));
    const hum = Array.isArray(s?.humidity) ? s.humidity[0] : s?.humidity;
    if (hum != null) put(metrics, `soilMoisturePct${suffix}`, num(hum.val ?? hum));
  });
  for (const t of Array.isArray(payload?.ch_temp) ? payload.ch_temp : []) {
    const temp = t?.temp;
    if (temp != null) put(metrics, temp?.channel === "1" ? "temperatureC" : `temperatureC#${temp.channel || "ch"}`, tempToC(temp.value ?? temp, temp.unit || ""));
  }
  for (const h of Array.isArray(payload?.ch_humi) ? payload.ch_humi : []) {
    const hum = h?.humidity;
    if (hum != null) put(metrics, `humidityPct#${hum.channel || "ch"}`, num(hum.val ?? hum));
  }
  if (payload?.lightning) {
    const l = Array.isArray(payload.lightning) ? payload.lightning[0] : payload.lightning;
    if (l?.distance != null) extras.lightningDistanceKm = num(l.distance);
  }
  return { metrics, extras };
}

const HA_DEVICE_CLASS = {
  temperature: "temperatureC", humidity: "humidityPct", moisture: "soilMoisturePct", soil_moisture: "soilMoisturePct",
  illuminance: "lightLux", atmospheric_pressure: "pressureHpa", precipitation: "rainfallMm",
  precipitation_intensity: "rainfallRateMmH", wind_speed: "windKmh", power: "powerW", battery: "batteryPct",
  pm25: "pm25", carbon_dioxide: "co2Ppm", carbon_monoxide: "coPpm", voltage: null, current: null,
};

/** Home Assistant /api/states entities -> metrics via device_class + unit. */
export function parseHomeAssistant(states) {
  const metrics = {};
  const extras = {};
  const readings = [];
  for (const st of Array.isArray(states) ? states : []) {
    if (!st || !st.entity_id) continue;
    const v = num(st.state);
    if (v === null) continue; // "unavailable", "unknown", strings
    const attrs = st.attributes || {};
    const dc = attrs.device_class;
    const unit = String(attrs.unit_of_measurement || "");
    let metric = HA_DEVICE_CLASS[dc] ?? null;
    if (!metric) {
      if (/°\s*c|°\s*f/i.test(unit)) metric = "temperatureC";
      else if (/^lx$/i.test(unit)) metric = "lightLux";
      else if (/^w$/i.test(unit) || /^kw$/i.test(unit)) metric = "powerW";
      else if (/^%$/.test(unit) && /moist|soil/i.test(st.entity_id)) metric = "soilMoisturePct";
      else if (/^%$/.test(unit) && /hum|humid/i.test(st.entity_id)) metric = "humidityPct";
    }
    if (!metric) continue;
    let val = v;
    if (metric === "temperatureC" && /°\s*f|℉/i.test(unit)) val = round1(((v - 32) * 5) / 9);
    if (metric === "pressureHpa" && /inhg/i.test(unit)) val = round1(v * 33.8639);
    if (metric === "windKmh" && /mph/i.test(unit)) val = round1(v * 1.60934);
    if (metric === "rainfallMm" && /in/i.test(unit)) val = round2(v * 25.4);
    if (metric === "powerW" && /^kw$/i.test(unit)) val = round1(v * 1000);
    if (metric === "batteryPct" && (/^v$/i.test(unit) || v > 100)) continue; // battery voltage, not percent
    const friendly = attrs.friendly_name || st.entity_id;
    readings.push({ entity: st.entity_id, name: friendly, metric, value: val, unit: metric === "temperatureC" ? "°C" : unit });
    if (metrics[metric] === undefined) metrics[metric] = val;
    else extras[`${metric} (${friendly})`] = val;
  }
  return { metrics, extras, readings };
}

/** Ambient Weather Network API device list (rt.ambientweather.net/v1/devices). */
export function parseAmbientWeather(devices) {
  const dev = Array.isArray(devices) ? devices[0] : devices;
  const d = dev?.lastData || {};
  const metrics = {};
  const extras = {};
  if (d.tempf != null) put(metrics, "temperatureC", tempToC(d.tempf, "F"));
  if (d.humidity != null) put(metrics, "humidityPct", num(d.humidity));
  if (d.tempinf != null) put(metrics, "indoorTemperatureC", tempToC(d.tempinf, "F"));
  if (d.humidityin != null) put(metrics, "indoorHumidityPct", num(d.humidityin));
  for (let i = 1; i <= 4; i++) {
    const soil = d[`soilmoisture${i}`] ?? d[`soilhum${i}`];
    if (soil != null) put(metrics, i === 1 ? "soilMoisturePct" : `soilMoisturePct${i}`, num(soil));
    if (d[`soiltempf${i}`] != null) put(metrics, i === 1 ? "soilTempC" : `soilTempC${i}`, tempToC(d[`soiltempf${i}`], "F"));
  }
  if (d.baromrelin != null) put(metrics, "pressureHpa", pressureHpa(d.baromrelin, "inHg"));
  if (d.windspeedmph != null) put(metrics, "windKmh", round1(d.windspeedmph * 1.60934));
  if (d.hourlyrainin != null) put(metrics, "rainfallMm", rainMm(d.hourlyrainin, "in"));
  else if (d.dailyrainin != null) put(metrics, "rainfallMm", rainMm(d.dailyrainin, "in"));
  if (d.solarradiation != null) put(metrics, "lightWm2", num(d.solarradiation));
  if (d.battout != null) { const b = num(d.battout); if (b !== null && b <= 1) put(metrics, "batteryPct", b === 0 ? 5 : 100); }
  if (dev?.macAddress) extras.station = dev.macAddress;
  return { metrics, extras };
}

/** Weather Underground Personal Weather Station current observation (metric units). */
export function parseWeatherUnderground(payload) {
  const obs = Array.isArray(payload?.observations) ? payload.observations[0] : null;
  const m = obs?.metric || obs || {};
  const metrics = {};
  const extras = {};
  if (m.temp != null) put(metrics, "temperatureC", num(m.temp));
  if (m.humidity != null) put(metrics, "humidityPct", num(m.humidity));
  if (m.dewpt != null) put(metrics, "dewPointC", num(m.dewpt));
  if (m.windSpeed != null) put(metrics, "windKmh", num(m.windSpeed));
  if (m.precipRate != null) put(metrics, "rainfallRateMmH", num(m.precipRate));
  if (m.precipTotal != null) put(metrics, "rainfallMm", num(m.precipTotal));
  if (m.pressure != null) put(metrics, "pressureHpa", num(m.pressure));
  if (m.solarRadiation != null) put(metrics, "lightWm2", num(m.solarRadiation));
  if (m.uv != null) put(metrics, "uvIndex", num(m.uv));
  if (m.soilMoisture1 != null || obs?.soilMoisture1 != null) put(metrics, "soilMoisturePct", num(obs.soilMoisture1 ?? m.soilMoisture1));
  if (m.soilTemp1 != null || obs?.soilTemp1 != null) put(metrics, "soilTempC", num(obs.soilTemp1 ?? m.soilTemp1));
  if (obs?.stationID) extras.station = obs.stationID;
  return { metrics, extras };
}

/** Shelly (gen2 RPC Shelly.GetStatus or gen1 /status) — power/energy + device temp. */
export function parseShelly(payload) {
  const metrics = {};
  const extras = {};
  // A Shelly add-on's temperature:0 is ambient air temperature; the switch's own
  // temperature is the relay internals. Keep them separate.
  const ambient = payload?.["temperature:0"]?.tC ?? payload?.tmp?.tC;
  if (ambient != null) put(metrics, "temperatureC", num(ambient));
  else if (payload?.temperature != null) put(metrics, "deviceTemperatureC", num(payload.temperature));
  const sw = payload?.["switch:0"] || payload?.["switch:1"];
  if (sw) {
    if (sw.apower != null) put(metrics, "powerW", round1(num(sw.apower)));
    if (sw.power != null && metrics.powerW == null) put(metrics, "powerW", round1(num(sw.power)));
    if (sw.energy?.total != null) put(metrics, "energyKwh", round2(num(sw.energy.total) / 60000)); // Wh-min -> kWh
    if (sw.temperature?.tC != null) put(metrics, "deviceTemperatureC", num(sw.temperature.tC));
  }
  if (Array.isArray(payload?.meters)) {
    let total = 0;
    for (const m of payload.meters) {
      if (m?.power != null) total += num(m.power) || 0;
      if (m?.total != null) put(metrics, "energyKwh", round2((num(m.total) || 0) / 1000)); // Wh -> kWh (gen1)
    }
    if (total > 0) put(metrics, "powerW", round1(total));
  }
  if (payload?.humidity != null) put(metrics, "humidityPct", num(payload.humidity));
  return { metrics, extras };
}

/** Tasmota Status 10 (StatusSNS) — sensors + energy. */
export function parseTasmota(payload) {
  const sns = payload?.StatusSNS || payload?.status?.sns || payload || {};
  const metrics = {};
  const extras = {};
  for (const [key, v] of Object.entries(sns)) {
    if (!v || typeof v !== "object") {
      if (key === "Temperature") put(metrics, "temperatureC", num(v));
      else if (key === "Humidity") put(metrics, "humidityPct", num(v));
      else if (key === "Pressure") put(metrics, "pressureHpa", num(v));
      else if (key === "Distance") put(metrics, "tankLevelPct", num(v));
      continue;
    }
    if (v.Temperature != null) put(metrics, "temperatureC", num(v.Temperature));
    if (v.Humidity != null) put(metrics, "humidityPct", num(v.Humidity));
    if (v.Pressure != null) put(metrics, "pressureHpa", num(v.Pressure));
    if (v.DewPoint != null) put(metrics, "dewPointC", num(v.DewPoint));
    if (v.Power != null) put(metrics, "powerW", num(v.Power));
    if (v.Voltage != null) extras.voltage = num(v.Voltage);
    if (v.Total != null) put(metrics, "energyKwh", num(v.Total));
    if (v.TotalStart != null && v.Total == null) put(metrics, "energyKwh", num(v.TotalStart));
  }
  return { metrics, extras };
}

function readingsFrom(metrics, extras) {
  return [
    ...Object.entries(metrics).map(([metric, value]) => ({ metric, value })),
    ...Object.entries(extras || {}).map(([metric, value]) => ({ metric, value, extra: true })),
  ];
}

/** Derive VPD / dew point / PPFD & DLI estimates from raw metrics. */
export function deriveMetrics(metrics = {}, { lightHours = 14 } = {}) {
  const derived = {};
  const t = metrics.temperatureC;
  const h = metrics.humidityPct;
  if (typeof t === "number" && typeof h === "number" && h > 0) {
    try {
      const v = vpdCalc({ tempC: t, humidityPct: h, leafTempOffsetF: 2 });
      derived.vpdKpa = v.vpdKpa;
      if (v.leafVpdKpa != null) derived.leafVpdKpa = v.leafVpdKpa;
      derived.vpdStatus = v.status;
      derived.vpdBand = `${v.bandKpa?.low}-${v.bandKpa?.high} kPa (${v.stage})`;
    } catch {
      /* ignore calculator edge cases */
    }
    const a = 17.62;
    const b = 243.12;
    const g = (a * t) / (b + t) + Math.log(h / 100);
    derived.dewPointC = round1((b * g) / (a - g));
  }
  let ppfd = typeof metrics.ppfd === "number" ? metrics.ppfd : null;
  if (ppfd == null && typeof metrics.lightLux === "number") {
    ppfd = round1(metrics.lightLux * 0.0185); // daylight lux -> PPFD (approx)
    derived.ppfdFromLux = ppfd;
  }
  const hours = Math.max(1, Math.min(24, Number(lightHours) || 14));
  if (ppfd != null) {
    derived.estimatedDli = round1(ppfd * hours * 0.0036);
    derived.dliNote = `estimated from the current light level assuming ${hours} h/day`;
  }
  return derived;
}

/** Plain-language warnings from sensor readings (guidance, not control). */
export function evaluateWarnings(metrics = {}, derived = {}) {
  const w = [];
  const t = metrics.temperatureC;
  const h = metrics.humidityPct;
  const vpd = derived.vpdKpa;
  if (typeof t === "number") {
    if (t <= 0) w.push(`Freezing: air is ${t}°C — protect tender plants, hose lines and animal water.`);
    else if (t <= 2) w.push(`Frost risk: air is ${t}°C (2°C or below). Cover or move tender plants overnight.`);
    if (t >= 35) w.push(`Heat stress: ${t}°C — shade, extra water, and avoid midday fieldwork/transplanting.`);
    else if (t >= 30 && h >= 60) w.push(`Heat + humidity (${t}°C, ${h}% RH) — heat stress and fungal pressure are higher.`);
  }
  if (typeof h === "number" && t != null && h >= 85 && t >= 12) {
    w.push(`High humidity (${h}%) with mild temperature — condensation and mould/powdery-mildew risk. Ventilate or space plants.`);
  }
  if (typeof vpd === "number") {
    if (vpd < 0.4) w.push(`VPD ${vpd} kPa is very low: stale air / poor transpiration — increase airflow.`);
    else if (vpd > 1.6) w.push(`VPD ${vpd} kPa is high: plants transpire hard — irrigate, shade or add windbreak.`);
  }
  const sm = metrics.soilMoisturePct;
  if (typeof sm === "number") {
    if (sm < 20) w.push(`Soil moisture probe reads ${sm}% — likely dry by this probe's scale; check with a finger test or probe before irrigating.`);
    else if (sm >= 70) w.push(`Soil moisture probe reads ${sm}% — possibly saturated; check drainage.`);
  }
  if (typeof metrics.ph === "number" && (metrics.ph < 5.0 || metrics.ph > 8.0)) {
    w.push(`pH ${metrics.ph} is outside the 5.0-8.0 range most crops tolerate comfortably — confirm with a calibrated test.`);
  }
  if (typeof metrics.batteryPct === "number" && metrics.batteryPct < 15) {
    w.push(`Sensor battery at ${metrics.batteryPct}% — replace/charge soon to avoid a data gap.`);
  }
  return w;
}

const PRESETS = {
  ecowitt: { label: "Ecowitt gateway (HTTP /get_livedata_info)", needsUrl: true },
  "home-assistant": { label: "Home Assistant REST API (covers ESPHome, Zigbee, MQTT, many probes)", needsUrl: true, env: ["FARM_HA_TOKEN"] },
  "ambient-weather": { label: "Ambient Weather Network API", env: ["FARM_AMBIENT_APP_KEY", "FARM_AMBIENT_API_KEY"] },
  "weather-underground": { label: "Weather Underground PWS API", env: ["FARM_WU_API_KEY"], needsStation: true },
  shelly: { label: "Shelly relay (power/energy/device temperature)", needsUrl: true },
  tasmota: { label: "Tasmota device (Status 10 sensors/energy)", needsUrl: true },
  generic: { label: "Generic HTTP JSON sensor endpoint (DIY/ESP32/ESPHome — optional field map)", needsUrl: true },
};

export function sensorPresets() {
  return Object.entries(PRESETS).map(([id, p]) => ({ id, ...p }));
}

function requireEnv(env, keys, preset) {
  const missing = (keys || []).filter((k) => !env[k]);
  if (missing.length) {
    return `Set ${missing.join(" and ")} in the environment (${PRESETS[preset]?.label || preset} needs it). Secrets are never stored in sensors.json.`;
  }
  return null;
}

function expandHeaders(headers, env) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (/^(authorization|x-api-key|api-key|token)$/i.test(k) && !env && !v) continue;
    out[k] = String(v).replace(/\$\{([A-Z0-9_]+)\}/g, (_, n) => env[n] || "");
  }
  return out;
}

async function fetchSource(source, { env = process.env, lightHours = 14, fetchOpts = {} } = {}) {
  const preset = source.preset;
  const url = String(source.url || "").replace(/\/+$/, "");
  let payload;
  let readings;
  if (preset === "ecowitt") {
    if (!url) throw new Error("This sensor has no url");
    payload = await fetchJson(`${url}/get_livedata_info`, { timeoutMs: 8000, ...fetchOpts });
    readings = parseEcowitt(payload);
  } else if (preset === "home-assistant") {
    const miss = requireEnv(env, ["FARM_HA_TOKEN"], preset);
    if (miss) throw new Error(miss);
    if (!url) throw new Error("Home Assistant sensor needs --url (e.g. http://homeassistant.local:8123)");
    const headers = { Authorization: `Bearer ${env.FARM_HA_TOKEN}` };
    let states;
    if (Array.isArray(source.entities) && source.entities.length) {
      const settled = await Promise.allSettled(
        source.entities.map((id) => fetchJson(`${url}/api/states/${encodeURIComponent(id)}`, { timeoutMs: 8000, headers, ...fetchOpts })),
      );
      states = settled.filter((x) => x.status === "fulfilled").map((x) => x.value);
      if (!states.length) {
        const rej = settled.find((x) => x.status === "rejected");
        throw new Error(rej?.reason?.message || "Home Assistant entities could not be read");
      }
    } else {
      states = await fetchJson(`${url}/api/states`, { timeoutMs: 10000, headers, ...fetchOpts });
      if (Array.isArray(states)) states = states.filter((s) => s?.attributes?.device_class || /°c|°f|lx|ppm/i.test(String(s?.attributes?.unit_of_measurement || "")));
    }
    readings = parseHomeAssistant(states);
  } else if (preset === "ambient-weather") {
    const miss = requireEnv(env, ["FARM_AMBIENT_APP_KEY", "FARM_AMBIENT_API_KEY"], preset);
    if (miss) throw new Error(miss);
    const q = new URLSearchParams({ applicationKey: env.FARM_AMBIENT_APP_KEY, apiKey: env.FARM_AMBIENT_API_KEY });
    payload = await fetchJson(`https://rt.ambientweather.net/v1/devices?${q}`, { timeoutMs: 12000, ...fetchOpts });
    readings = parseAmbientWeather(payload);
  } else if (preset === "weather-underground") {
    const miss = requireEnv(env, ["FARM_WU_API_KEY"], preset);
    if (miss) throw new Error(miss);
    if (!source.stationId) throw new Error("Weather Underground needs --station <stationId> (e.g. KOHDAYTO12)");
    const q = new URLSearchParams({ stationId: source.stationId, format: "json", units: "m", apiKey: env.FARM_WU_API_KEY });
    payload = await fetchJson(`https://api.weather.com/v2/pws/observations/current?${q}`, { timeoutMs: 12000, ...fetchOpts });
    readings = parseWeatherUnderground(payload);
  } else if (preset === "shelly") {
    if (!url) throw new Error("This sensor has no url");
    const headers = expandHeaders(source.headers, env);
    try {
      payload = await fetchJson(`${url}/rpc/Shelly.GetStatus`, { timeoutMs: 8000, headers, ...fetchOpts });
    } catch {
      payload = await fetchJson(`${url}/status`, { timeoutMs: 8000, headers, ...fetchOpts });
    }
    readings = parseShelly(payload);
  } else if (preset === "tasmota") {
    if (!url) throw new Error("This sensor has no url");
    payload = await fetchJson(`${url}/cm?cmnd=Status%2010`, { timeoutMs: 8000, headers: expandHeaders(source.headers, env), ...fetchOpts });
    readings = parseTasmota(payload);
  } else if (preset === "generic") {
    if (!url) throw new Error("This sensor has no url");
    const method = (source.method || "GET").toUpperCase();
    const headers = expandHeaders(source.headers, env);
    const body = source.body ? JSON.parse(String(source.body).replace(/\$\{([A-Z0-9_]+)\}/g, (_, n) => env[n] || "")) : undefined;
    payload = await fetchJson(url, { timeoutMs: 8000, method, headers, body, ...fetchOpts });
    readings = parseGenericPayload(payload, source.fields || null);
  } else {
    throw new Error(`Unknown sensor preset "${preset}". Known: ${Object.keys(PRESETS).join(", ")}`);
  }
  const metrics = readings.metrics || {};
  const derived = deriveMetrics(metrics, { lightHours });
  const warnings = evaluateWarnings(metrics, derived);
  return {
    ok: true,
    name: source.name,
    preset,
    kind: source.kind || "generic",
    source: PRESETS[preset]?.label || preset,
    readAt: new Date().toISOString(),
    metrics,
    derived,
    extras: readings.extras && Object.keys(readings.extras).length ? readings.extras : undefined,
    readings: readings.readings || readingsFrom(metrics, readings.extras),
    warnings,
    note: "Read-only measurement from your sensor. Farm Harness never actuates equipment — act through your own controller.",
  };
}

/** Read one configured sensor by name (or all of them). Logs each reading by default. */
export async function readSensors({ name = "", all = false, log = true, lightHours = 14, env = process.env, fetchOpts = {} } = {}) {
  const { sources, path, warning } = loadSensors(env);
  if (!sources.length) {
    return {
      ok: false,
      source: "sensors store",
      path,
      error: "No sensor sources configured yet.",
      hint:
        "Add one with: farm-harness sensors add ecowitt --url http://<gateway-ip> --name Greenhouse · " +
        "or home-assistant --url http://homeassistant.local:8123 --entities sensor.temp,sensor.humidity (token in FARM_HA_TOKEN) · " +
        "or generic --url http://<probe>/data.json --fields temperatureC=temp,humidityPct=hum",
    };
  }
  const wanted = name ? sources.filter((s) => s.name.toLowerCase() === String(name).toLowerCase()) : all || !name ? sources : sources;
  if (name && !wanted.length) {
    return { ok: false, source: "sensors store", error: `No sensor named "${name}". Configured: ${sources.map((s) => s.name).join(", ")}` };
  }
  const results = [];
  for (const s of wanted) {
    try {
      const r = await fetchSource(s, { env, lightHours, fetchOpts });
      if (log) {
        try {
          appendSensorLog({ name: s.name, preset: s.preset, metrics: r.metrics }, env);
        } catch {
          /* logging must never break a read */
        }
      }
      results.push(r);
    } catch (err) {
      results.push({
        ok: false,
        name: s.name,
        preset: s.preset,
        source: PRESETS[s.preset]?.label || s.preset,
        error: err.message,
        hint: "Check the URL is reachable from this machine, the device/gateway is online, and any required env var is set.",
      });
    }
  }
  if (results.length === 1) return { ...results[0], warning };
  return { ok: results.some((r) => r.ok), source: "sensors store", readAt: new Date().toISOString(), count: results.length, sources: results, warning };
}

/** List configured sources without leaking secrets. */
export function listSensors(env = process.env) {
  const { sources, path, warning } = loadSensors(env);
  return {
    ok: true,
    source: "sensors store",
    path,
    count: sources.length,
    sources: sources.map((s) => ({
      name: s.name,
      preset: s.preset,
      label: PRESETS[s.preset]?.label || s.preset,
      url: s.url || null,
      stationId: s.stationId || null,
      entities: s.entities || null,
      fields: s.fields || null,
      kind: s.kind || "generic",
      requiredEnv: PRESETS[s.preset]?.env || [],
      envSatisfied: (PRESETS[s.preset]?.env || []).every((k) => Boolean(env[k])),
    })),
    warning,
    hint: sources.length ? undefined : "Add one with: farm-harness sensors add <preset> --name <name> --url <url> (see: farm-harness sensors presets)",
  };
}

export function sensorHistory({ name = "", hours = 24 } = {}, env = process.env) {
  const summary = summarizeSensorLog({ name, hours }, env);
  return { ok: true, source: "sensor-log.jsonl (this machine)", ...summary };
}

export async function readAndLogAll(env = process.env) {
  return readSensors({ all: true, log: true, env });
}
