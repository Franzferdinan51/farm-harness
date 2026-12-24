// Global capability + setup wizard + sensor connectors tests (all offline:
// network is stubbed or served by a local http server in-process).

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  defaultUnitsFor, alertRouting, inConus, hemisphereFor, locationBrief,
  dataSources, dataSourcesSummary, METEOALARM_SLUGS, normalizeCountryCode,
} from "../src/region.js";
import {
  zoneFromMinTempF, computeFrostStats, climateFrostDates, climateGddPredict,
} from "../src/tools/climate.js";
import { soilGridsProfile, soilProfile } from "../src/tools/soil.js";
import { weatherAlerts, frostDates, geocode } from "../src/tools/weather.js";
import { plantingPlan } from "../src/tools/crops.js";
import { gddPredict } from "../src/tools/cropgraph.js";
import { resolveConfig } from "../src/config.js";
import { runSetupWizard, needsSetup, parseUnitsAnswer, formatPlaceLabel } from "../src/setup.js";
import { buildSystemPrompt, SYSTEM_PROMPT } from "../src/prompts.js";
import {
  parseEcowitt, parseHomeAssistant, parseAmbientWeather, parseWeatherUnderground,
  parseShelly, parseTasmota, parseGenericPayload, deriveMetrics, evaluateWarnings,
  tempToC, readSensors, listSensors, sensorHistory, canonicalMetric,
} from "../src/tools/sensors.js";
import { sensorsPath, sensorLogPath, addSensor, removeSensor, loadSensors } from "../src/sensors-store.js";

const BIN = fileURLToPath(new URL("../bin/farm.mjs", import.meta.url));
const runCli = (args, env) =>
  new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8" }, (err, stdout, stderr) =>
      resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: stdout || "", stderr: stderr || "" }),
    );
  });

/** Temporarily replace global fetch with a router fn(url, init, origFetch). */
async function withFetch(router, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const out = await router(String(url), init || {}, orig);
    if (out instanceof Response) return out;
    if (out && out.__text !== undefined) {
      return new Response(out.__text, { status: out.status || 200, headers: out.headers || {} });
    }
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

const jsonResp = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

// ── region / country routing ──

test("region: units follow the country (US/Liberia/Myanmar imperial, everyone else metric)", () => {
  assert.equal(defaultUnitsFor("US"), "fahrenheit");
  assert.equal(defaultUnitsFor("PR"), "fahrenheit");
  assert.equal(defaultUnitsFor("LR"), "fahrenheit");
  assert.equal(defaultUnitsFor("MM"), "fahrenheit");
  for (const c of ["AU", "GB", "CA", "DE", "JP", "KE", "IN", "BR", "ZA", "CN"]) assert.equal(defaultUnitsFor(c), "celsius", c);
  assert.equal(hemisphereFor(-33.87), "south");
  assert.equal(hemisphereFor(39.84), "north");
  assert.equal(normalizeCountryCode(" au "), "AU");
});

test("region: alert routing picks the right national feed and is honest where none exists", () => {
  assert.equal(alertRouting("US", 39.8, -84.1).provider, "nws");
  assert.equal(alertRouting("", 39.8, -84.1).provider, "nws"); // CONUS box, no country known
  assert.equal(alertRouting("CA", 45.5, -73.6).provider, "eccc");
  const de = alertRouting("DE", 52.5, 13.4);
  assert.equal(de.provider, "meteoalarm");
  assert.equal(de.slug, "germany");
  assert.equal(alertRouting("GB", 51.5, -0.12).slug, "united-kingdom");
  for (const cc of ["AU", "NZ", "KE", "JP", "IN", "BR", "CN"]) {
    const r = alertRouting(cc, 0, 0);
    assert.equal(r.provider, "none", cc);
    assert.match(r.note, /national meteorological service|No keyless official alert feed/);
  }
  // Unknown country outside CONUS must NOT fall back to NWS.
  assert.equal(alertRouting("", -33.87, 151.21).provider, "none");
  assert.ok(Object.keys(METEOALARM_SLUGS).length >= 25);
});

test("region: locationBrief + buildSystemPrompt carry place, units, country and hemisphere", () => {
  const cfg = { place: "Sydney, New South Wales, Australia", country: "Australia", countryCode: "AU", latitude: -33.87, longitude: 151.21, timezone: "Australia/Sydney", hemisphere: "south", units: "celsius" };
  const brief = locationBrief(cfg);
  assert.match(brief, /Sydney/);
  assert.match(brief, /country AU/);
  assert.match(brief, /33\.87°S 151\.21°E/);
  assert.match(brief, /Default units: celsius/);
  assert.match(brief, /NOT available outside the US/);
  assert.match(brief, /southern hemisphere/);
  const sys = buildSystemPrompt(cfg);
  assert.ok(sys.startsWith(SYSTEM_PROMPT));
  assert.match(sys, /GROWER CONTEXT: The grower's saved location is Sydney/);
  // unset location: tells the model not to assume US
  assert.match(locationBrief({}), /do not assume a US location/i);
  // US config: NWS available
  const us = locationBrief({ place: "Dayton, Ohio", countryCode: "US", latitude: 39.84, longitude: -84.12, units: "fahrenheit" });
  assert.match(us, /Default units: fahrenheit/);
  assert.match(us, /NWS official forecast is available/);
  // prompt rules mention the global routing + sensors
  assert.match(SYSTEM_PROMPT, /weather_alerts routes to the right national feed/);
  assert.match(SYSTEM_PROMPT, /SoilGrids/);
  assert.match(SYSTEM_PROMPT, /sensor_read/);
  assert.match(SYSTEM_PROMPT, /never assume US customary/i);
  const src = dataSources("AU", -33.87, 151.21);
  assert.equal(src.alertsProvider, "none");
  assert.match(src.soil, /SoilGrids/);
  assert.match(dataSourcesSummary("US", 39.8, -84.1), /NWS|SSURGO|CropGraph/);
});

// ── climate: frost stats / zone / GDD from ERA5 ──

test("climate: USDA zone mapping from annual minimum temperature", () => {
  assert.equal(zoneFromMinTempF(60).zone, "13a"); // tropical
  assert.equal(zoneFromMinTempF(0).zone, "7a");
  assert.equal(zoneFromMinTempF(-3).zone, "6b");
  assert.equal(zoneFromMinTempF(-7).zone, "6a");
  assert.equal(zoneFromMinTempF(-45).zone, "2b");
  assert.equal(zoneFromMinTempF(0).minTempF, 0);
  assert.equal(zoneFromMinTempF(0).maxTempF, 5);
});

// Build synthetic daily series for computeFrostStats.
function synthesize(years, fn) {
  const dates = [];
  const mins = [];
  for (const y of years) {
    const d = new Date(Date.UTC(y, 0, 1));
    while (d.getUTCFullYear() === y) {
      const iso = d.toISOString().slice(0, 10);
      dates.push(iso);
      mins.push(fn(iso, y));
      d.setUTCDate(d.getUTCDate() + 1);
    }
  }
  return { dates, mins };
}

test("climate: computeFrostStats — northern hemisphere median last/first frost + season", () => {
  // North: frost through Apr 15 (last), returns Oct 20 (first) each year, varying a bit.
  const years = [2019, 2020, 2021, 2022];
  const { dates, mins } = synthesize(years, (iso) => {
    const mmdd = iso.slice(5);
    if (mmdd <= "04-15" || mmdd >= "10-20") return -2;
    return 12;
  });
  const s = computeFrostStats(dates, mins, { hemisphere: "north" });
  assert.equal(s.hemisphere, "north");
  assert.equal(s.frostFree, false);
  assert.equal(s.lastSpring, "04-15");
  assert.equal(s.firstFall, "10-20");
  assert.equal(s.seasonDays, 188); // Apr 15 -> Oct 20
  assert.equal(s.years, 4);
  assert.equal(s.lastSpringRange.earliest, "04-15");
  // Zone from annual min: -2°C every year → ~28.4°F → zone 9? floor((28.4+60)/5)=17 → floor(17/2)+1=9, sub b → "9b"
  assert.equal(s.annualMinAvgC, -2);
});

test("climate: computeFrostStats — southern hemisphere season runs mid-year", () => {
  // Sydney-like: air frost only in Jul (winter), none Jan-Jun.
  const years = [2020, 2021, 2022, 2023];
  const { dates, mins } = synthesize(years, (iso) => {
    const mmdd = iso.slice(5);
    if (mmdd >= "07-05" && mmdd <= "07-25") return -1.5;
    return 10;
  });
  const s = computeFrostStats(dates, mins, { hemisphere: "south" });
  assert.equal(s.hemisphere, "south");
  assert.equal(s.lastSpring, "07-25"); // last frost of the cold season
  assert.equal(s.firstFall, null); // none in Jan-Jun in this fixture
  assert.equal(s.lastSpringRange.earliest, "07-25");
});

test("climate: computeFrostStats — frost-free tropical climate", () => {
  const years = [2021, 2022, 2023];
  const { dates, mins } = synthesize(years, () => 21);
  const s = computeFrostStats(dates, mins, { hemisphere: "north" });
  assert.equal(s.frostFree, true);
  assert.equal(s.lastSpring, null);
  assert.equal(s.firstFall, null);
  assert.equal(s.seasonDays, 365);
  assert.equal(s.annualMinAvgC, 21);
});

/** Synthetic ERA5 archive payload for a coordinate (to stub the archive API). */
function fakeArchive(years, fn) {
  const { dates, mins } = synthesize(years, fn);
  return {
    daily: {
      time: dates,
      temperature_2m_min: mins,
      temperature_2m_max: mins.map((m) => (fn.__tmax != null ? fn.__tmax : m + 10)),
    },
  };
}

test("climate: climateFrostDates computes dates + zone from ERA5 for a southern-hemisphere point", async () => {
  const nowYear = new Date().getUTCFullYear();
  const endYear = nowYear - 1;
  const years = [];
  for (let y = endYear - 4; y <= endYear; y++) years.push(y);
  const payload = fakeArchive(years, (iso) => {
    const mmdd = iso.slice(5);
    if (mmdd >= "07-01" && mmdd <= "08-10") return -1; // winter frosts (last Aug 10)
    if (mmdd >= "05-01" && mmdd <= "05-15") return -1; // autumn frosts (first May 1)
    return 11;
  });
  const r = await withFetch(async (url) => {
    if (url.startsWith("https://archive-api.open-meteo.com/")) return jsonResp(payload);
    throw new Error("unexpected URL " + url);
  }, () => climateFrostDates(-33.87, 151.21, { years: 5 }));
  assert.equal(r.ok, true);
  assert.equal(r.method, "era5-normals");
  assert.equal(r.hemisphere, "south");
  assert.equal(r.frostDates.lastSpring, "08-10");
  assert.equal(r.frostDates.firstFall, "05-01");
  assert.ok(r.zone?.zone, "zone computed");
  assert.equal(r.zone.source, "era5-normals");
  assert.match(r.source, /ERA5 reanalysis/);
  assert.match(r.note, /not an official/i);
  assert.equal(r.years, 5);
  // Southern season length: Aug 10 -> May 15 next year ≈ 278 days
  assert.ok(r.seasonDays > 250 && r.seasonDays < 290, `season ${r.seasonDays}`);
});

test("climate: climateGddPredict accumulates GDD from ERA5 normals", async () => {
  const nowYear = new Date().getUTCFullYear();
  const endYear = nowYear - 1;
  const years = [endYear - 3, endYear - 2, endYear - 1, endYear];
  // tmin 60°F(15.6C), tmax 74°F(23.3C) → mean ≈ 19.4°C; base 50°F=10°C → ~9.4 GDD/day.
  function gen(y) {
    const dates = [];
    const tmin = [];
    const tmax = [];
    const d = new Date(Date.UTC(y, 0, 1));
    while (d.getUTCFullYear() === y) {
      dates.push(d.toISOString().slice(0, 10));
      tmin.push(15.6);
      tmax.push(23.3);
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return { daily: { time: dates, temperature_2m_min: tmin, temperature_2m_max: tmax } };
  }
  const r = await withFetch(async (url) => {
    const sm = url.match(/start_date=(\d{4})/);
    const em = url.match(/end_date=(\d{4})/);
    if (!url.startsWith("https://archive-api.open-meteo.com/") || !sm || !em) throw new Error("unexpected URL " + url);
    const days = { time: [], temperature_2m_min: [], temperature_2m_max: [] };
    for (let y = Number(sm[1]); y <= Number(em[1]); y++) {
      const g = gen(y).daily;
      days.time.push(...g.time);
      days.temperature_2m_min.push(...g.temperature_2m_min);
      days.temperature_2m_max.push(...g.temperature_2m_max);
    }
    return jsonResp({ daily: days });
  }, () => climateGddPredict(-33.87, 151.21, "tomato", `${endYear}-10-01`, { years: 4 }));
  assert.equal(r.ok, true);
  assert.equal(r.method, "era5-gdd-normals");
  assert.equal(r.crop, "tomato");
  assert.equal(r.gddModel.baseTempF, 50);
  assert.ok(r.prediction.estimatedHarvestEarliest);
  assert.ok(r.prediction.estimatedHarvestLatest);
  // ~9.4 GDD/day: Oct 1 sowing reaches the tomato target late the FOLLOWING spring/summer,
  // so the predicted harvest must roll its year over instead of printing plantYear.
  assert.match(r.prediction.estimatedHarvestEarliest, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Date.parse(r.prediction.estimatedHarvestEarliest) > Date.parse(r.plantDate), "harvest after sowing");
  assert.ok(Date.parse(r.prediction.estimatedHarvestLatest) >= Date.parse(r.prediction.estimatedHarvestEarliest));
  assert.ok(r.prediction.yearsEvaluated >= 1);
  assert.equal(r.prediction.confidence === "moderate" || r.prediction.confidence === "low", true);
});

// ── soil: SoilGrids fallback ──

const SOILGRIDS_FIXTURE = {
  properties: {
    layers: [
      { name: "clay", depths: [{ label: "0-5cm", values: { mean: 219 } }] },
      { name: "sand", depths: [{ label: "0-5cm", values: { mean: 552 } }] },
      { name: "silt", depths: [{ label: "0-5cm", values: { mean: 229 } }] },
      { name: "phh2o", depths: [{ label: "0-5cm", values: { mean: 58 } }] },
      { name: "soc", depths: [{ label: "0-5cm", values: { mean: 307 } }] },
      { name: "nitrogen", depths: [{ label: "0-5cm", values: { mean: 226 } }] },
    ],
  },
};

test("soil: SoilGrids profile parse (units, texture, pH) + nudging when the 250 m cell is empty", async () => {
  let calls = 0;
  const r = await withFetch(async (url) => {
    calls++;
    if (url.includes("rest.isric.org/soilgrids")) return jsonResp(SOILGRIDS_FIXTURE);
    throw new Error("unexpected " + url);
  }, () => soilGridsProfile(-34.0, 150.7));
  assert.equal(calls, 1);
  assert.equal(r.ok, true);
  assert.equal(r.method, "soilgrids");
  assert.equal(r.ph, 5.8);
  assert.equal(r.sandPct, 55);
  assert.equal(r.clayPct, 22);
  assert.equal(r.siltPct, 23);
  assert.equal(r.organicCarbonGkg, 30.7);
  assert.ok(r.texture, "texture class set");
  assert.match(r.source, /SoilGrids/);
  assert.match(r.interpretation, /Slightly acidic|Acidic/);

  // First call returns all-null, next returns data → nudged
  let n = 0;
  const empty = { properties: { layers: SOILGRIDS_FIXTURE.properties.layers.map((l) => ({ name: l.name, depths: [{ label: "0-5cm", values: { mean: null } }] })) } };
  const r2 = await withFetch(async (url) => {
    n++;
    return jsonResp(n === 1 ? empty : SOILGRIDS_FIXTURE);
  }, () => soilGridsProfile(51.5, -0.12));
  assert.equal(r2.ok, true);
  assert.equal(r2.coordinates.nudged, true);
  assert.ok(n >= 2);
});

test("soil: soilProfile routes non-US to SoilGrids and never calls CropGraph", async () => {
  const urls = [];
  await withFetch(async (url) => {
    urls.push(url);
    if (url.includes("rest.isric.org")) return jsonResp(SOILGRIDS_FIXTURE);
    throw new Error("unexpected " + url);
  }, async () => {
    const r = await soilProfile(-33.87, 151.21, { countryCode: "AU" });
    assert.equal(r.ok, true);
    assert.equal(r.method, "soilgrids");
  });
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes("rest.isric.org"));
});

// ── alerts: per-country feeds ──

test("weather_alerts: Canada -> ECCC GeoMet parsed", async () => {
  const fixture = {
    features: [
      {
        properties: {
          alert_type: "warning",
          alert_name_en: "Snowfall warning",
          alert_short_name_en: "Snowfall",
          feature_name_en: "Montréal",
          province: "QC",
          risk_colour_en: "yellow",
          validity_datetime: "2026-12-24T00:00:00Z",
          expiration_datetime: "2099-01-01T00:00:00Z",
          alert_text_en: "Snow at times heavy. 15 to 25 cm expected.",
          impact_en: "moderate",
        },
      },
      {
        properties: { alert_type: "statement", alert_name_en: "Old", expiration_datetime: "2001-01-01T00:00:00Z" },
      },
    ],
  };
  const r = await withFetch(async (url) => {
    if (url.startsWith("https://api.weather.gc.ca/collections/weather-alerts/items")) return jsonResp(fixture);
    throw new Error("unexpected " + url);
  }, () => weatherAlerts(45.5, -73.6, { countryCode: "CA" }));
  assert.equal(r.ok, true);
  assert.equal(r.count, 1, "expired alert dropped");
  assert.equal(r.alerts[0].event, "Snowfall warning");
  assert.equal(r.alerts[0].area, "Montréal");
  assert.match(r.alerts[0].description, /Snow at times heavy/);
  assert.match(r.source, /Environment and Climate Change Canada/);
});

test("weather_alerts: Europe -> Meteoalarm Atom feed parsed and region-filtered", async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">
<entry>
  <cap:areaDesc>Bavaria</cap:areaDesc>
  <cap:event>Yellow Wind</cap:event>
  <cap:severity>Moderate</cap:severity>
  <cap:onset>2026-12-24T00:00:00+00:00</cap:onset>
  <cap:expires>2099-12-25T00:00:00+00:00</cap:expires>
  <cap:instruction>Secure loose objects.</cap:instruction>
</entry>
<entry>
  <cap:areaDesc>North Sea Coast</cap:areaDesc>
  <cap:event>Orange Gale</cap:event>
  <cap:severity>Severe</cap:severity>
  <cap:expires>2099-12-25T00:00:00+00:00</cap:expires>
</entry>
<entry>
  <cap:areaDesc>Old</cap:areaDesc>
  <cap:event>Old Alert</cap:event>
  <cap:expires>2001-01-01T00:00:00+00:00</cap:expires>
</entry>
</feed>`;
  const urls = [];
  const r = await withFetch(async (url) => {
    urls.push(url);
    if (url.startsWith("https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-germany")) return { __text: xml };
    throw new Error("unexpected " + url);
  }, () => weatherAlerts(48.1, 11.6, { countryCode: "DE", region: "Bavaria" }));
  assert.ok(urls[0].includes("meteoalarm-legacy-atom-germany"));
  assert.equal(r.ok, true);
  assert.equal(r.count, 1, "region narrowed to Bavaria and expired entry dropped");
  assert.equal(r.coverage, "area-match");
  assert.equal(r.alerts[0].event, "Yellow Wind");
  assert.match(r.source, /Meteoalarm/);
});

test("weather_alerts: Australia (no keyless feed) is honest and calls nothing", async () => {
  const r = await withFetch(async (url) => { throw new Error("should not fetch " + url); }, () =>
    weatherAlerts(-33.87, 151.21, { countryCode: "AU" }));
  assert.equal(r.ok, true);
  assert.equal(r.coverage, "none");
  assert.equal(r.count, 0);
  assert.deepEqual(r.alerts, []);
  assert.match(r.note, /No keyless official alert feed is wired for Australia/);
});

// ── frost_dates / planting_plan / gdd_predict global fallbacks ──

test("frost_dates: non-US goes to ERA5; US uses CropGraph (never ERA5 first)", async () => {
  const nowYear = new Date().getUTCFullYear();
  const endYear = nowYear - 1;
  const years = [];
  for (let y = endYear - 9; y <= endYear; y++) years.push(y);
  const payload = fakeArchive(years, (iso) => {
    const mmdd = iso.slice(5);
    if (mmdd >= "07-01" && mmdd <= "08-15") return -1;
    if (mmdd >= "05-01" && mmdd <= "05-10") return -1;
    return 12;
  });
  const urls = [];
  const r = await withFetch(async (url) => {
    urls.push(url);
    if (url.startsWith("https://archive-api.open-meteo.com/")) return jsonResp(payload);
    throw new Error("unexpected " + url);
  }, () => frostDates(-33.87, 151.21, { countryCode: "AU" }));
  assert.equal(urls.length, 1, "CropGraph skipped for AU");
  assert.equal(r.method, "era5-normals");
  assert.equal(r.frostDates.lastSpring, "08-15");
  assert.equal(r.frostDates.firstFall, "05-01");

  // US: CropGraph is used
  const usUrls = [];
  const us = await withFetch(async (url) => {
    usUrls.push(url);
    if (url.includes("api.cropgraph.com/api/zone")) return jsonResp({ coordinates: { lat: 39.84, lng: -84.12 }, zone: { zone: "6b" }, frostDates: { lastSpring: "04-10", firstFall: "10-25" }, seasonDays: 198, climateType: "continental" });
    throw new Error("unexpected " + url);
  }, () => frostDates(39.84, -84.12, { countryCode: "US" }));
  assert.equal(usUrls.length, 1);
  assert.equal(us.frostDates.lastSpring, "04-10");
  assert.equal(us.method, "usda-cropgraph");
});

test("planting_plan: outside the US uses ERA5 frost dates + bundled crops (no CropGraph)", async () => {
  const nowYear = new Date().getUTCFullYear();
  const years = [];
  for (let y = nowYear - 6; y <= nowYear - 1; y++) years.push(y);
  const payload = fakeArchive(years, (iso) => {
    const mmdd = iso.slice(5);
    if (mmdd >= "07-20" && mmdd <= "08-20") return -1;
    if (mmdd >= "05-10" && mmdd <= "05-20") return -1;
    return 12;
  });
  const urls = [];
  const r = await withFetch(async (url) => {
    urls.push(url);
    if (url.startsWith("https://archive-api.open-meteo.com/")) return jsonResp(payload);
    throw new Error("unexpected " + url);
  }, () => plantingPlan(-33.87, 151.21, { countryCode: "AU" }));
  assert.ok(urls.every((u) => u.startsWith("https://archive-api.open-meteo.com/")), urls.join(","));
  assert.equal(r.ok, true);
  assert.equal(r.method, "era5-frost-plan");
  assert.equal(r.hemisphere, "south");
  assert.equal(r.frostDates.lastSpring, "08-20");
  assert.ok(Array.isArray(r.candidates) && r.candidates.length > 0);
  const withWindows = r.candidates.filter((c) => c.windows);
  assert.ok(withWindows.length > 0, "dated windows present");
  assert.match(r.source, /ERA5/);
});

test("cropgraph.gddPredict falls back to ERA5 normals when CropGraph is unavailable", async () => {
  const nowYear = new Date().getUTCFullYear();
  const endYear = nowYear - 1;
  function gen(y) {
    const dates = [];
    const tmin = [];
    const tmax = [];
    const d = new Date(Date.UTC(y, 0, 1));
    while (d.getUTCFullYear() === y) {
      dates.push(d.toISOString().slice(0, 10));
      tmin.push(15.6);
      tmax.push(23.3);
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return { daily: { time: dates, temperature_2m_min: tmin, temperature_2m_max: tmax } };
  }
  const r = await withFetch(async (url) => {
    if (url.startsWith("https://api.cropgraph.com/api/gdd")) return new Response(JSON.stringify({ error: "OUT_OF_AREA" }), { status: 400 });
    const sm = url.match(/start_date=(\d{4})/);
    const em = url.match(/end_date=(\d{4})/);
    if (url.startsWith("https://archive-api.open-meteo.com/") && sm && em) {
      const days = { time: [], temperature_2m_min: [], temperature_2m_max: [] };
      for (let y = Number(sm[1]); y <= Number(em[1]); y++) {
        const g = gen(y).daily;
        days.time.push(...g.time);
        days.temperature_2m_min.push(...g.temperature_2m_min);
        days.temperature_2m_max.push(...g.temperature_2m_max);
      }
      return jsonResp({ daily: days });
    }
    throw new Error("unexpected " + url);
  }, () => gddPredict(-33.87, 151.21, "tomato", `${endYear}-09-01`));
  assert.equal(r.ok, true);
  assert.equal(r.method, "era5-gdd-normals");
  assert.match(r.usSurveyNote || "", /CropGraph/);
});

// ── config: new keys + country-default units ──

test("config: new location keys resolve, country default units apply, env overrides file", () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-cfg2-"));
  const cfgPath = join(dir, "config.json");
  const env = { FARM_CONFIG: cfgPath };
  // No units set anywhere, AU saved in file -> celsius default
  writeFileSync(cfgPath, JSON.stringify({ place: "Sydney, NSW", countryCode: "au", country: "Australia", latitude: -33.87, longitude: 151.21, timezone: "Australia/Sydney" }));
  const cfg = resolveConfig({ env });
  assert.equal(cfg.countryCode, "AU");
  assert.equal(cfg.latitude, -33.87);
  assert.equal(cfg.longitude, 151.21);
  assert.equal(cfg.hemisphere, "south");
  assert.equal(cfg.units, "celsius");
  assert.equal(cfg.unitsSource, "country-default");
  // explicit units win
  const cfg2 = resolveConfig({ env: { ...env, FARM_UNITS: "fahrenheit" } });
  assert.equal(cfg2.units, "fahrenheit");
  assert.equal(cfg2.unitsSource, "explicit");
  // US default stays fahrenheit when nothing set
  const cfg3 = resolveConfig({ env: { FARM_CONFIG: cfgPath, FARM_COUNTRY: "US" } });
  assert.equal(cfg3.units, "fahrenheit");
  assert.equal(cfg3.countryCode, "US");
  // env lat/lon
  const cfg4 = resolveConfig({ env: { FARM_CONFIG: cfgPath, FARM_LATITUDE: "45.5", FARM_LONGITUDE: "-73.6" } });
  assert.equal(cfg4.latitude, 45.5);
  assert.equal(cfg4.longitude, -73.6);
  assert.equal(cfg4.hemisphere, "north");
});

// ── setup wizard ──

const SYDNEY = { name: "Sydney", latitude: -33.86785, longitude: 151.20732, country: "Australia", countryCode: "AU", admin1: "New South Wales", timezone: "Australia/Sydney" };
const PERTH = { name: "Perth", latitude: -31.95224, longitude: 115.8614, country: "Australia", countryCode: "AU", admin1: "Western Australia", timezone: "Australia/Perth" };
const NAIROBI = { name: "Nairobi", latitude: -1.28639, longitude: 36.81722, country: "Kenya", countryCode: "KE", admin1: "Nairobi County", timezone: "Africa/Nairobi" };

function scriptedIo(lines) {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  let idx = 0;
  output.on("data", (d) => {
    const s = d.toString();
    out += s;
    // readline drops lines that arrive before question(); answer when a prompt shows up instead.
    if (/(: |\? )$/.test(s) && idx < lines.length) {
      const line = lines[idx++];
      setImmediate(() => input.write(`${line}\n`));
    }
  });
  return { input, output, getText: () => out };
}

test("setup wizard: picks from multiple matches, defaults units by country, saves config, prints data sources", async () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-wiz-"));
  const env = { FARM_CONFIG: join(dir, "config.json") };
  const io = scriptedIo(["sydney", "2", ""]); // search -> pick 2 (Perth) -> Enter accepts default units
  let queries = 0;
  const geocoder = async (q) => {
    queries++;
    if (q.toLowerCase() === "sydney") return { ok: true, results: [SYDNEY, PERTH] };
    return { ok: true, results: [] };
  };
  const r = await runSetupWizard({ input: io.input, output: io.output, env, flags: {}, geocoder });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.ok, true);
  assert.equal(queries, 1);
  assert.match(r.place, /Perth/);
  assert.equal(r.countryCode, "AU");
  assert.equal(r.hemisphere, "south");
  assert.equal(r.units, "celsius", "AU gets celsius by default");
  const saved = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  assert.match(saved.place, /Perth/);
  assert.equal(saved.countryCode, "AU");
  assert.equal(saved.latitude, -31.95224);
  assert.equal(saved.longitude, 115.8614);
  assert.equal(saved.timezone, "Australia/Perth");
  assert.equal(saved.units, "celsius");
  const text = io.getText();
  assert.match(text, /Which one\?/);
  assert.match(text, /SoilGrids/);
  assert.match(text, /No keyless official alert feed is wired for Australia/);
  // and resolveConfig now reflects it
  const cfg = resolveConfig({ env });
  assert.equal(cfg.place, saved.place);
  assert.equal(cfg.units, "celsius");
  assert.equal(needsSetup(cfg), false);
});

test("setup wizard: no-match re-asks; cancel saves nothing; Kenya gets celsius; US gets fahrenheit", async () => {
  // no match then match
  {
    const dir = mkdtempSync(join(tmpdir(), "farm-wiz2-"));
    const env = { FARM_CONFIG: join(dir, "config.json") };
    const io = scriptedIo(["nowhereville", "nairobi", ""]);
    const geocoder = async (q) => (q.toLowerCase() === "nairobi" ? { ok: true, results: [NAIROBI] } : { ok: true, results: [] });
    const r = await runSetupWizard({ input: io.input, output: io.output, env, flags: {}, geocoder });
    assert.equal(r.ok, true);
    assert.equal(r.countryCode, "KE");
    assert.equal(r.units, "celsius");
    assert.match(io.getText(), /No match for "nowhereville"/);
  }
  // cancel
  {
    const dir = mkdtempSync(join(tmpdir(), "farm-wiz3-"));
    const env = { FARM_CONFIG: join(dir, "config.json") };
    const io = scriptedIo(["q"]);
    const r = await runSetupWizard({ input: io.input, output: io.output, env, flags: {}, geocoder: async () => ({ ok: true, results: [SYDNEY] }) });
    assert.equal(r.ok, false);
    assert.equal(r.cancelled, true);
    assert.equal(existsSync(join(dir, "config.json")), false);
  }
  // US -> fahrenheit default
  {
    const dir = mkdtempSync(join(tmpdir(), "farm-wiz4-"));
    const env = { FARM_CONFIG: join(dir, "config.json") };
    const DAYTON = { name: "Dayton", latitude: 39.75895, longitude: -84.19161, country: "United States", countryCode: "US", admin1: "Ohio", timezone: "America/New_York" };
    const io = scriptedIo(["dayton ohio", ""]);
    const r = await runSetupWizard({ input: io.input, output: io.output, env, flags: {}, geocoder: async () => ({ ok: true, results: [DAYTON] }) });
    assert.equal(r.ok, true);
    assert.equal(r.units, "fahrenheit");
    assert.equal(r.countryCode, "US");
  }
  // non-interactive: --place + --yes + --units
  {
    const dir = mkdtempSync(join(tmpdir(), "farm-wiz5-"));
    const env = { FARM_CONFIG: join(dir, "config.json") };
    const r = await runSetupWizard({ env, flags: { place: "sydney", yes: true, units: "fahrenheit" }, geocoder: async () => ({ ok: true, results: [SYDNEY, PERTH] }) });
    assert.equal(r.ok, true);
    assert.match(r.place, /Sydney/);
    assert.equal(r.units, "fahrenheit");
    assert.equal(r.countryCode, "AU");
  }
  assert.equal(parseUnitsAnswer("m", "celsius"), null);
  assert.equal(parseUnitsAnswer("", "celsius"), "celsius");
  assert.equal(parseUnitsAnswer("1", "celsius"), "fahrenheit");
  assert.equal(formatPlaceLabel(NAIROBI), "Nairobi, Nairobi County, Kenya");
});

// ── sensors: parsers ──

test("sensors: Ecowitt parse (ids, units, soil channels, derived VPD/DLI, frost warning)", () => {
  const payload = {
    common_list: [
      { id: "0x02", val: "50.0", unit: "℉" }, // 10°C
      { id: "0x07", val: "80", unit: "%" },
      { id: "0x09", val: "1013.2", unit: "hPa" },
      { id: "0x15", val: "20000", unit: "lux" },
      { id: "0x0D", val: "0.2", unit: "in" },
    ],
    ch_soil: [
      { channel: "1", name: "Soil", temp: { value: "54.0", unit: "℉" }, humidity: [{ id: "x", val: "28", unit: "%" }] },
    ],
    wh25: [{ intemp: { value: "70.0", unit: "℉" }, inhumi: "45", rel: "1013" }],
  };
  const { metrics, extras } = parseEcowitt(payload);
  assert.equal(metrics.temperatureC, 10);
  assert.equal(metrics.humidityPct, 80);
  assert.equal(metrics.pressureHpa, 1013.2);
  assert.equal(metrics.lightLux, 20000);
  assert.equal(metrics.rainfallMm, 5.08);
  assert.equal(metrics.indoorTemperatureC, 21.1);
  assert.equal(metrics.soilTempC, 12.2);
  assert.equal(metrics.soilMoisturePct, 28);
  assert.equal(extras.lightningDistanceKm, undefined);
  const d = deriveMetrics(metrics, { lightHours: 12 });
  assert.ok(d.vpdKpa > 0.2 && d.vpdKpa < 0.6, `vpd ${d.vpdKpa}`);
  assert.equal(d.ppfdFromLux, 370);
  assert.equal(d.estimatedDli, 16);
  const w = evaluateWarnings(metrics, d);
  assert.ok(w.some((x) => /VPD .* very low/.test(x)), w.join("|"));
  assert.ok(evaluateWarnings({ temperatureC: 1 }, {}).some((x) => /Frost risk/.test(x)));
  // freezing warning
  assert.ok(evaluateWarnings({ temperatureC: -2 }, {}).some((x) => /Freezing/.test(x)));
  assert.ok(evaluateWarnings({ temperatureC: 36 }, {}).some((x) => /Heat stress/.test(x)));
  assert.ok(evaluateWarnings({ humidityPct: 92, temperatureC: 20 }, {}).some((x) => /mould/.test(x)));
  assert.ok(evaluateWarnings({ soilMoisturePct: 12 }, {}).some((x) => /dry/.test(x)));
  assert.ok(evaluateWarnings({ batteryPct: 8 }, {}).some((x) => /battery/.test(x)));
  assert.equal(evaluateWarnings({ temperatureC: 22, humidityPct: 55 }, deriveMetrics({ temperatureC: 22, humidityPct: 55 })).length, 0);
});

test("sensors: Home Assistant entities -> metrics via device_class/unit, unavailable skipped", () => {
  const states = [
    { entity_id: "sensor.gh_temp", state: "68.0", attributes: { device_class: "temperature", unit_of_measurement: "°F", friendly_name: "Greenhouse temp" } },
    { entity_id: "sensor.gh_hum", state: "55", attributes: { device_class: "humidity", unit_of_measurement: "%", friendly_name: "Greenhouse RH" } },
    { entity_id: "sensor.soil_moisture", state: "42", attributes: { device_class: "moisture", unit_of_measurement: "%", friendly_name: "Bed 1 soil" } },
    { entity_id: "sensor.lux", state: "12000", attributes: { device_class: "illuminance", unit_of_measurement: "lx" } },
    { entity_id: "sensor.power", state: "0.35", attributes: { device_class: "power", unit_of_measurement: "kW" } },
    { entity_id: "sensor.batt", state: "13.2", attributes: { device_class: "battery", unit_of_measurement: "V" } },
    { entity_id: "binary_sensor.door", state: "on", attributes: {} },
    { entity_id: "sensor.dead", state: "unavailable", attributes: { device_class: "temperature", unit_of_measurement: "°C" } },
  ];
  const r = parseHomeAssistant(states);
  assert.equal(r.metrics.temperatureC, 20);
  assert.equal(r.metrics.humidityPct, 55);
  assert.equal(r.metrics.soilMoisturePct, 42);
  assert.equal(r.metrics.lightLux, 12000);
  assert.equal(r.metrics.powerW, 350);
  assert.equal(r.metrics.batteryPct, undefined, "battery voltage (V) is not percent");
  assert.ok(r.readings.some((x) => x.entity === "sensor.gh_temp" && x.metric === "temperatureC"));
  assert.equal(r.readings.length, 5);
});

test("sensors: Ambient Weather, Weather Underground, Shelly, Tasmota, generic parsers", () => {
  const amb = parseAmbientWeather([{ macAddress: "AA:BB", lastData: { tempf: 77, humidity: 50, soilmoisture1: 31, soiltempf1: 68, baromrelin: 29.92, windspeedmph: 5, hourlyrainin: 0.1, solarradiation: 400 } }]);
  assert.equal(amb.metrics.temperatureC, 25);
  assert.equal(amb.metrics.humidityPct, 50);
  assert.equal(amb.metrics.soilMoisturePct, 31);
  assert.equal(amb.metrics.soilTempC, 20);
  assert.equal(amb.metrics.pressureHpa, 1013.2);
  assert.equal(amb.metrics.windKmh, 8);
  assert.equal(amb.metrics.rainfallMm, 2.54);
  assert.equal(amb.metrics.lightWm2, 400);

  const wu = parseWeatherUnderground({ observations: [{ stationID: "IABC1", metric: { temp: 18.5, humidity: 71, windSpeed: 12, precipRate: 0, precipTotal: 4.2, pressure: 1008.4, dewpt: 13.1, solarRadiation: 120 } }] });
  assert.equal(wu.metrics.temperatureC, 18.5);
  assert.equal(wu.metrics.pressureHpa, 1008.4);
  assert.equal(wu.metrics.rainfallMm, 4.2);
  assert.equal(wu.extras.station, "IABC1");

  const shelly = parseShelly({ "switch:0": { apower: 142.3, energy: { total: 3000 }, temperature: { tC: 41.2 } }, "temperature:0": { tC: 22.5 } });
  assert.equal(shelly.metrics.powerW, 142.3);
  assert.equal(shelly.metrics.energyKwh, 0.05); // 3000 Wh·min / 60000
  assert.equal(shelly.metrics.temperatureC, 22.5); // temperature:0 add-on = ambient
  assert.equal(shelly.metrics.deviceTemperatureC, 41.2); // relay internals

  const tas = parseTasmota({ StatusSNS: { Time: "x", AM2301: { Temperature: 19.4, Humidity: 63, DewPoint: 12.1 }, ENERGY: { Power: 55, Total: 12.34, Voltage: 230 } } });
  assert.equal(tas.metrics.temperatureC, 19.4);
  assert.equal(tas.metrics.humidityPct, 63);
  assert.equal(tas.metrics.powerW, 55);
  assert.equal(tas.metrics.energyKwh, 12.34);
  assert.equal(tas.extras.voltage, 230);

  const gen = parseGenericPayload({ data: { temp: 25.0, rh: 60 } }, { temperatureC: "data.temp", humidityPct: "data.rh" });
  assert.equal(gen.metrics.temperatureC, 25);
  assert.equal(gen.metrics.humidityPct, 60);
  const auto = parseGenericPayload({ sensor: { Temperature: 21.5, Humidity: 64, "Soil Moisture": 38, co2: 620, voltage: 3.3 } });
  assert.equal(auto.metrics.temperatureC, 21.5);
  assert.equal(auto.metrics.humidityPct, 64);
  assert.equal(auto.metrics.soilMoisturePct, 38);
  assert.equal(auto.metrics.co2Ppm, 620);
  assert.equal(auto.extras.voltage, 3.3);
  assert.equal(canonicalMetric("temperature_c"), "temperatureC");
  assert.equal(canonicalMetric("tempf"), "temperatureF");
  assert.equal(canonicalMetric("bogus_xyz"), null);
  assert.equal(tempToC("77", "°F"), 25);
  assert.equal(tempToC("25", "℃"), 25);
});

// ── sensors: live read through a local mock device + log/history + CLI ──

async function startMockDevices() {
  const server = http.createServer((req, res) => {
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { "content-type": type });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.url.startsWith("/get_livedata_info")) {
      return send(200, {
        common_list: [
          { id: "0x02", val: "72", unit: "℉" },
          { id: "0x07", val: "55", unit: "%" },
          { id: "0x09", val: "1005", unit: "hPa" },
        ],
        ch_soil: [{ channel: "1", temp: { value: "65", unit: "℉" }, humidity: [{ val: "35", unit: "%" }] }],
      });
    }
    if (req.url.startsWith("/api/states")) {
      if (req.headers.authorization !== "Bearer test-ha-token") return send(401, { message: "Unauthorized" });
      if (req.url.includes("sensor.gh_temp")) {
        return send(200, { entity_id: "sensor.gh_temp", state: "70", attributes: { device_class: "temperature", unit_of_measurement: "°F", friendly_name: "GH temp" } });
      }
      if (req.url.includes("sensor.gh_hum")) {
        return send(200, { entity_id: "sensor.gh_hum", state: "52", attributes: { device_class: "humidity", unit_of_measurement: "%", friendly_name: "GH humidity" } });
      }
      return send(200, [
        { entity_id: "sensor.gh_temp", state: "70", attributes: { device_class: "temperature", unit_of_measurement: "°F", friendly_name: "GH temp" } },
        { entity_id: "sensor.gh_hum", state: "52", attributes: { device_class: "humidity", unit_of_measurement: "%", friendly_name: "GH humidity" } },
      ]);
    }
    if (req.url.startsWith("/rpc/Shelly.GetStatus")) return send(200, { "switch:0": { apower: 88.5, energy: { total: 6600 } } });
    if (req.url.startsWith("/status")) return send(200, { temperature: 33, meters: [{ power: 10, total: 2000 }] });
    if (req.url.startsWith("/cm?cmnd=Status")) return send(200, { StatusSNS: { DS18B20: { Temperature: 17.2 }, ENERGY: { Power: 12, Total: 3.5 } } });
    if (req.url.startsWith("/probe.json")) return send(200, { data: { t: 26.5, h: 61 } });
    return send(404, { error: "not found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

test("sensors: readSensors -> Ecowitt / Home Assistant / generic over HTTP, logs readings, history summarizes", async () => {
  const { server, base } = await startMockDevices();
  const dir = mkdtempSync(join(tmpdir(), "farm-sen-"));
  const env = { FARM_SENSORS: join(dir, "sensors.json"), FARM_SENSOR_LOG: join(dir, "sensor-log.jsonl"), FARM_HA_TOKEN: "test-ha-token" };
  try {
    // empty store -> honest hint
    const empty = await readSensors({ all: true, env });
    assert.equal(empty.ok, false);
    assert.match(empty.hint, /farm-harness sensors add/);
    assert.equal(listSensors(env).count, 0);

    addSensor({ name: "Greenhouse", preset: "ecowitt", url: base, kind: "weather" }, env);
    addSensor({ name: "Home", preset: "home-assistant", url: base, entities: ["sensor.gh_temp", "sensor.gh_hum"] }, env);
    addSensor({ name: "Probe", preset: "generic", url: `${base}/probe.json`, fields: { temperatureC: "data.t", humidityPct: "data.h" } }, env);
    addSensor({ name: "Heater", preset: "shelly", url: base }, env);
    addSensor({ name: "Fan", preset: "tasmota", url: base }, env);
    assert.equal(loadSensors(env).sources.length, 5);
    const listing = listSensors(env);
    assert.equal(listing.count, 5);
    assert.equal(listing.sources.find((s) => s.name === "Home").envSatisfied, true);
    assert.ok(!JSON.stringify(listing).includes("test-ha-token"), "list must not leak tokens");

    const gh = await readSensors({ name: "Greenhouse", env });
    assert.equal(gh.ok, true);
    assert.equal(gh.metrics.temperatureC, 22.2);
    assert.equal(gh.metrics.humidityPct, 55);
    assert.equal(gh.metrics.soilMoisturePct, 35);
    assert.equal(gh.metrics.soilTempC, 18.3);
    assert.ok(gh.derived.vpdKpa > 0.8 && gh.derived.vpdKpa < 1.4, `vpd ${gh.derived.vpdKpa}`);
    assert.equal(gh.warnings.length, 0, gh.warnings.join("|"));

    const home = await readSensors({ name: "Home", env });
    assert.equal(home.ok, true);
    assert.equal(home.metrics.temperatureC, 21.1);
    assert.equal(home.metrics.humidityPct, 52);

    const probe = await readSensors({ name: "Probe", env });
    assert.equal(probe.metrics.temperatureC, 26.5);
    assert.equal(probe.metrics.humidityPct, 61);

    const shelf = await readSensors({ name: "Heater", env });
    assert.equal(shelf.ok, true, shelf.error);
    assert.equal(shelf.metrics.powerW, 88.5);
    assert.equal(shelf.metrics.energyKwh, 0.11); // 6600/60000

    const fan = await readSensors({ name: "Fan", env });
    assert.equal(fan.ok, true, fan.error);
    assert.equal(fan.metrics.temperatureC, 17.2);
    assert.equal(fan.metrics.powerW, 12);

    // read all
    const all = await readSensors({ all: true, env });
    assert.equal(all.count, 5);
    assert.equal(all.sources.filter((s) => s.ok).length, 5);

    // log + history
    await readSensors({ name: "Probe", env });
    const hist = sensorHistory({ name: "Probe", hours: 24 }, env);
    assert.equal(hist.readings, 3); // initial read + read-all + explicit read
    assert.equal(hist.metrics.temperatureC.avg, 26.5);
    assert.equal(hist.metrics.temperatureC.min, 26.5);
    assert.ok(existsSync(sensorLogPath(env)));

    // missing token -> honest error
    const noTok = await readSensors({ name: "Home", env: { ...env, FARM_HA_TOKEN: "" } });
    assert.equal(noTok.ok, false);
    assert.match(noTok.error, /FARM_HA_TOKEN/);
    // wrong token -> HTTP 401 surfaced
    const badTok = await readSensors({ name: "Home", env: { ...env, FARM_HA_TOKEN: "wrong" } });
    assert.equal(badTok.ok, false);
    assert.match(badTok.error, /401/);
    // unknown sensor
    const unk = await readSensors({ name: "Nope", env });
    assert.equal(unk.ok, false);
    assert.match(unk.error, /No sensor named "Nope"/);

    // duplicate name rejected, remove works
    assert.throws(() => addSensor({ name: "Greenhouse", preset: "ecowitt", url: base }, env), /already exists/);
    const rm = removeSensor("Fan", env);
    assert.equal(rm.count, 4);

    // CLI: list / read / log / add / remove with FARM_SENSORS env
    const cliEnv = { ...process.env, FARM_SENSORS: env.FARM_SENSORS, FARM_SENSOR_LOG: env.FARM_SENSOR_LOG, FARM_HA_TOKEN: "test-ha-token", NO_COLOR: "1" };
    const listRun = await runCli(["sensors", "list", "--json"], cliEnv);
    assert.equal(listRun.status, 0, listRun.stderr);
    const listed = JSON.parse(listRun.stdout);
    assert.equal(listed.count, 4);

    const readRun = await runCli(["sensors", "read", "Greenhouse", "--json"], cliEnv);
    assert.equal(readRun.status, 0, readRun.stderr);
    const read = JSON.parse(readRun.stdout);
    assert.equal(read.metrics.temperatureC, 22.2);

    const logRun = await runCli(["sensors", "log", "Greenhouse", "--json"], cliEnv);
    assert.equal(logRun.status, 0, logRun.stderr);
    assert.ok(JSON.parse(logRun.stdout).readings >= 1);

    const addRun = await runCli(["sensors", "add", "generic", "--name", "CLI Probe", "--url", `${base}/probe.json`, "--fields", "temperatureC=data.t,humidityPct=data.h"], cliEnv);
    assert.equal(addRun.status, 0, addRun.stderr);
    assert.match(addRun.stdout, /Added sensor "CLI Probe"/);
    const rmRun = await runCli(["sensors", "remove", "CLI Probe"], cliEnv);
    assert.equal(rmRun.status, 0, rmRun.stderr);

    const presetsRun = await runCli(["sensors", "presets", "--json"], cliEnv);
    assert.equal(presetsRun.status, 0, presetsRun.stderr);
    const presets = JSON.parse(presetsRun.stdout);
    for (const id of ["ecowitt", "home-assistant", "ambient-weather", "weather-underground", "shelly", "tasmota", "generic"]) {
      assert.ok(presets.some((p) => p.id === id), id);
    }
  } finally {
    server.close();
  }
});

test("sensors: tool registry exposes sensor_list / sensor_read / sensor_history in the sensors category", async () => {
  const { buildToolRegistry } = await import("../src/tools.js");
  const dir = mkdtempSync(join(tmpdir(), "farm-reg-"));
  const env = { FARM_SENSORS: join(dir, "sensors.json"), FARM_SENSOR_LOG: join(dir, "sensor-log.jsonl"), FARM_CONFIG: join(dir, "config.json") };
  const reg = buildToolRegistry({ env });
  for (const name of ["sensor_list", "sensor_read", "sensor_history"]) {
    const t = reg.get(name);
    assert.ok(t, name + " registered");
    assert.equal(t.category, "sensors");
  }
  const r = await reg.call("sensor_list", {});
  assert.equal(r.ok, true);
  assert.equal(r.count, 0);
});

test("soil: ring nudge picks the closest cell with data and labels the distance honestly", async () => {
  const empty = { properties: { layers: SOILGRIDS_FIXTURE.properties.layers.map((l) => ({ name: l.name, depths: [{ label: "0-5cm", values: { mean: null } }] })) } };
  let n = 0;
  const r = await withFetch(async () => {
    n++;
    return jsonResp(n === 1 ? empty : SOILGRIDS_FIXTURE); // exact point empty, first ring hits
  }, () => soilGridsProfile(51.5, -0.12));
  assert.equal(r.ok, true);
  assert.equal(r.coordinates.nudged, true);
  // All ring candidates have data in this mock: the pick is the closest in km, and at 51.5°N
  // a degree of longitude is shorter (cos 51.5° ≈ 0.62), so west (~1.4 km) beats north (~2.2 km).
  assert.equal(r.coordinates.direction, "W");
  assert.ok(r.coordinates.offsetKm > 0 && r.coordinates.offsetKm < 2, `offset ${r.coordinates.offsetKm} km`);
  assert.match(r.note, /grid gap at your exact coordinate; this is the nearest cell with data/);
  assert.match(r.note, /regional value, not your plot/);
  assert.ok(n >= 2 && n <= 9, `exact call + one ring burst (saw ${n} calls)`);

  // everything empty -> honest error mentioning the search radius, no fabricated soil
  const fail = await withFetch(async () => jsonResp(empty), () => soilGridsProfile(39.9075, 116.39723));
  assert.equal(fail.ok, false);
  assert.match(fail.error, /no data at 39\.9075,116\.39723 \(or within ~22 km\)/);
  assert.match(fail.error, /source gap, not a statement about your soil/);
});
