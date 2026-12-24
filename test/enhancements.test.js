import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { vpdCalc, dliCalc, ventilationCalc, growCostCalc, harvestCalc } from "../src/tools/growroom.js";
import { resolveImage, parseVisionJson, normalizeVisionResult, diagnosePhoto, buildVisionPrompt } from "../src/tools/vision.js";
import { cannaaiStatus, cannaaiPlants, cannaaiAlerts, cannaaiAnalyze } from "../src/tools/cannaai.js";
import { buildToolRegistry, TOOL_CATEGORY_MAP, TOOL_CATEGORIES } from "../src/tools.js";
import { addEntry, listEntries, getEntry, searchEntries, journalSummary } from "../src/journal-store.js";
import { formatTools, formatFrost, formatDoctor, formatJournalSummary } from "../src/format.js";
import { parseKeys, editLine, layoutInput, renderAssistant } from "../src/tui.js";
import { parseSlashCommand, runSlashCommand, commandCompletions } from "../src/commands.js";
import { createTheme } from "../src/theme.js";
import { runTui } from "../src/tui.js";
import { runDoctor } from "../src/doctor.js";
import { normalizeUsage, createUsage, mergeUsage, formatUsage } from "../src/usage.js";
import { formatSessionUsage } from "../src/usage.js";

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function tempPng() {
  const dir = mkdtempSync(join(tmpdir(), "farm-t-"));
  const p = join(dir, "leaf.png");
  writeFileSync(p, PNG_1x1);
  return p;
}

/** One mock server for both an OpenAI-compatible endpoint and a CannaAI instance. */
async function mockServer() {
  const calls = { chat: 0, analyze: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/v1/chat/completions") {
        calls.chat++;
        const parsed = JSON.parse(body || "{}");
        if (parsed.model === "vlm-test") {
          json(200, {
            model: "vlm-test",
            choices: [
              {
                message: {
                  role: "assistant",
                  content:
                    "```json\n" +
                    JSON.stringify({
                      diagnosis: "Likely magnesium deficiency",
                      severity: "mild",
                      confidence: 72,
                      healthScore: 68,
                      observations: ["interveinal yellowing on older leaves"],
                      possibleCauses: [{ cause: "magnesium deficiency", likelihood: "medium", evidence: "yellow between veins" }],
                      firstAid: ["Epsom salt foliar at label rate", "check soil pH"],
                      askUser: ["photo of the whole plant"],
                    }) +
                    "\n```",
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 },
          });
        } else {
          json(400, { error: "this model does not support images" });
        }
        return;
      }
      if (req.url === "/api/v0/models") {
        return json(200, {
          data: [
            { id: "text-test", state: "loaded", type: "llm" },
            { id: "vlm-test", state: "loaded", type: "vlm" },
          ],
        });
      }
      if (req.url === "/v1/models") return json(200, { data: [{ id: "text-test" }, { id: "vlm-test" }] });
      if (req.url === "/api/health-check") return json(200, { ok: true, status: "healthy" });
      if (req.url === "/api/ai/providers") return json(200, { providers: [{ name: "lmstudio", available: true }] });
      if (req.url === "/api/plants")
        return json(200, { plants: [{ id: 1, name: "Basil", stage: "vegetative", health: 90 }] });
      if (req.url === "/api/alerts") return json(200, { alerts: [{ id: "a1", severity: "high", title: "Humidity spike" }] });
      if (req.url === "/api/analyze" && req.method === "POST") {
        calls.analyze++;
        return json(200, {
          success: true,
          provider: "lmstudio",
          model: "vlm-test",
          analysis: {
            diagnosis: "Possible thrips damage",
            severity: "moderate",
            confidence: 0.8,
            healthScore: 74,
            priorityActions: ["sticky traps", "inspect flowers"],
          },
        });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, calls };
}

// ── calculators ──

test("growroom: VPD at 75F/60%RH is ~1.19 kPa air, leaf offset lowers it, dew point sane", () => {
  const air = vpdCalc({ tempF: 75, humidityPct: 60, leafTempOffsetF: 0 });
  assert.ok(Math.abs(air.vpdKpa - 1.19) < 0.02, `air vpd ${air.vpdKpa}`);
  const leaf = vpdCalc({ tempF: 75, humidityPct: 60, leafTempOffsetF: 4, stage: "flowering" });
  assert.ok(leaf.vpdKpa < air.vpdKpa);
  assert.ok(Math.abs(leaf.dewPointF - 60.2) < 0.5, `dp ${leaf.dewPointF}`);
  assert.ok(leaf.bandKpa.low === 1.0 && leaf.bandKpa.high === 1.5);
  assert.throws(() => vpdCalc({ humidityPct: 60 }), /tempF or tempC/);
  assert.throws(() => vpdCalc({ tempF: 75, humidityPct: 120 }), /humidityPct/);
});

test("growroom: DLI = PPFD x hours x 0.0036 and target math", () => {
  const r = dliCalc({ ppfd: 500, hoursPerDay: 16, targetDli: 28.8 });
  assert.equal(r.dliMolM2Day, 28.8);
  assert.equal(r.status, "on target");
  assert.equal(dliCalc({ ppfd: 200, hoursPerDay: 12 }).dliMolM2Day, 8.64);
  assert.throws(() => dliCalc({ ppfd: 0, hoursPerDay: 12 }), /ppfd/);
  assert.throws(() => dliCalc({ ppfd: 400, hoursPerDay: 25 }), /hoursPerDay/);
});

test("growroom: ventilation preset and fan adequacy", () => {
  const r = ventilationCalc({ lengthFt: 4, widthFt: 4, heightFt: 8, spaceType: "grow_tent", fanCfm: 200 });
  assert.equal(r.volumeCuFt, 128);
  assert.equal(r.cfmNeeded, 128);
  assert.equal(r.recommendedFanCfm, 160);
  assert.equal(r.withFan.verdict, "sufficient");
  const coop = ventilationCalc({ lengthFt: 8, widthFt: 4, heightFt: 6, spaceType: "coop_winter" });
  assert.equal(coop.airChangesPerHour, 4);
  assert.throws(() => ventilationCalc({ lengthFt: 0, widthFt: 4, heightFt: 4 }), /lengthFt/);
});

test("growroom: cost cycle and per-yield maths", () => {
  const r = growCostCalc({ watts: 200, hoursPerDay: 12, days: 30, ratePerKwh: 0.2, suppliesCost: 24, yieldAmount: 2, yieldUnit: "lb" });
  // 0.2 kW * 12 h * 30 d = 72 kWh -> $14.40 + $24 = $38.40
  assert.equal(r.kWh, 72);
  assert.equal(r.energyCost, 14.4);
  assert.equal(r.totalCost, 38.4);
  assert.ok(Math.abs(r.costPerLb - 19.2) < 0.01);
  assert.throws(() => growCostCalc({ watts: 0 }), /watts/);
});

test("growroom: harvest dry estimate, per-plant and timeline", () => {
  const r = harvestCalc({ wetWeight: 2, wetUnit: "lb", dryRatioPct: 25, plants: 4, harvestDate: "2026-10-01", dryDays: 10, cureWeeks: 2 });
  const wetG = 2 * 453.592;
  assert.ok(Math.abs(r.estimatedDryWeightG - wetG * 0.25) < 0.5);
  assert.ok(Math.abs(r.dryPerPlantG - (wetG * 0.25) / 4) < 0.5);
  assert.equal(r.timeline.drying, "2026-10-01 → 2026-10-11 (10 days)");
  assert.equal(r.timeline.readyDate, "2026-10-25");
  assert.throws(() => harvestCalc({ wetWeight: 100, dryRatioPct: 90 }), /dryRatioPct/);
});

// ── vision ──

test("vision: resolveImage validates paths, types and data URLs", () => {
  const p = tempPng();
  const r = resolveImage(p);
  assert.equal(r.kind, "dataUrl");
  assert.ok(r.value.startsWith("data:image/png;base64,"));
  assert.match(resolveImage("https://example.com/a.jpg").kind, /url/);
  assert.match(resolveImage("data:image/jpeg;base64,AAAA").mime, /jpeg/);
  assert.throws(() => resolveImage(""), /needs an image/);
  assert.throws(() => resolveImage("/definitely/not/here.png"), /not found/);
  const dir = mkdtempSync(join(tmpdir(), "farm-t-"));
  const txt = join(dir, "notes.txt");
  writeFileSync(txt, "hi");
  assert.throws(() => resolveImage(txt), /Unsupported image type/);
});

test("vision: parseVisionJson handles fences, prose and junk", () => {
  assert.deepEqual(parseVisionJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseVisionJson('Here you go: {"diagnosis":"x"} thanks'), { diagnosis: "x" });
  assert.equal(parseVisionJson("no json here"), null);
  assert.equal(parseVisionJson('{"broken":'), null);
});

test("vision: normalizeVisionResult clamps and names fields", () => {
  const r = normalizeVisionResult({ diagnosis: "X", severity: "Severe", confidence: 150, healthScore: -5, firstAid: ["a", { b: 1 }] }, "", "m");
  assert.equal(r.severity, "severe");
  assert.equal(r.confidencePct, 100);
  assert.equal(r.healthScore, 0);
  assert.equal(r.structured, true);
  assert.ok(buildVisionPrompt({ crop: "tomato", symptoms: ["yellow leaves"] }).includes("tomato"));
});

test("vision: diagnosePhoto skips a text-only model and uses the loaded VLM", async () => {
  const { server, base, calls } = await mockServer();
  try {
    const p = tempPng();
    const cfg = { baseUrl: `${base}/v1`, model: "text-test", visionModel: "", timeoutMs: 5000, cannaaiUrl: "" };
    const out = await diagnosePhoto({ image: p, crop: "pepper", symptoms: ["yellow leaves"] }, cfg);
    assert.equal(out.ok, true);
    assert.match(out.source, /vlm-test/);
    assert.equal(out.diagnosis, "Likely magnesium deficiency");
    assert.equal(out.severity, "mild");
    assert.equal(out.confidencePct, 72);
    assert.equal(out.healthScore, 68);
    assert.ok(out.firstAid.length >= 1);
    assert.equal(out.structured, true);
    assert.ok(calls.chat >= 2, "text model tried first, then vlm");
  } finally {
    server.close();
  }
});

test("vision: diagnosePhoto with provider auto + CannaAI configured uses CannaAI", async () => {
  const { server, base, calls } = await mockServer();
  try {
    const p = tempPng();
    const cfg = { baseUrl: `${base}/v1`, model: "vlm-test", timeoutMs: 5000, cannaaiUrl: base };
    const out = await diagnosePhoto({ image: p, crop: "tomato" }, cfg);
    assert.match(out.source, /CannaAI/);
    assert.equal(out.diagnosis, "Possible thrips damage");
    assert.equal(out.severity, "moderate");
    assert.ok(out.priorityActions.includes("sticky traps"));
    assert.equal(calls.analyze, 1);
  } finally {
    server.close();
  }
});

test("vision: auto falls back to the local VLM when CannaAI is unreachable", async () => {
  const { server, base } = await mockServer();
  try {
    const p = tempPng();
    // CannaAI URL points at the mock (no /api/analyze? it has one) — use a dead port instead.
    const cfg = { baseUrl: `${base}/v1`, model: "vlm-test", timeoutMs: 5000, cannaaiUrl: "http://127.0.0.1:9" };
    const out = await diagnosePhoto({ image: p }, cfg);
    assert.match(out.source, /vlm-test/);
    assert.match(out.note, /CannaAI was configured but failed/);
  } finally {
    server.close();
  }
});

// ── CannaAI connector ──

test("cannaai: status, plants, alerts, analyze against a mock instance", async () => {
  const { server, base } = await mockServer();
  try {
    const cfg = { cannaaiUrl: base };
    const st = await cannaaiStatus(cfg);
    assert.equal(st.ok, true);
    assert.equal(st.url, base);
    const pl = await cannaaiPlants(cfg);
    assert.equal(pl.count, 1);
    assert.equal(pl.plants[0].name, "Basil");
    const al = await cannaaiAlerts(cfg);
    assert.equal(al.count, 1);
    assert.equal(al.alerts[0].severity, "high");
    const an = await cannaaiAnalyze({ image: "data:image/png;base64," + PNG_1x1.toString("base64"), symptoms: ["spots"], crop: "tomato" }, cfg);
    assert.equal(an.diagnosis, "Possible thrips damage");
    assert.equal(an.confidencePct, 0.8);
  } finally {
    server.close();
  }
});

test("cannaai: unreachable instance reports honestly instead of throwing on status", async () => {
  const st = await cannaaiStatus({ cannaaiUrl: "http://127.0.0.1:9" });
  assert.equal(st.ok, false);
  assert.match(st.error, /not reachable/);
  assert.match(st.hint, /FARM_CANNAAI_URL/);
  await assert.rejects(() => cannaaiPlants({ cannaaiUrl: "http://127.0.0.1:9" }), /not reachable/);
});

// ── tool registry ──

test("tools: 61 tools, every tool categorised, new groups present", () => {
  const reg = buildToolRegistry();
  assert.equal(reg.list.length, 61);
  const uncategorised = reg.list.filter((t) => !t.category || t.category === "other");
  assert.deepEqual(uncategorised.map((t) => t.name), []);
  for (const name of ["vpd", "dli", "ventilation", "grow_cost", "harvest_calc", "diagnose_photo", "cannaai_status", "cannaai_plants", "cannaai_alerts"]) {
    assert.ok(reg.get(name), `missing tool ${name}`);
    assert.ok(TOOL_CATEGORIES[reg.get(name).category]);
  }
  for (const [name, cat] of Object.entries(TOOL_CATEGORY_MAP)) {
    assert.ok(reg.get(name), `map references unknown tool ${name}`);
    assert.equal(reg.get(name).category, cat);
  }
});

test("tools: growroom tools callable through the registry", async () => {
  const reg = buildToolRegistry();
  const r = await reg.call("vpd", { tempF: 75, humidityPct: 60 });
  assert.equal(r.ok, true);
  assert.ok(r.vpdKpa > 0.5);
  const j = await reg.call("diagnose_plant", { symptoms: ["silver streaks", "black dots"] });
  const titles = JSON.stringify(j);
  assert.match(titles, /Thrips/i);
  const g = await reg.call("diagnose_plant", { symptoms: ["tiny black flies near soil"] });
  assert.match(JSON.stringify(g), /fungus gnats/i);
});

// ── journal ──

test("journal: filters, get, search and summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-j-"));
  const p = join(dir, "journal.json");
  const a = addEntry(p, { title: "Planted garlic", type: "planting", plot: "bed-1", crop: "garlic", date: "2026-10-01" });
  addEntry(p, { title: "Aphids on kale", type: "pest", plot: "bed-2", crop: "kale", date: "2026-10-05", details: "soap spray" });
  addEntry(p, { title: "Watered beds", type: "water", plot: "bed-1", date: "2026-10-06" });
  assert.equal(listEntries(p, {}).count, 3);
  assert.equal(listEntries(p, { crop: "garlic" }).count, 1);
  assert.equal(listEntries(p, { plot: "bed-1" }).count, 2);
  assert.equal(listEntries(p, { since: "2026-10-05" }).count, 2);
  assert.equal(searchEntries(p, "soap").count, 1);
  assert.equal(getEntry(p, a.id).entry.title, "Planted garlic");
  assert.throws(() => getEntry(p, "nope"), /No journal entry/);
  const s = journalSummary(p);
  assert.equal(s.totalEntries, 3);
  assert.equal(s.byType.planting, 1);
  assert.equal(s.byPlot["bed-1"], 2);
});

// ── format / doctor ──

test("format: tools grouped, frost and doctor readable", () => {
  const reg = buildToolRegistry();
  const text = formatTools(reg.list, {});
  assert.match(text, /Grow room & harvest \(5\)/);
  assert.match(text, /Connectors/);
  assert.match(text, /61 tools in 13 groups/);
  const filtered = formatTools(reg.list, { search: "cannaai" });
  assert.match(filtered, /cannaai_status/);
  const frost = formatFrost({ zone: { zone: "6b", minTempF: -5, maxTempF: 0 }, frostDates: { lastSpring: "04-10", firstFall: "10-25" }, seasonDays: 198, climateType: "continental" }, "Dayton");
  assert.match(frost, /zone 6b/);
  assert.match(frost, /198 days/);
  const doc = formatDoctor({
    ok: true,
    version: "0.3.0",
    node: "v22.0.0",
    checks: [
      { name: "Node version", ok: true, detail: "v22.0.0" },
      { name: "CannaAI connector (optional)", ok: true, detail: "not configured", skipped: true },
    ],
  });
  assert.match(doc, /All core checks passed/);
  assert.match(doc, /– CannaAI/);
});

test("doctor: reports checks and optional sections against the mock endpoint", async () => {
  const { server, base } = await mockServer();
  globalThis.fetch = ((orig) => {
    return (url, init) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/") && u.includes("geocoding")) {
        return Promise.resolve(new Response(JSON.stringify({ results: [{ name: "Huber Heights", latitude: 39.84, longitude: -84.12, admin1: "Ohio" }] })));
      }
      if (u.startsWith("https://api.open-meteo.com/")) {
        return Promise.resolve(
          new Response(JSON.stringify({ current: { temperature_2m: 55, time: "now" }, daily: { time: ["2026-12-24", "2026-12-25"] } })),
        );
      }
      if (u.includes("cropgraph")) {
        return Promise.resolve(new Response(JSON.stringify({ zone: "6b", seasonDays: 198 })));
      }
      return orig(url, init);
    };
  })(globalThis.fetch);
  try {
    const cfg = {
      baseUrl: `${base}/v1`,
      model: "vlm-test",
      apiKey: "",
      timeoutMs: 5000,
      maxSteps: 8,
      temperature: 0.2,
      units: "fahrenheit",
      place: "",
      visionModel: "",
      cannaaiUrl: base,
      configPath: "/tmp/nonexistent-config.json",
      configWarning: null,
    };
    const client = {
      model: "",
      async ping() {
        const r = await fetch(`${base}/v1/models`);
        return r.json();
      },
      async discoverModel() {
        return "vlm-test";
      },
      async listModels() {
        const r = await fetch(`${base}/api/v0/models`);
        const d = await r.json();
        return d.data.map((m) => ({ id: m.id, state: m.state, type: m.type, vision: m.type === "vlm" }));
      },
    };
    const res = await runDoctor(cfg, client, { place: "Huber Heights, OH" });
    const names = res.checks.map((c) => c.name);
    assert.ok(names.includes("LLM endpoint reachable"));
    assert.ok(names.includes("Model discovered"));
    const visionCheck = res.checks.find((c) => c.name.includes("Vision model"));
    assert.equal(visionCheck.ok, true);
    assert.match(visionCheck.detail, /vlm-test/);
    const cannaaiCheck = res.checks.find((c) => c.name.includes("CannaAI"));
    assert.equal(cannaaiCheck.ok, true);
  } finally {
    server.close();
  }
});

test("format: journal summary prints counts and recent", () => {
  const s = { totalEntries: 2, path: "/x/j.json", byType: { planting: 2 }, byPlot: { "bed-1": 2 }, recent: [{ date: "2026-10-01", type: "planting", title: "Garlic", plot: "bed-1" }] };
  const text = formatJournalSummary(s);
  assert.match(text, /2 entries/);
  assert.match(text, /Planting|planting/);
  assert.match(text, /Garlic/);
});

// ── usage ──

test("usage: normalize, merge and format", () => {
  const u = normalizeUsage({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });
  assert.equal(u.totalTokens, 150);
  assert.equal(normalizeUsage({}), null);
  const s = createUsage();
  mergeUsage(s, u);
  mergeUsage(s, createUsage());
  assert.equal(s.totalTokens, 150);
  assert.match(formatUsage(s), /150 tok \(in 120 · out 30\)/);
  const sess = formatSessionUsage({ ...createUsage(), turns: 1, calls: 2, startedAt: Date.now() });
  assert.match(sess, /turns: 1/);
});

// ── TUI pure helpers ──

test("tui: parseKeys handles arrows, ctrl keys, paste, mouse wheel", () => {
  const keys = parseKeys("\x1b[A\x1b[B\x1b[C\x1b[D\x1b[5~\x1b[6~\x03\x04\x0c\x1b[3~hi");
  assert.deepEqual(
    keys.map((k) => k.name),
    ["up", "down", "right", "left", "pageup", "pagedown", "ctrl-c", "ctrl-d", "ctrl-l", "delete", "char", "char"],
  );
  const paste = parseKeys("\x1b[200~line1\nline2\x1b[201~");
  assert.equal(paste[0].name, "paste");
  assert.equal(paste[0].text, "line1\nline2");
  const wheel = parseKeys("\x1b[<64;10;5M\x1b[<65;10;5M");
  assert.equal(wheel[0].name, "mouse");
  assert.equal(wheel[0].button, 64);
  assert.equal(wheel[1].button, 65);
  assert.equal(parseKeys("\r")[0].name, "enter");
  assert.equal(parseKeys("\n")[0].name, "newline");
});

test("tui: editLine cursor editing, kill and word movement", () => {
  let s = "";
  let c = 0;
  for (const ch of "hello world") {
    const r = editLine(s, c, { name: "char", ch });
    s = r.input;
    c = r.cursor;
  }
  assert.equal(s, "hello world");
  assert.equal(editLine(s, c, { name: "kill-word" }).input, "hello ");
  assert.equal(editLine(s, 5, { name: "kill-to-start" }).input, " world");
  assert.equal(editLine(s, 5, { name: "kill-to-end" }).input, "hello");
  assert.equal(editLine(s, 5, { name: "word-left" }).cursor, 0);
  assert.equal(editLine(s, 5, { name: "word-right" }).cursor, 11);
  assert.equal(editLine(s, 3, { name: "home" }).cursor, 0);
  assert.equal(editLine(s, 3, { name: "end" }).cursor, 11);
  assert.equal(editLine(s, 3, { name: "backspace" }).input, "helo world");
  assert.equal(editLine(s, 3, { name: "delete" }).input, "helo world");
  const multi = "ab\ncd";
  assert.equal(editLine(multi, 4, { name: "home" }).cursor, 3);
  assert.equal(editLine(multi, 1, { name: "end" }).cursor, 2);
  assert.equal(editLine("x", 1, { name: "newline" }).input, "x\n");
  // surrogate pair backspace deletes the whole emoji
  assert.equal(editLine("a🌱", 3, { name: "backspace" }).input, "a");
});

test("tui: layoutInput wraps, tracks cursor position and window", () => {
  const lay = layoutInput("abcdefghij", 10, 4, 3);
  assert.deepEqual(lay.lines, ["abcd", "efgh", "ij"]);
  assert.equal(lay.cursorLine, 2);
  assert.equal(lay.cursorCol, 2);
  const multi = layoutInput("one\ntwo\nthree\nfour\nfive", 20, 20, 3);
  assert.equal(multi.total, 5);
  assert.equal(multi.windowStart, 2);
  assert.equal(multi.cursorLine, 4);
  const wide = layoutInput("🌱🌱🌱", 2, 4, 2);
  assert.equal(wide.lines[0], "🌱🌱");
  assert.equal(wide.cursorLine, 0);
  assert.equal(wide.cursorCol, 2);
});

test("tui: renderAssistant styles headings, bullets, code fences", () => {
  const theme = createTheme({ color: false });
  const lines = renderAssistant("# Title\n\n- one **two**\n- three\n\n```\ncode here\n```\nplain `x`", 40, theme);
  assert.ok(lines.some((l) => l.includes("Title")));
  assert.ok(lines.some((l) => l.includes("• one two")));
  assert.ok(lines.some((l) => l.includes("code here")));
  assert.ok(lines.some((l) => l.includes("plain x")));
  assert.ok(!lines.some((l) => l.includes("**")));
  assert.ok(!lines.some((l) => l.includes("```")));
});

// ── slash commands ──

test("commands: parse, complete, help and usage through a fake ctx", async () => {
  assert.deepEqual(parseSlashCommand("/weather Huber Heights, Ohio"), { name: "weather", args: "Huber Heights, Ohio" });
  assert.equal(parseSlashCommand("plain question"), null);
  assert.ok(commandCompletions("we").includes("weather"));
  assert.ok(commandCompletions("q").includes("q"));

  const said = [];
  const cfg = { place: "", baseUrl: "http://x/v1", units: "fahrenheit", model: "" };
  const ctx = {
    client: { model: "", listModels: async () => [{ id: "m1", state: "loaded", type: "llm", vision: false }] },
    cfg,
    model: "m1",
    journalPath: join(mkdtempSync(join(tmpdir(), "farm-c-")), "journal.json"),
    say: (kind, text) => said.push({ kind, text }),
    clear: () => said.push({ kind: "clear" }),
    newSession: () => said.push({ kind: "new" }),
    exit: () => said.push({ kind: "exit" }),
    retry: async () => said.push({ kind: "retry" }),
    saveTranscript: () => "/tmp/t.md",
    setModel: async (id) => {
      ctx.model = id;
    },
    usage: () => ({ ...createUsage(), totalTokens: 42, turns: 2, calls: 3, toolCalls: 1, startedAt: Date.now() }),
    history: () => ["hi"],
  };
  // /help
  await runSlashCommand({ name: "help", args: "" }, ctx);
  assert.match(said.at(-1).text, /Commands:/);
  assert.match(said.at(-1).text, /\/doctor/);
  // /usage
  await runSlashCommand({ name: "usage", args: "" }, ctx);
  assert.match(said.at(-1).text, /42 tok/);
  // /moon offline
  await runSlashCommand({ name: "moon", args: "2026-12-25" }, ctx);
  assert.match(said.at(-1).text, /Moon 2026-12-25/);
  // /model lists available
  await runSlashCommand({ name: "model", args: "" }, ctx);
  assert.match(said.at(-1).text, /● m1/);
  await runSlashCommand({ name: "model", args: "m2" }, ctx);
  assert.equal(ctx.model, "m2");
  // /place without place and without args shows current
  await runSlashCommand({ name: "place", args: "" }, ctx);
  assert.match(said.at(-1).text, /place: \(not set\)/);
  // /weather without place errors nicely (no network — no place)
  const res = await runSlashCommand({ name: "weather", args: "" }, ctx);
  assert.equal(res.ok, false);
  assert.match(said.at(-1).text, /No place given/);
  // unknown
  const bad = await runSlashCommand({ name: "nope", args: "" }, ctx);
  assert.equal(bad.ok, false);
  assert.match(said.at(-1).text, /Unknown command/);
  // /tools search
  await runSlashCommand({ name: "tools", args: "vpd" }, ctx);
  assert.match(said.at(-1).text, /vpd \(growroom\)/);
});

test("commands: /place set persists to the config file (FARM_CONFIG) and /place clear removes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-cfg-"));
  const prev = process.env.FARM_CONFIG;
  process.env.FARM_CONFIG = join(dir, "config.json");
  try {
    const said = [];
    const cfg = { place: "", baseUrl: "http://x/v1", units: "fahrenheit", model: "" };
    const ctx = { client: {}, cfg, journalPath: join(dir, "j.json"), say: (k, t) => said.push(t) };
    await runSlashCommand({ name: "place", args: "set Huber Heights, OH" }, ctx);
    // /place set now geocodes (when online) and saves the canonical label + country/coords;
    // offline it saves the raw name. Either way the place is persisted.
    assert.match(cfg.place, /Huber Heights/);
    assert.ok(existsSync(process.env.FARM_CONFIG));
    assert.match(said.at(-1), /saved: Huber Heights/);
    const saved = JSON.parse((await import("node:fs")).readFileSync(process.env.FARM_CONFIG, "utf8"));
    assert.match(saved.place, /Huber Heights/);
    await runSlashCommand({ name: "place", args: "clear" }, ctx);
    assert.equal(cfg.place, "");
    assert.match(said.at(-1), /cleared/);
  } finally {
    if (prev === undefined) delete process.env.FARM_CONFIG;
    else process.env.FARM_CONFIG = prev;
  }
});

// ── TUI integration (fake terminal + fake model) ──

function fakeTerminal(cols = 100, rows = 30) {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (v) => {
    input.isRaw = v;
  };
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = cols;
  output.rows = rows;
  let buf = "";
  output.on("data", (d) => (buf += d.toString()));
  return { input, output, getBuf: () => buf };
}

async function waitFor(fn, label, timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

function fakeClient(onTurn) {
  let n = 0;
  return {
    model: "fake-model",
    async discoverModel() {
      return "fake-model";
    },
    async ping() {
      return { data: [{ id: "fake-model" }] };
    },
    async listModels() {
      return [{ id: "fake-model", state: "loaded", type: "llm", vision: false }];
    },
    async chatStream(messages, { onToken, onUsage } = {}) {
      n++;
      return await onTurn({ messages, onToken, onUsage, n });
    },
  };
}

test("tui: full run — welcome, /help, prompt with tool call, usage, clean exit", async () => {
  const term = fakeTerminal(100, 30);
  const dir = mkdtempSync(join(tmpdir(), "farm-tui-"));
  const cfg = {
    baseUrl: "http://127.0.0.1:9/v1",
    model: "fake-model",
    apiKey: "",
    timeoutMs: 5000,
    maxSteps: 6,
    temperature: 0.2,
    units: "fahrenheit",
    place: "",
    visionModel: "",
    cannaaiUrl: "",
    configPath: join(dir, "config.json"),
    configWarning: null,
  };
  let sawToolMessage = false;
  const client = fakeClient(async ({ messages, onToken, onUsage }) => {
    const last = messages[messages.length - 1];
    if (last.role === "user") {
      sawToolMessage = false;
      return {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "convert", arguments: '{"value":100,"from":"F","to":"C"}' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      };
    }
    if (last.role === "tool") {
      sawToolMessage = true;
      onUsage?.({ prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 });
      for (const t of ["100°F is ", "**37.8°C**", "."]) onToken?.(t);
      return { role: "assistant", content: "100°F is **37.8°C**.", tool_calls: null, usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 } };
    }
    return { role: "assistant", content: "ok", tool_calls: null, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  });

  const run = runTui({ client, cfg, input: term.input, output: term.output, historyPath: join(dir, "history.json"), color: false });
  await waitFor(() => stripAnsi(term.getBuf()).includes("Farm Harness"), "welcome header");
  assert.ok(term.getBuf().includes("\x1b[?1049h"), "enters alternate screen");

  term.input.write("/help\r");
  await waitFor(() => stripAnsi(term.getBuf()).includes("Anything else is sent to the model"), "/help output");
  assert.match(stripAnsi(term.getBuf()), /\/exit\s+Leave the TUI/, "help command list rendered");

  term.input.write("convert 100F to C\r");
  await waitFor(() => stripAnsi(term.getBuf()).includes("37.8°C"), "streamed answer");
  await waitFor(() => stripAnsi(term.getBuf()).includes("↳ ✓ convert") || stripAnsi(term.getBuf()).includes("↳"), "tool line");
  assert.equal(sawToolMessage, true, "tool result went back to the model");
  await waitFor(() => stripAnsi(term.getBuf()).includes("ready"), "back to ready");
  const plain = stripAnsi(term.getBuf());
  assert.match(plain, /convert\s*\(value=100, from=F, to=C\)/);
  assert.match(plain, /tool calls?/, "summary line");
  assert.match(plain, /200 tok|tok total/, "usage visible");

  term.input.write("\x03");
  await run;
  const final = term.getBuf();
  assert.ok(final.includes("Goodbye"), "prints goodbye");
  assert.ok(final.includes("\x1b[?1049l"), "leaves alternate screen");
  assert.ok(final.includes("\x1b[?25h"), "cursor shown again");
  assert.equal(term.input.isRaw, false, "raw mode restored");
  const hist = JSON.parse((await import("node:fs")).readFileSync(join(dir, "history.json"), "utf8"));
  assert.ok(hist.includes("convert 100F to C"));
});

test("tui: slash command runs without the model and error entries are shown", async () => {
  const term = fakeTerminal(90, 26);
  const dir = mkdtempSync(join(tmpdir(), "farm-tui-"));
  const cfg = {
    baseUrl: "http://127.0.0.1:9/v1", model: "fake-model", apiKey: "", timeoutMs: 5000, maxSteps: 4,
    temperature: 0.2, units: "fahrenheit", place: "", visionModel: "", cannaaiUrl: "",
    configPath: join(dir, "config.json"), configWarning: null,
  };
  const client = fakeClient(async () => ({ role: "assistant", content: "should not be called", tool_calls: null }));
  const run = runTui({ client, cfg, input: term.input, output: term.output, historyPath: join(dir, "history.json"), color: false });
  await waitFor(() => stripAnsi(term.getBuf()).includes("Farm Harness"), "welcome");
  term.input.write("/moon 2026-12-25\r");
  await waitFor(() => stripAnsi(term.getBuf()).includes("Moon 2026-12-25"), "/moon output");
  term.input.write("/nope\r");
  await waitFor(() => stripAnsi(term.getBuf()).includes("Unknown command /nope"), "error entry");
  term.input.write("/usage\r");
  await waitFor(() => stripAnsi(term.getBuf()).includes("turns: 0"), "/usage output");
  term.input.write("\x03");
  await run;
});

// ── CLI subprocess smoke tests ──

// fileURLToPath keeps this correct on Windows (URL.pathname gives "/C:/...").
const BIN = fileURLToPath(new URL("../bin/farm.mjs", import.meta.url));

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    env: { ...process.env, NO_COLOR: "1", ...env },
    encoding: "utf8",
    timeout: 60000,
  });
}

test("cli: --version, help mentions new commands", () => {
  const v = runCli(["--version"]);
  assert.equal(v.status, 0);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+$/);
  const h = runCli(["help"]);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /farm-harness config/);
  assert.match(h.stdout, /FARM_CANNAAI_URL/);
  assert.match(h.stdout, /diagnose_photo/);
});

test("cli: tools --json lists 61 categorised tools; --search filters", () => {
  const r = runCli(["tools", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.count, 61);
  assert.ok(data.categories.growroom);
  const s = runCli(["tools", "--search", "cannaai"]);
  assert.equal(s.status, 0);
  assert.match(s.stdout, /cannaai_status/);
  assert.match(s.stdout, /Connectors/);
  const c = runCli(["tools", "--category", "growroom"]);
  assert.equal(c.status, 0);
  assert.match(c.stdout, /vpd/);
  assert.match(c.stdout, /5 tools|Grow room & harvest \(5\)/);
});

test("cli: journal add/list/show/search/summary with a temp file", () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-cli-"));
  const jp = join(dir, "journal.json");
  const env = { FARM_JOURNAL: jp };
  let r = runCli(["journal", "add", "--title", "Planted garlic", "--type", "planting", "--plot", "bed-3", "--crop", "garlic", "--date", "2026-10-01", "--json"], env);
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(r.stdout);
  assert.equal(rec.title, "Planted garlic");
  r = runCli(["journal", "add", "--title", "Aphids on kale", "--type", "pest", "--crop", "kale", "--json"], env);
  assert.equal(r.status, 0, r.stderr);
  r = runCli(["journal", "list", "--crop", "garlic", "--json"], env);
  assert.equal(JSON.parse(r.stdout).count, 1);
  r = runCli(["journal", "list", "--json"], env);
  assert.equal(JSON.parse(r.stdout).count, 2);
  r = runCli(["journal", "search", "aphid", "--json"], env);
  assert.equal(JSON.parse(r.stdout).count, 1);
  r = runCli(["journal", "show", rec.id, "--json"], env);
  assert.equal(JSON.parse(r.stdout).entry.title, "Planted garlic");
  r = runCli(["journal", "show", "missing", "--json"], env);
  assert.equal(r.status, 1);
  r = runCli(["journal", "summary", "--json"], env);
  assert.equal(JSON.parse(r.stdout).totalEntries, 2);
  r = runCli(["journal", "list"], env);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Planted garlic/);
  r = runCli(["journal", "add"], env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /needs a title/);
});

test("cli: config set/get/list/unset/path on FARM_CONFIG", () => {
  const dir = mkdtempSync(join(tmpdir(), "farm-cfg-"));
  const cfgPath = join(dir, "config.json");
  const env = { FARM_CONFIG: cfgPath };
  let r = runCli(["config", "set", "place", "Huber Heights, OH"], env);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(cfgPath));
  r = runCli(["config", "get", "place"], env);
  assert.equal(r.stdout.trim(), "Huber Heights, OH");
  r = runCli(["config", "get", "place"], { ...env, FARM_PLACE: "Dayton, OH" });
  assert.equal(r.stdout.trim(), "Dayton, OH", "env beats config file");
  r = runCli(["config", "set", "maxSteps", "99"], env);
  assert.equal(r.status, 1, "validation");
  r = runCli(["config", "set", "maxSteps", "6"], env);
  assert.equal(r.status, 0);
  r = runCli(["config", "list", "--json"], env);
  const data = JSON.parse(r.stdout);
  const place = data.keys.find((k) => k.key === "place");
  assert.equal(place.value, "Huber Heights, OH");
  assert.equal(place.source, "config");
  r = runCli(["config", "unset", "place"], env);
  assert.equal(r.status, 0);
  r = runCli(["config", "get", "place"], env);
  assert.equal(r.stdout.trim(), "(empty)");
  r = runCli(["config", "path"], env);
  assert.equal(r.stdout.trim(), cfgPath);
});

test("cli: exec --json runs a real tool round trip against a mock endpoint", async () => {
  // A tiny SSE server for /v1/chat/completions: first turn asks for convert, second answers.
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}");
      const msgs = parsed.messages || [];
      const last = msgs[msgs.length - 1];
      if (parsed.model === undefined) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end("{}");
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta) => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      let usage;
      if (last.role === "user") {
        send({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "convert", arguments: '{"value":212,"from":"F","to":"C"}' } }] });
        usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 };
      } else {
        send({ role: "assistant", content: "212°F is 100°C." });
        usage = { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 };
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [BIN, "exec", "--json", "--base-url", base, "--model", "m1", "convert 212F to C"], {
    env: { ...process.env, NO_COLOR: "1" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((resolve) => child.on("close", resolve));
  server.close();
  assert.equal(code, 0, stderr);
  const data = JSON.parse(stdout);
  assert.equal(data.answer, "212°F is 100°C.");
  assert.deepEqual(data.toolCalls, ["convert"]);
  assert.equal(data.toolTrace[0].ok, true);
  assert.equal(data.usage.totalTokens, 65);
  assert.equal(data.model, "m1");
});
