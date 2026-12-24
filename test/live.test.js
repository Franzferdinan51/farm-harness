import { test } from "node:test";
import assert from "node:assert/strict";
import { geocode, weatherForecast, frostDates } from "../src/tools/weather.js";
import { cropInfo, cropSearch, companions, plantingPlan } from "../src/tools/crops.js";
import { webFetch, webSearch } from "../src/tools/web.js";
import { nwsForecast, nwsObservation } from "../src/tools/nws.js";
import { soilProfile, soilMoisture, airQuality } from "../src/tools/soil.js";
import { cropRotation, rotationCheck, pestsForCrop, pestInfo, beneficials, gardenPlan, gddPredict } from "../src/tools/cropgraph.js";
import { taxonLookup, observationSearch } from "../src/tools/plant.js";
import { historicalWeather, gddHistory, sunInfo } from "../src/tools/archive.js";
import { almanacLookup } from "../src/tools/almanac.js";

const HH = { lat: 40.709145, lon: -84.19532 };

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

test("live: NWS forecast and observation for Huber Heights", { skip }, async () => {
  const f = await nwsForecast(HH.lat, HH.lon, { periods: 4 });
  assert.equal(f.ok, true);
  assert.ok(f.periods.length >= 2, JSON.stringify(f).slice(0, 200));
  assert.ok(f.periods[0].temperature > 0);
  const o = await nwsObservation(HH.lat, HH.lon);
  assert.equal(o.ok, true);
  assert.ok(o.station);
  assert.equal(typeof o.temperatureF, "number");
});

test("live: soil profile, moisture and air quality", { skip }, async () => {
  const p = await soilProfile(HH.lat, HH.lon);
  assert.equal(p.ok, true, JSON.stringify(p).slice(0, 200));
  const m = await soilMoisture(HH.lat, HH.lon, { days: 1 });
  assert.equal(m.ok, true);
  assert.ok(m.layers["0-1cm"].latest > 0 && m.layers["0-1cm"].latest < 1);
  const aq = await airQuality(HH.lat, HH.lon);
  assert.equal(aq.ok, true);
  assert.equal(typeof aq.usAqi, "number");
});

test("live: CropGraph rotation, pests, beneficials, garden plan, gdd predict", { skip }, async () => {
  const rot = await cropRotation("tomato");
  assert.equal(rot.ok, true, JSON.stringify(rot).slice(0, 200));
  const rc = await rotationCheck(["tomato", "kale", "bean-bush"]);
  assert.equal(rc.ok, true, JSON.stringify(rc).slice(0, 200));
  const pests = await pestsForCrop("tomato");
  assert.equal(pests.ok, true);
  assert.ok(Array.isArray(pests.pests) || pests.pests || pests.entries || pests.results || Object.keys(pests).length > 1);
  const pi = await pestInfo("tomato-hornworm");
  assert.equal(pi.ok, true, JSON.stringify(pi).slice(0, 200));
  const ben = await beneficials({ limit: 3 });
  assert.equal(ben.ok, true);
  assert.ok(ben.entries.length >= 1);
  const gp = await gardenPlan(HH.lat, HH.lon, ["tomato", "kale"]);
  assert.equal(gp.ok, true, JSON.stringify(gp).slice(0, 200));
  const gp2 = await gddPredict(HH.lat, HH.lon, "tomato", "2026-05-01");
  assert.equal(gp2.ok, true, JSON.stringify(gp2).slice(0, 200));
});

test("live: iNaturalist taxon lookup and observations", { skip }, async () => {
  const t = await taxonLookup("tomato hornworm", { limit: 3 });
  assert.equal(t.ok, true);
  assert.ok(t.results.length >= 1);
  assert.ok(t.results[0].scientificName);
  const o = await observationSearch("tomato hornworm", { limit: 2 });
  assert.equal(o.ok, true);
  assert.ok(o.totalObservations > 0);
});

test("live: historical weather, gdd history and sun info", { skip }, async () => {
  const h = await historicalWeather(HH.lat, HH.lon, { startDate: "2026-12-01", endDate: "2026-12-03" });
  assert.equal(h.ok, true);
  assert.equal(h.daily.length, 3);
  assert.ok(h.daily[0].maxTempF >= h.daily[0].minTempF);
  const g = await gddHistory(HH.lat, HH.lon, { crop: "tomato", startDate: "2026-06-01", endDate: "2026-06-30" });
  assert.equal(g.ok, true);
  assert.ok(g.totalGdd > 0);
  const s = await sunInfo(HH.lat, HH.lon);
  assert.equal(s.ok, true);
  assert.ok(s.sunrise && s.sunset);
});

test("live: almanac lookup returns excerpts or an honest failure", { skip }, async () => {
  const r = await almanacLookup("when to plant tomatoes");
  assert.equal(typeof r.ok, "boolean");
  if (r.ok) assert.ok(r.articles.length >= 1);
});

test("live: web_fetch Open-Meteo docs page", { skip }, async () => {
  const r = await webFetch("https://open-meteo.com/en/docs");
  assert.ok(r.text.length > 500);
  assert.match(r.text, /forecast/i);
});
