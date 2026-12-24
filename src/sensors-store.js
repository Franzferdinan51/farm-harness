// Sensor sources store: ~/.farm-harness/sensors.json (FARM_SENSORS overrides)
// and the reading log ~/.farm-harness/sensor-log.jsonl (FARM_SENSOR_LOG overrides).
// Secrets (tokens, API keys) are NEVER stored here — only env var names.

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function sensorsPath(env = process.env) {
  return env.FARM_SENSORS || join(homedir(), ".farm-harness", "sensors.json");
}

export function sensorLogPath(env = process.env) {
  return env.FARM_SENSOR_LOG || join(dirname(sensorsPath(env)), "sensor-log.jsonl");
}

export function loadSensors(env = process.env) {
  const path = sensorsPath(env);
  if (!existsSync(path)) return { path, sources: [], warning: null };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const sources = Array.isArray(raw) ? raw : Array.isArray(raw?.sources) ? raw.sources : [];
    return { path, sources: sources.filter((s) => s && s.name && s.preset), warning: null };
  } catch (err) {
    return { path, sources: [], warning: `Sensors file at ${path} is not valid JSON (${err.message}); ignoring it.` };
  }
}

export function saveSensors(sources, env = process.env) {
  const path = sensorsPath(env);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, sources }, null, 2) + "\n");
  renameSync(tmp, path);
  return path;
}

export function addSensor(source, env = process.env) {
  const name = String(source.name || "").trim();
  if (!name) throw new Error("A sensor needs a name (--name \"Greenhouse\")");
  if (!source.preset) throw new Error("A sensor needs a preset (--preset ecowitt|home-assistant|ambient-weather|weather-underground|shelly|tasmota|generic)");
  const { sources, path } = loadSensors(env);
  if (sources.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`A sensor named "${name}" already exists. Remove it first: farm-harness sensors remove "${name}"`);
  }
  const clean = { name, preset: source.preset };
  for (const k of ["url", "kind", "stationId", "entities", "fields", "headers", "body", "method", "deviceId"]) {
    if (source[k] !== undefined && source[k] !== "" && source[k] !== null) clean[k] = source[k];
  }
  const next = [...sources, clean];
  saveSensors(next, env);
  return { source: clean, path, count: next.length };
}

export function removeSensor(name, env = process.env) {
  const { sources, path } = loadSensors(env);
  const idx = sources.findIndex((s) => s.name.toLowerCase() === String(name).toLowerCase());
  if (idx === -1) throw new Error(`No sensor named "${name}"`);
  const [removed] = sources.splice(idx, 1);
  saveSensors(sources, env);
  return { removed, path, count: sources.length };
}

export function getSensor(name, env = process.env) {
  const { sources } = loadSensors(env);
  return sources.find((s) => s.name.toLowerCase() === String(name).toLowerCase()) || null;
}

export function appendSensorLog(entry, env = process.env) {
  const path = sensorLogPath(env);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  return path;
}

export function readSensorLog(env = process.env) {
  const path = sensorLogPath(env);
  if (!existsSync(path)) return { path, entries: [] };
  const entries = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      entries.push(JSON.parse(t));
    } catch {
      /* skip a torn line */
    }
  }
  return { path, entries };
}

/** Summarize logged readings for one sensor (or all) over the last `hours`. */
export function summarizeSensorLog({ name = "", hours = 24 } = {}, env = process.env) {
  const { entries } = readSensorLog(env);
  const cutoff = Date.now() - Math.max(1, Number(hours) || 24) * 3600 * 1000;
  const wanted = name ? String(name).toLowerCase() : "";
  const rows = entries.filter((e) => {
    if (wanted && String(e.name || "").toLowerCase() !== wanted) return false;
    const t = Date.parse(e.ts || "");
    return Number.isFinite(t) && t >= cutoff;
  });
  const byMetric = {};
  for (const row of rows) {
    for (const [metric, value] of Object.entries(row.metrics || {})) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const m = (byMetric[metric] ||= { count: 0, min: value, max: value, sum: 0, first: null, last: null });
      if (m.count === 0) m.first = value;
      m.count += 1;
      m.sum += value;
      m.min = Math.min(m.min, value);
      m.max = Math.max(m.max, value);
      m.last = value;
    }
  }
  const metrics = {};
  for (const [metric, m] of Object.entries(byMetric)) {
    metrics[metric] = {
      count: m.count,
      min: round2(m.min),
      max: round2(m.max),
      avg: round2(m.sum / m.count),
      first: m.first,
      last: m.last,
      delta: round2(m.last - m.first),
    };
  }
  return { name: name || "(all sensors)", hours: Number(hours) || 24, readings: rows.length, metrics };
}

const round2 = (n) => Math.round(n * 100) / 100;
