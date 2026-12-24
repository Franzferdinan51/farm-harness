// Image input (attach photos to a question) + expanded bundled crop catalog tests.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractImageRefs,
  resolveImageAttachment,
  mergeAttachments,
  buildUserContent,
  splitPathArgs,
  attachmentLabels,
  humanBytes,
  slimImages,
  imageErrorHint,
  isImagePath,
  MAX_IMAGE_BYTES,
  MAX_ATTACHMENTS,
  DEFAULT_IMAGE_PROMPT,
} from "../src/images.js";
import { runAgent } from "../src/agent.js";
import { cropInfo, cropSearch, plantingPlan, windowsFromLastFrost } from "../src/tools/crops.js";
import { climateGddPredict } from "../src/tools/climate.js";

const BIN = fileURLToPath(new URL("../bin/farm.mjs", import.meta.url));
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const tmp = mkdtempSync(join(tmpdir(), "farm-img-"));
const pngPath = join(tmp, "leaf.png");
writeFileSync(pngPath, Buffer.from(PNG_B64, "base64"));
const jpgPath = join(tmp, "My Photo.JPG");
writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]));
const txtPath = join(tmp, "notes.txt");
writeFileSync(txtPath, "hello");
const emptyPath = join(tmp, "empty.png");
writeFileSync(emptyPath, Buffer.alloc(0));
const dirPath = join(tmp, "afolder.png");
mkdirSync(dirPath);

async function withFetch(router, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const out = await router(String(url), init || {});
    if (out instanceof Response) return out;
    if (out && out.__text !== undefined) return new Response(out.__text, { status: out.status || 200, headers: out.headers || {} });
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

// ── images: extraction ──

test("images: extractImageRefs recognises @path, quoted paths, bare/Windows paths and leaves URLs/emails alone", () => {
  let r = extractImageRefs('what is wrong with @leaf.png please?');
  assert.deepEqual(r.specs, ["leaf.png"]);
  assert.equal(r.text, "what is wrong with please?");
  assert.equal(r.hadRefs, true);

  r = extractImageRefs('diagnose "C:\\My Photos\\leaf 2.png" and ./soil.webp now');
  assert.deepEqual(r.specs, ["C:\\My Photos\\leaf 2.png", "./soil.webp"]);
  assert.equal(r.text, "diagnose and now");

  r = extractImageRefs("look at /tmp/a/b/c.jpeg");
  assert.deepEqual(r.specs, ["/tmp/a/b/c.jpeg"]);
  assert.equal(r.text, "look at");

  // @"" quoted mention
  r = extractImageRefs('@"my shots/tomato (1).png" what pest is this?');
  assert.deepEqual(r.specs, ["my shots/tomato (1).png"]);
  assert.equal(r.text, "what pest is this?");

  // remote URL + email-like tokens are not attached
  r = extractImageRefs("check https://example.com/x.png and email me at foo@bar.png ok");
  assert.deepEqual(r.specs, []);
  assert.equal(r.hadRefs, false);
  assert.match(r.text, /https:\/\/example\.com\/x\.png/);

  // duplicate path in one message only listed once
  r = extractImageRefs("@leaf.png and again leaf.png");
  assert.deepEqual(r.specs, ["leaf.png"]);
  assert.equal(r.hadRefs, true);

  // no refs at all -> unchanged text
  r = extractImageRefs("what should I plant in March?");
  assert.deepEqual(r.specs, []);
  assert.equal(r.text, "what should I plant in March?");
  assert.equal(isImagePath("a.PNG"), true);
  assert.equal(isImagePath("a.webp"), true);
  assert.equal(isImagePath("a.txt"), false);
});

test("images: resolveImageAttachment validates type/size/existence and builds a data URL", () => {
  const img = resolveImageAttachment(pngPath);
  assert.equal(img.mime, "image/png");
  assert.equal(img.filename, "leaf.png");
  assert.ok(img.bytes > 30);
  assert.match(img.dataUrl, /^data:image\/png;base64,iVBOR/);
  assert.match(img.label, /📎 leaf\.png · \d+ B/);

  // quotes + case-insensitive extension
  const j = resolveImageAttachment(`"${jpgPath}"`);
  assert.equal(j.mime, "image/jpeg");
  assert.equal(j.filename, "My Photo.JPG");

  // data URL passthrough
  const d = resolveImageAttachment(`data:image/png;base64,${PNG_B64}`);
  assert.equal(d.filename, "pasted-image");
  assert.equal(d.mime, "image/png");

  assert.throws(() => resolveImageAttachment(join(tmp, "nope.png")), /Image file not found/);
  assert.throws(() => resolveImageAttachment(txtPath), /Unsupported image type/);
  assert.throws(() => resolveImageAttachment(emptyPath), /empty \(0 bytes\)/);
  assert.throws(() => resolveImageAttachment(dirPath), /is a folder/);
  assert.throws(() => resolveImageAttachment(""), /No image path/);

  // too big
  const big = join(tmp, "big.png");
  writeFileSync(big, Buffer.alloc(MAX_IMAGE_BYTES + 1));
  assert.throws(() => resolveImageAttachment(big), new RegExp(`limit is ${humanBytes(MAX_IMAGE_BYTES).replace(" ", "\\s?")}`));
  assert.equal(MAX_ATTACHMENTS, 4);
});

test("images: mergeAttachments dedupes, caps count and total size, reports bad specs without dropping good ones", () => {
  let r = mergeAttachments([], [pngPath, "missing.png", pngPath]);
  assert.equal(r.attachments.length, 1);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].error, /not found/);

  // cap at 4 per message
  const more = [];
  for (let i = 0; i < 6; i++) {
    const p = join(tmp, `p${i}.png`);
    writeFileSync(p, Buffer.from(PNG_B64, "base64"));
    more.push(p);
  }
  r = mergeAttachments([], more);
  assert.equal(r.attachments.length, 4);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0].error, /Only 4 photos per message/);

  // total byte cap (tiny cap for the test)
  const tinyCap = resolveImageAttachment(pngPath).bytes + 20;
  r = mergeAttachments([], [pngPath, pngPath.replace("leaf", "p0")], { maxTotalBytes: tinyCap });
  assert.equal(r.attachments.length, 1);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].error, /Photos would total/);
});

test("images: content parts, labels, splitPathArgs, error hint", () => {
  const img = resolveImageAttachment(pngPath);
  assert.equal(buildUserContent("plain question", []), "plain question");
  const parts = buildUserContent("why yellow?", [img]);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0], { type: "text", text: "why yellow?" });
  assert.equal(parts[1].type, "image_url");
  assert.ok(parts[1].image_url.url.startsWith("data:image/png;base64,"));
  // image-only message has just the image part
  const only = buildUserContent("", [img]);
  assert.equal(only.length, 1);
  assert.equal(only[0].type, "image_url");

  assert.deepEqual(slimImages([img]), [{ filename: "leaf.png", mime: "image/png", bytes: img.bytes }]);
  assert.match(attachmentLabels([img, img]), /📎 leaf\.png.*📎 leaf\.png/);
  assert.deepEqual(splitPathArgs(`"C:\\My Photos\\a b.png" c.png '~/d e.jpg'`), ["C:\\My Photos\\a b.png", "c.png", "~/d e.jpg"]);
  assert.match(imageErrorHint(new Error("This model does not support images"), 1), /vision-capable model/);
  assert.equal(imageErrorHint(new Error("This model does not support images"), 0), "");
  assert.equal(imageErrorHint(new Error("rate limited"), 1), "");
});

// ── agent loop with images ──

test("agent: attaches images as multimodal content parts and keeps them in history; vision errors get a hint", async () => {
  const img = resolveImageAttachment(pngPath);
  const seen = [];
  const client = {
    model: "mock-vlm",
    async chat(messages) {
      seen.push(messages);
      return { role: "assistant", content: "I see a small green leaf." };
    },
  };
  const history = [
    { role: "user", content: buildUserContent("earlier photo", [img]) },
    { role: "assistant", content: "Noted." },
  ];
  const res = await runAgent({ client, prompt: "and this one?", images: [img], history, systemPrompt: "sys" });
  assert.equal(res.answer, "I see a small green leaf.");
  assert.equal(res.images, 1);
  const msgs = seen[0];
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs[1].role, "user");
  assert.ok(Array.isArray(msgs[1].content), "history user message keeps its image part");
  const last = msgs[msgs.length - 1];
  assert.equal(last.role, "user");
  assert.ok(Array.isArray(last.content));
  assert.equal(last.content[0].text, "and this one?");
  assert.ok(last.content[1].image_url.url.startsWith("data:image/png;base64,"));

  // no images -> plain string content (unchanged)
  await runAgent({ client, prompt: "no photo", systemPrompt: "sys" });
  const plainLast = seen[1][seen[1].length - 1];
  assert.equal(typeof plainLast.content, "string");

  // model that rejects images -> error carries the vision hint
  const bad = {
    model: "text-only",
    async chat() {
      throw new Error("This model does not support image input");
    },
  };
  await assert.rejects(() => runAgent({ client: bad, prompt: "pic", images: [img], systemPrompt: "sys" }), /vision-capable model/);
});

// ── CLI: --image end-to-end against a local mock LLM ──

function mockLlm() {
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url.startsWith("/v1/chat/completions")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        requests.push(JSON.parse(body));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "x",
            choices: [{ message: { role: "assistant", content: "Photo received: pale green leaf, likely nitrogen or water issue." } }],
            usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
          }),
        );
      });
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port })));
}

const runCli = (args, env) =>
  new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: stdout || "", stderr: stderr || "" }),
    );
  });

test("cli: farm-harness exec --image sends image_url content and reports images in the JSON output", async () => {
  const llm = await mockLlm();
  try {
    const env = { FARM_CONFIG: join(tmp, "cfg.json"), NO_COLOR: "1" };
    const run = await runCli(["exec", "--json", "--base-url", `http://127.0.0.1:${llm.port}/v1`, "--model", "mock-vlm", "--image", pngPath, "What is wrong with this leaf?"], env);
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.match(out.answer, /Photo received/);
    assert.deepEqual(out.images, [{ filename: "leaf.png", mime: "image/png", bytes: out.images[0].bytes }]);
    assert.ok(out.images[0].bytes > 30);
    const req = llm.requests[0];
    const userMsg = req.messages.find((m) => m.role === "user");
    assert.ok(Array.isArray(userMsg.content), "user content must be multimodal parts");
    assert.equal(userMsg.content[0].text, "What is wrong with this leaf?");
    assert.equal(userMsg.content[1].type, "image_url");
    assert.ok(userMsg.content[1].image_url.url.startsWith("data:image/png;base64,iVBOR"));

    // Two --image flags + a photo path inside the prompt (quoted, with a space) -> 3 photos, cleaned prompt
    const run2 = await runCli(
      ["exec", "--json", "--base-url", `http://127.0.0.1:${llm.port}/v1`, "--model", "mock-vlm", "--image", pngPath, "--image", jpgPath, `compare with "${jpgPath}" please`],
      env,
    );
    assert.equal(run2.status, 0, run2.stderr);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.images.length, 2, "duplicate jpg from prompt + flag is deduped");
    assert.equal(llm.requests[1].messages.find((m) => m.role === "user").content[0].text, "compare with please");

    // Image-only prompt (no text) -> default question is sent
    const run3 = await runCli(["exec", "--json", "--base-url", `http://127.0.0.1:${llm.port}/v1`, "--model", "mock-vlm", "--image", pngPath], env);
    assert.equal(run3.status, 0, run3.stderr);
    const msg3 = llm.requests[2].messages.find((m) => m.role === "user");
    assert.equal(msg3.content[0].text, DEFAULT_IMAGE_PROMPT);

    // Missing image -> fails cleanly, nothing sent
    const before = llm.requests.length;
    const run4 = await runCli(["exec", "--json", "--base-url", `http://127.0.0.1:${llm.port}/v1`, "--model", "mock-vlm", "--image", join(tmp, "missing.png"), "go"], env);
    assert.equal(run4.status, 1);
    assert.equal(llm.requests.length, before, "no model call when the photo cannot be attached");
    assert.match(run4.stderr, /Image file not found/);
  } finally {
    llm.server.close();
  }
});

// ── expanded crop catalog ──

const loadCrops = async () => (await import("../src/knowledge/crops.json", { with: { type: "json" } })).default.crops;

test("crops: bundled catalog expanded to 200+ crops incl. hemp & cannabis, schema intact, companions valid", async () => {
  const crops = await loadCrops();
  assert.ok(crops.length >= 200, `catalog has ${crops.length} crops`);
  const slugs = new Set(crops.map((c) => c.slug));
  assert.equal(slugs.size, crops.length, "slugs unique");
  const required = ["slug", "commonName", "scientificName", "season", "daysToHarvest", "startIndoorsWeeksBeforeLastFrost", "transplantDaysAfterLastFrost", "directSowDaysRelativeToLastFrost", "spacingIn", "rowSpacingIn", "depthIn", "germinationTempF", "frostTolerant", "sun", "water", "family", "gddBaseF", "gddToMaturity", "notes", "companions", "antagonists", "commonPests", "source"];
  for (const c of crops) {
    for (const k of required) assert.ok(k in c, `${c.slug} missing ${k}`);
    assert.ok(["warm", "cool", "both"].includes(c.season), `${c.slug} season`);
    assert.ok(Array.isArray(c.commonPests), `${c.slug} pests array`);
    if ((c.source || "").includes("extension-guide")) assert.ok(c.commonPests.length > 0, `${c.slug} pests listed`);
    for (const comp of c.companions) assert.ok(slugs.has(comp), `${c.slug} companion "${comp}" missing from catalog`);
  }
  const byCat = {};
  for (const c of crops) byCat[c.category] = (byCat[c.category] || 0) + 1;
  for (const cat of ["cannabis", "vegetable", "herb", "medicinal", "fruit", "nut", "grain", "legume", "cover", "fiber", "pollinator", "microgreen", "tropical"]) {
    assert.ok((byCat[cat] || 0) > 0, `category ${cat}`);
  }
  const hemp = crops.find((c) => c.slug === "hemp");
  const cannabis = crops.find((c) => c.slug === "cannabis");
  assert.ok(hemp && cannabis);
  assert.match(hemp.notes, /licens|program|approved|catalog/i);
  assert.match(cannabis.notes, /legal/i);
  assert.equal(cannabis.family, "Cannabaceae");
  assert.ok(crops.some((c) => c.slug === "okra" && c.category === "vegetable"));
  assert.ok(crops.some((c) => c.slug === "apple" && c.perennial === true && c.category === "fruit"));
  assert.ok(crops.some((c) => c.slug === "blueberry" && c.category === "fruit"));
  assert.ok(crops.some((c) => c.slug === "edamame" || c.slug === "soybean"));
  assert.ok(crops.some((c) => c.slug === "chives" && c.perennial));
});

test("crops: hemp & cannabis resolve offline (crop_info / crop_search) with honest bundled source + notes", async () => {
  await withFetch(async (url) => {
    if (url.includes("api.cropgraph.com")) throw new Error("offline");
    throw new Error("unexpected " + url);
  }, async () => {
    const h = await cropInfo("hemp");
    assert.equal(h.ok, true);
    assert.match(h.source, /bundled/);
    assert.equal(h.crop.slug, "hemp");
    assert.ok(h.crop.gddToMaturity >= 1000);

    const c = await cropInfo("cannabis");
    assert.equal(c.crop.slug, "cannabis");
    assert.match(c.crop.notes, /Photoperiod/i);

    const sci = await cropInfo("Cannabis sativa");
    assert.ok(["hemp", "cannabis"].includes(sci.crop.slug));

    const search = await cropSearch("hemp", { limit: 5 });
    assert.match(search.source, /bundled/);
    assert.ok(search.results.some((r) => r.slug === "hemp"));

    const s2 = await cropSearch("oregano");
    assert.ok(s2.results.some((r) => r.slug === "oregano"));
    const s3 = await cropSearch("zzzznothing");
    assert.equal(s3.results.length, 0);
  });
});

test("crops: frost windows work for new annuals and stay empty for perennials; microgreens have no GDD target", () => {
  const cannabis = { slug: "cannabis", commonName: "Cannabis", startIndoorsWeeksBeforeLastFrost: [4, 6], transplantDaysAfterLastFrost: [0, 14], directSowDaysRelativeToLastFrost: [0, 14], daysToHarvest: { min: 70, max: 120 } };
  const w = windowsFromLastFrost(cannabis, "04-20", 2026);
  assert.equal(w.lastSpringFrost, "2026-04-20");
  assert.ok(w.startIndoors.from && w.transplant.from && w.directSow.from);
  assert.equal(w.transplant.from, "2026-04-20");
  assert.equal(w.transplant.to, "2026-05-04");

  const apple = { slug: "apple", commonName: "Apple", startIndoorsWeeksBeforeLastFrost: null, transplantDaysAfterLastFrost: null, directSowDaysRelativeToLastFrost: null, daysToHarvest: { min: 1095, max: 1825 } };
  const wa = windowsFromLastFrost(apple, "04-20", 2026);
  assert.equal(wa.directSow, undefined);
  assert.equal(wa.transplant, undefined);
  assert.deepEqual(wa.daysToHarvest, { min: 1095, max: 1825 });
});

test("crops: non-US planting plan excludes perennials and microgreens; climate GDD refuses microgreens honestly", async () => {
  const nowYear = new Date().getUTCFullYear();
  const years = [];
  for (let y = nowYear - 6; y <= nowYear - 1; y++) years.push(y);
  function gen(y) {
    const dates = [], tmin = [], tmax = [];
    const d = new Date(Date.UTC(y, 0, 1));
    while (d.getUTCFullYear() === y) {
      dates.push(d.toISOString().slice(0, 10));
      const mmdd = dates[dates.length - 1].slice(5);
      const frost = mmdd >= "08-01" && mmdd <= "08-20" ? -1 : mmdd >= "05-05" && mmdd <= "05-15" ? -1 : 12;
      tmin.push(frost); tmax.push(frost + 10);
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return { daily: { time: dates, temperature_2m_min: tmin, temperature_2m_max: tmax } };
  }
  await withFetch(async (url) => {
    if (url.startsWith("https://archive-api.open-meteo.com/")) {
      const sm = url.match(/start_date=(\d{4})/);
      const em = url.match(/end_date=(\d{4})/);
      const days = { time: [], temperature_2m_min: [], temperature_2m_max: [] };
      for (let y = Number(sm[1]); y <= Number(em[1]); y++) {
        const g = gen(y).daily;
        days.time.push(...g.time); days.temperature_2m_min.push(...g.temperature_2m_min); days.temperature_2m_max.push(...g.temperature_2m_max);
      }
      return new Response(JSON.stringify({ daily: days }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("unexpected " + url);
  }, async () => {
    const plan = await plantingPlan(-33.87, 151.21, { countryCode: "AU" });
    assert.equal(plan.method, "era5-frost-plan");
    assert.ok(plan.candidates.length > 0);
    const bad = plan.candidates.filter((c) => ["apple", "blueberry", "microgreens", "wheatgrass", "asparagus", "lemon"].includes(c.slug));
    assert.deepEqual(bad, [], "no perennials/microgreens in seasonal planting candidates");

    const mg = await climateGddPredict(-33.87, 151.21, "microgreens", `${nowYear - 1}-09-01`, { years: 2 });
    assert.equal(mg.ok, false);
    assert.equal(mg.code, "no_gdd");
    assert.match(mg.error, /harvested by size/i);

    const hemp = await climateGddPredict(-33.87, 151.21, "hemp", `${nowYear - 1}-09-01`, { years: 2 });
    assert.equal(hemp.ok, true);
    assert.equal(hemp.commonName, "Hemp (industrial fiber / oilseed)");
    assert.match(hemp.gddModel.notes, /bundled crop record/);
  });
});
