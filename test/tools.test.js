import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bedPlanner, fertilizerBlend, convertValue, accumulateGdd } from "../src/tools/calc.js";
import { diagnosePlant } from "../src/tools/diagnose.js";
import { henFeed, animalRedFlags } from "../src/tools/homestead.js";
import { stripHtml } from "../src/tools/web.js";
import { windowsFromLastFrost, findBundled } from "../src/tools/crops.js";
import { addEntry, listEntries, journalSummary } from "../src/journal-store.js";
import { parseFlags } from "../src/cli-flags.js";
import { moonPhase } from "../src/tools/almanac.js";
import { compostRatio, limeCalc, mulchCalc } from "../src/tools/amendments.js";
import { accumulateGddDaily } from "../src/tools/archive.js";

test("bedPlanner: crop spacing lookup", () => {
  const r = bedPlanner({ lengthFt: 4, widthFt: 2, crop: "tomato" });
  assert.equal(r.plantsPerRow, 2); // 48in / 24in
  assert.equal(r.rows, 1); // 24in / 36in row spacing -> one row fits
  assert.equal(r.plants, 2);
});

test("bedPlanner: explicit spacing", () => {
  const r = bedPlanner({ lengthFt: 4, widthFt: 4, spacingIn: 12, rowSpacingIn: 12, germinationPct: 80 });
  assert.equal(r.plants, 16);
  assert.equal(r.seedsNeeded, 20);
});

test("fertilizerBlend: single product, limiting nutrient", () => {
  const r = fertilizerBlend({ n: 10, p: 10, k: 10 }, [{ name: "10-10-10", n: 10, p: 10, k: 10 }]);
  assert.equal(r.achievedNPK.n, 10);
  assert.equal(r.fractionOfProduct, 1);
});

test("convert: F->C, lb->kg, acre->sqft", () => {
  assert.equal(convertValue(32, "F", "C").value, 0);
  assert.equal(convertValue(212, "F", "C").value, 100);
  assert.equal(convertValue(1, "acre", "sqft").value, 43560);
  assert.throws(() => convertValue(1, "ft", "kg"), /Cannot convert/);
});

test("accumulateGdd: only above-base hours count", () => {
  // 2 days, mean temps 20C and 10C, base 50F (10C)
  const { totalGdd, daily } = accumulateGdd(
    ["2026-06-01T00:00", "2026-06-01T12:00", "2026-06-02T00:00", "2026-06-02T12:00"],
    [20, 20, 10, 10],
    50,
  );
  assert.equal(daily[0].gdd, 10); // 20C - 10C
  assert.equal(daily[1].gdd, 0);
  assert.equal(totalGdd, 10);
});

test("diagnosePlant: old-leaf uniform yellowing -> nitrogen first", () => {
  const r = diagnosePlant({ crop: "tomato", symptoms: ["yellow leaves", "pale", "old leaves"], leafAge: "old" });
  assert.ok(r.matches.length >= 1);
  assert.equal(r.matches[0].title, "Nitrogen deficiency");
});

test("moonPhase: reference new moon is New Moon, ~15 days later is Full Moon", () => {
  assert.equal(moonPhase("2000-01-06").phase, "New Moon");
  const full = moonPhase("2000-01-21"); // ~15 days after the reference new moon
  assert.equal(full.phase, "Full Moon");
  assert.ok(full.illuminationPct > 90);
  assert.match(full.note, /tradition/i);
  assert.throws(() => moonPhase("not-a-date"), /YYYY-MM-DD/);
});

test("compostRatio: greens need browns, browns exceed greens for higher target", () => {
  const low = compostRatio({ greenMaterial: "fresh grass clippings", brownMaterial: "dry leaves", targetCN: 25 });
  const high = compostRatio({ greenMaterial: "fresh grass clippings", brownMaterial: "dry leaves", targetCN: 35 });
  assert.ok(low.brownVolumeCuFt > 0);
  assert.ok(high.brownVolumeCuFt > low.brownVolumeCuFt);
  assert.throws(() => compostRatio({ greenMaterial: "nope", brownMaterial: "dry leaves" }), /Unknown material/);
});

test("limeCalc: clay needs more lime per pH unit than sand", () => {
  const sand = limeCalc({ currentPh: 5.5, targetPh: 6.5, soil: "sand", areaSqFt: 1000 });
  const clay = limeCalc({ currentPh: 5.5, targetPh: 6.5, soil: "clay", areaSqFt: 1000 });
  assert.equal(sand.lbPer1000SqFt, 100);
  assert.equal(clay.lbPer1000SqFt, 200);
  assert.equal(limeCalc({ currentPh: 6.5, targetPh: 6.0 }).note.match(/no lime needed/i)?.[0], "no lime needed");
});

test("mulchCalc: 108 sq ft at 3 inches is one cubic yard", () => {
  const r = mulchCalc({ areaSqFt: 108, depthIn: 3 });
  assert.equal(r.cubicYards, 1);
  assert.ok(r.bags2CuFt >= 14);
});

test("accumulateGddDaily: mean temp above base accumulates", () => {
  const { totalGdd, daily } = accumulateGddDaily(
    [{ date: "2026-06-01", maxTempF: 77, minTempF: 68 }, { date: "2026-06-02", maxTempF: 59, minTempF: 41 }],
    50,
  );
  // day1 mean 72.5F -> 12.5C... in C: mean (25+20)/2=22.5C, base 10C -> 12.5
  assert.equal(daily[0].gdd, 12.5);
  assert.equal(daily[1].gdd, 0);
  assert.equal(totalGdd, 12.5);
});

test("diagnosePlant: requires symptoms", () => {
  assert.throws(() => diagnosePlant({ symptoms: [] }), /at least one symptom/);
});

test("henFeed: lay rate rises with age", () => {
  const young = henFeed({ hens: 10, ageWeeks: 20 });
  const peak = henFeed({ hens: 10, ageWeeks: 30 });
  assert.ok(peak.layRatePct > young.layRatePct);
  assert.ok(Math.abs(peak.expectedEggsPerDay - 9.2) < 0.1);
});

test("animalRedFlags: breathing trouble is a red flag", () => {
  const r = animalRedFlags({ species: "chicken", symptoms: ["gasping", "lethargic"] });
  assert.ok(r.redFlags.length >= 1);
  assert.match(r.verdict, /vet promptly/);
});

test("stripHtml removes scripts and tags", () => {
  assert.equal(stripHtml("<p>Hello <b>world</b></p><script>evil()</script>"), "Hello world");
});

test("windowsFromLastFrost: tomato indoor start 6-8 weeks before Apr 15", () => {
  const tomato = findBundled("tomato");
  const w = windowsFromLastFrost(tomato, "04-15", 2026);
  assert.equal(w.startIndoors.from, "2026-02-18"); // Apr 15 minus 8 weeks
  assert.equal(w.startIndoors.to, "2026-03-04"); // Apr 15 minus 6 weeks
  assert.equal(w.lastSpringFrost, "2026-04-15");
});

test("parseFlags: --json must not swallow the prompt", () => {
  const { flags, positional } = parseFlags(["--json", "How many kale plants fit?"]);
  assert.equal(flags.json, true);
  assert.deepEqual(positional, ["How many kale plants fit?"]);
  const j = parseFlags(["--title", "Sowed carrots", "--type", "planting"]);
  assert.equal(j.flags.title, "Sowed carrots");
  assert.equal(j.flags.type, "planting");
});

test("journal: add, list, summary round-trip on a temp file", () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-journal-"));
  const path = join(dir, "journal.json");
  const rec = addEntry(path, { title: "Sowed carrots", type: "planting", plot: "Bed 3", crop: "carrot" });
  assert.equal(rec.title, "Sowed carrots");
  addEntry(path, { title: "Watered", type: "observation", plot: "Bed 1" });
  const listed = listEntries(path, { plot: "Bed 3" });
  assert.equal(listed.count, 1);
  const summary = journalSummary(path);
  assert.equal(summary.totalEntries, 2);
  assert.equal(summary.byType.planting, 1);
});
