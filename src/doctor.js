// Doctor: end-to-end health check of the model endpoint, config, journal
// and live data sources. Shared by `farm-harness doctor` and the TUI /doctor.

import { accessSync, constants, existsSync } from "node:fs";
import { dirname } from "node:path";
import { VERSION } from "./version.js";
import { journalPath } from "./journal-store.js";
import { geocode, weatherForecast, frostDates } from "./tools/weather.js";
import { cannaaiBaseUrl } from "./tools/cannaai.js";
import { listSensors } from "./tools/sensors.js";
import { dataSourcesSummary } from "./region.js";

async function timed(fn) {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: err, ms: Date.now() - t0 };
  }
}

function writableDir(path) {
  if (existsSync(path)) {
    try {
      accessSync(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
  return writableDir(dirname(path));
}

/**
 * Run every core check in parallel. Never throws: each check records ok/detail/ms.
 * Returns { ok, version, node, endpoint, model, checks, tookMs }.
 */
export async function runDoctor(cfg, client, { place = "Huber Heights, Ohio" } = {}) {
  const started = Date.now();
  const checks = [];
  const add = (name, ok, detail, ms, extra = {}) => checks.push({ name, ok: Boolean(ok), detail: String(detail ?? ""), ms, ...extra });

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("Node version", nodeMajor >= 20, `v${process.versions.node} (needs ≥ 20)`, null, { order: 0 });

  add(
    "Config",
    !cfg.configWarning,
    cfg.configWarning || `${cfg.configPath}${existsSync(cfg.configPath) ? " (loaded)" : " (not created yet — defaults in use)"}`,
    null,
    { order: 1 },
  );

  const jp = journalPath();
  const jdir = dirname(jp);
  const jw = writableDir(jdir);
  add("Journal path", jw, `${jp}${jw ? "" : " — directory not writable"}`, null, { order: 2 });

  const ping = await timed(() => client.ping());
  add("LLM endpoint reachable", ping.ok, ping.ok ? cfg.baseUrl : ping.error.message, ping.ms, { order: 3 });

  const model = await timed(() => client.discoverModel());
  add("Model discovered", model.ok, model.ok ? model.value : model.error.message, model.ms, { order: 4 });

  const geo = await timed(async () => {
    if (cfg.latitude != null && cfg.longitude != null) {
      return { results: [{ name: cfg.place || "saved location", admin1: "", country: cfg.country || "", latitude: cfg.latitude, longitude: cfg.longitude, countryCode: cfg.countryCode || "", timezone: cfg.timezone || "" }] };
    }
    return geocode(place);
  });
  const first = geo.ok ? geo.value.results?.[0] : null;
  add("Geocoding (Open-Meteo)", geo.ok && Boolean(first), geo.ok ? (first ? `${first.name}${first.admin1 ? ", " + first.admin1 : first.country ? ", " + first.country : ""} ${first.latitude},${first.longitude}` : "no results") : geo.error.message, geo.ms, { order: 5 });

  const countryCode = cfg.countryCode || (first ? first.countryCode || "" : "");
  if (first) {
    const wx = await timed(() => weatherForecast(first.latitude, first.longitude, { days: 3, units: cfg.units || "fahrenheit" }));
    const detail = wx.ok
      ? `current ${wx.value.current?.temperature}${wx.value.current?.unit || ""}, ${wx.value.daily?.length || 0} days`
      : wx.error.message;
    add("Weather forecast (Open-Meteo)", wx.ok, detail, wx.ms, { order: 6 });

    const z = await timed(() => frostDates(first.latitude, first.longitude, { countryCode }));
    const zoneOk = z.ok && Boolean(z.value?.zone);
    const zoneDetail = zoneOk
      ? `zone ${z.value.zone.zone}, season ${z.value.seasonDays}d · ${z.value.method === "era5-normals" ? "computed ERA5 normals" : "USDA/CropGraph"}`
      : z.ok
        ? z.value?.warning || z.value?.error || "no zone"
        : z.error.message;
    add("Zone / frost dates", zoneOk, zoneDetail, z.ms, { order: 7 });
  } else {
    add("Weather forecast (Open-Meteo)", false, "skipped — geocoding failed", null, { order: 6 });
    add("Zone / frost dates", false, "skipped — geocoding failed", null, { order: 7 });
  }

  // Location / country routing summary (from setup or config).
  if (cfg.place || cfg.countryCode || countryCode) {
    const code = countryCode || "";
    add(
      "Location & data routing",
      true,
      `${cfg.place || first?.name || "(no saved place)"}${cfg.country ? ` · ${cfg.country}` : ""}${code ? ` (${code})` : ""} · units ${cfg.units}${cfg.unitsSource === "country-default" ? " (country default)" : ""}\n${dataSourcesSummary(code, cfg.latitude ?? first?.latitude, cfg.longitude ?? first?.longitude).replace(/^/gm, "      ")}`,
      null,
      { order: 7.5 },
    );
  } else {
    add(
      "Location & data routing",
      true,
      "no saved location yet — run `farm-harness setup` so data comes from your country (alerts, zone, soil, units)",
      null,
      { order: 7.5, skipped: true, optional: true },
    );
  }

  // Sensor sources (optional hardware connectors).
  const sen = listSensors();
  if (sen.count > 0) {
    const ready = sen.sources.filter((s) => s.envSatisfied).length;
    add("Sensor sources (optional)", true, `${sen.count} configured (${sen.sources.map((s) => `${s.name}:${s.preset}`).join(", ")}); ${ready}/${sen.count} have their required env vars set — read with /read or sensor_read`, null, { order: 9.5, optional: true });
  } else {
    add("Sensor sources (optional)", true, "none configured (optional — add your weather station / Home Assistant / Ecowitt / DIY probe with `farm-harness sensors add`)", null, { order: 9.5, skipped: true, optional: true });
  }

  // Optional: vision model availability on the endpoint.
  const vision = await timed(async () => {
    if (typeof client.listModels !== "function") return [];
    return client.listModels();
  });
  if (vision.ok) {
    const vlms = vision.value.filter((m) => m.vision || m.type === "vlm");
    const loaded = vlms.filter((m) => m.state === "loaded");
    add(
      "Vision model (diagnose_photo)",
      loaded.length > 0 || Boolean(cfg.visionModel),
      cfg.visionModel ? `configured: ${cfg.visionModel}` : loaded.length ? `loaded: ${loaded.map((m) => m.id).join(", ")}` : vlms.length ? `available but not loaded: ${vlms.map((m) => m.id).join(", ")}` : "none found (optional — photo diagnosis needs a VLM)",
      vision.ms,
      { order: 8, skipped: !cfg.visionModel && !vlms.length, optional: true },
    );
  }

  // Optional: CannaAI connector.
  const cannaaiUrl = cfg.cannaaiUrl || process.env.FARM_CANNAAI_URL || "";
  if (cannaaiUrl) {
    const c = await timed(async () => {
      const base = cannaaiBaseUrl(cfg);
      const res = await fetch(`${base}/api/health-check`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
    add("CannaAI connector (optional)", c.ok, c.ok ? `reachable at ${cannaaiBaseUrl(cfg)}` : `${cannaaiBaseUrl(cfg)} — ${c.error.message}`, c.ms, { order: 9, optional: true });
  } else {
    add("CannaAI connector (optional)", true, "not configured (optional — set FARM_CANNAAI_URL or config cannaaiUrl)", null, { order: 9, skipped: true, optional: true });
  }

  checks.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  const required = checks.filter((c) => !c.optional && !c.skipped);
  return {
    ok: required.every((c) => c.ok),
    version: VERSION,
    node: process.version,
    endpoint: cfg.baseUrl,
    model: model.ok ? model.value : null,
    checks,
    tookMs: Date.now() - started,
  };
}
