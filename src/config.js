// Persistent user config: ~/.farm-harness/config.json (FARM_CONFIG overrides).
// Precedence: CLI flags > environment variables > config file > defaults.
// Secrets are never stored here — the API key stays in FARM_API_KEY.

import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { defaultUnitsFor, hemisphereFor, normalizeCountryCode } from "./region.js";

export function configPath(env = process.env) {
  if (env.FARM_CONFIG) return env.FARM_CONFIG;
  return join(homedir(), ".farm-harness", "config.json");
}

/** Keys a user may set. `type` drives validation; `label` is shown by `config list`. */
export const CONFIG_KEYS = {
  place: { type: "string", label: "Default place for /weather, /frost, /soil (e.g. 'Huber Heights, OH')" },
  country: { type: "string", label: "Country name (set by setup; e.g. 'Australia')" },
  countryCode: { type: "string", label: "ISO-3166 alpha-2 country code (set by setup; e.g. 'AU') — drives which national data sources are used" },
  latitude: { type: "number", min: -90, max: 90, label: "Saved latitude in decimal degrees (set by setup)" },
  longitude: { type: "number", min: -180, max: 180, label: "Saved longitude in decimal degrees (set by setup)" },
  timezone: { type: "string", label: "IANA timezone (set by setup; e.g. 'Australia/Sydney')" },
  model: { type: "string", label: "Model id; empty = auto-discover the first loaded chat model" },
  baseUrl: { type: "string", label: "OpenAI-compatible endpoint (default http://127.0.0.1:1234/v1)" },
  units: { type: "enum", values: ["fahrenheit", "celsius"], label: "Default temperature units" },
  maxSteps: { type: "int", min: 1, max: 64, label: "Tool-step budget per question (default 8)" },
  temperature: { type: "number", min: 0, max: 2, label: "Sampling temperature (default 0.2)" },
  timeoutMs: { type: "int", min: 1000, max: 3600000, label: "LLM request timeout in ms (default 120000)" },
  visionModel: { type: "string", label: "Vision model id for diagnose_photo (empty = use the chat model, then a loaded VLM)" },
  cannaaiUrl: { type: "string", label: "Local CannaAI URL for the CannaAI connector + photo analysis (empty = probe http://127.0.0.1:3000)" },
};

/** Read raw config values. Missing file -> empty object; corrupt file -> empty + warning. */
export function loadConfig(env = process.env, path = configPath(env)) {
  if (!existsSync(path)) return { path, values: {}, warning: null };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { path, values: {}, warning: `Config at ${path} is not a JSON object; ignoring it.` };
    }
    return { path, values: raw, warning: null };
  } catch (err) {
    return { path, values: {}, warning: `Config at ${path} is not valid JSON (${err.message}); ignoring it.` };
  }
}

export function saveConfig(env = process.env, values = {}, path = configPath(env)) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(values, null, 2) + "\n");
  renameSync(tmp, path);
  return path;
}

/** Validate and coerce a value for a known key. Returns the coerced value or throws. */
export function coerceConfigValue(key, value) {
  const spec = CONFIG_KEYS[key];
  if (!spec) {
    throw new Error(`Unknown config key "${key}". Known keys: ${Object.keys(CONFIG_KEYS).join(", ")}`);
  }
  if (spec.type === "int") {
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < spec.min || n > spec.max) {
      throw new Error(`${key} must be an integer between ${spec.min} and ${spec.max}`);
    }
    return n;
  }
  if (spec.type === "number") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < spec.min || n > spec.max) {
      throw new Error(`${key} must be a number between ${spec.min} and ${spec.max}`);
    }
    return n;
  }
  if (spec.type === "enum") {
    const s = String(value);
    if (!spec.values.includes(s)) throw new Error(`${key} must be one of: ${spec.values.join(", ")}`);
    return s;
  }
  return String(value);
}

export function setConfigValue(key, value, env = process.env) {
  const coerced = coerceConfigValue(key, value);
  const path = configPath(env);
  const { values } = loadConfig(env, path);
  const next = { ...values, [key]: coerced };
  if (coerced === "") delete next[key];
  saveConfig(env, next, path);
  return { key, value: coerced, path };
}

export function unsetConfigValue(key, env = process.env) {
  if (!CONFIG_KEYS[key]) throw new Error(`Unknown config key "${key}".`);
  const path = configPath(env);
  const { values } = loadConfig(env, path);
  const next = { ...values };
  const existed = key in next;
  delete next[key];
  saveConfig(env, next, path);
  return { key, removed: existed, path };
}

function firstDefined(...candidates) {
  for (const c of candidates) {
    if (c !== undefined && c !== null && c !== "") return c;
  }
  return undefined;
}

/**
 * Resolve effective runtime config.
 * CLI `flags` use the raw --flag keys (base-url, model, max-steps, temperature, timeout, units, place).
 */
export function resolveConfig({ env = process.env, flags = {} } = {}) {
  const { path, values: file, warning } = loadConfig(env);
  const pick = (...args) => firstDefined(...args);
  const asNum = (v) => {
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const unitsPicked = pick(flags.units, env.FARM_UNITS, file.units, "");
  const countryCode = normalizeCountryCode(pick(flags.country, env.FARM_COUNTRY, file.countryCode, ""));
  const latitude = asNum(pick(flags.latitude, env.FARM_LATITUDE, file.latitude));
  const longitude = asNum(pick(flags.longitude, env.FARM_LONGITUDE, file.longitude));
  const cfg = {
    baseUrl: String(pick(flags["base-url"], env.FARM_BASE_URL, file.baseUrl, "http://127.0.0.1:1234/v1")).replace(/\/+$/, ""),
    apiKey: env.FARM_API_KEY || env.OPENAI_API_KEY || "",
    model: String(pick(flags.model, env.FARM_MODEL, file.model, "") ?? ""),
    timeoutMs: Number(pick(flags.timeout, env.FARM_TIMEOUT_MS, file.timeoutMs, 120000)),
    maxSteps: Number(pick(flags["max-steps"], env.FARM_MAX_STEPS, file.maxSteps, 8)),
    temperature: Number(pick(flags.temperature, env.FARM_TEMPERATURE, file.temperature, 0.2)),
    units: ["fahrenheit", "celsius"].includes(unitsPicked) ? unitsPicked : defaultUnitsFor(countryCode),
    unitsSource: ["fahrenheit", "celsius"].includes(unitsPicked) ? "explicit" : "country-default",
    place: String(pick(flags.place, env.FARM_PLACE, file.place, "") ?? ""),
    country: String(pick(flags.countryName, env.FARM_COUNTRY_NAME, file.country, "") ?? ""),
    countryCode,
    latitude,
    longitude,
    timezone: String(pick(flags.timezone, env.FARM_TIMEZONE, file.timezone, "") ?? ""),
    hemisphere: latitude != null ? hemisphereFor(latitude) : null,
    visionModel: String(pick(flags["vision-model"], env.FARM_VISION_MODEL, file.visionModel, "") ?? ""),
    cannaaiUrl: String(pick(flags.cannaai, env.FARM_CANNAAI_URL, file.cannaaiUrl, "") ?? ""),
    cannaaiToken: env.FARM_CANNAAI_TOKEN || "",
    configPath: path,
    configWarning: warning,
  };
  // Guard against garbage from env/config so a bad value never silently breaks a run.
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs < 1000) cfg.timeoutMs = 120000;
  if (!Number.isFinite(cfg.maxSteps) || cfg.maxSteps < 1) cfg.maxSteps = 8;
  if (!Number.isFinite(cfg.temperature)) cfg.temperature = 0.2;
  if (!["fahrenheit", "celsius"].includes(cfg.units)) cfg.units = "fahrenheit";
  return cfg;
}
