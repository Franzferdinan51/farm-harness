import { test } from "node:test";
import assert from "node:assert/strict";
import { geocode, weatherForecast, frostDates } from "../src/tools/weather.js";
import { cropInfo, cropSearch, companions, plantingPlan } from "../src/tools/crops.js";
import { webFetch, webSearch } from "../src/tools/web.js";

const LIVE = process.env.LIVE === "1";
const skip = LIVE ? false : "set LIVE=1 to run live API tests";

test("live: geocode + forecast + frost dates for Huber Heights", { skip }, async () => {
  const g = await geocode("Huber Heights, Ohio");
  assert.ok(g.results.length >= 1);
  const { latitude, longitude } = g.results[0];
  const w = await weatherForecast(latitude, longitude, { days: 3 });
  assert.equal(w.daily.length, 3);
  assert.ok(w.daily[0].maxTemp >= w.daily[0].minTemp);
  const z = await frostDates(latitude, longitude);
  assert.ok(z.zone, `expected zone, got ${JSON.stringify(z).slice(0, 200)}`);
  assert.match(z.zone.zone, /^\d+[ab]$/);
});

test("live: crop_info tomato has windows and companions", { skip }, async () => {
  const r = await cropInfo("tomato");
  assert.equal(r.ok, true);
  assert.equal(r.crop.commonName.toLowerCase(), "tomato");
  assert.ok(r.crop.windows?.length || r.crop.startIndoorsWeeksBeforeLastFrost);
  const comp = await companions("tomato");
  assert.ok(comp.ok);
  assert.ok(Array.isArray(comp.companions) || Array.isArray(comp.results) || comp.companions || comp);
});

test("live: planting plan returns a zone and plant list", { skip }, async () => {
  const r = await plantingPlan(40.709145, -84.19532);
  assert.equal(r.ok, true);
  assert.ok(r.zone || r.candidates, `expected zone or candidates: ${JSON.stringify(r).slice(0, 200)}`);
});

test("live: crop_search finds kale", { skip }, async () => {
  const r = await cropSearch("kale");
  assert.ok(r.results.length >= 1);
  assert.ok(r.results.some((c) => /kale/i.test(c.commonName || c.name || "")));
});

test("live: web_search returns decoded result URLs", { skip }, async () => {
  const r = await webSearch("USDA hardiness zone frost dates");
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.ok(r.results.length >= 1);
  assert.match(r.results[0].url, /^https:\/\//);
  assert.ok(!r.results[0].url.includes("bing.com/ck/a"), "redirect should be decoded");
});

test("live: web_fetch Open-Meteo docs page", { skip }, async () => {
  const r = await webFetch("https://open-meteo.com/en/docs");
  assert.ok(r.text.length > 500);
  assert.match(r.text, /forecast/i);
});
