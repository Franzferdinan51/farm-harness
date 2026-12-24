#!/usr/bin/env node
// Farm Harness CLI — TUI, one-shot exec, REPL, tools, doctor, config, journal.
// Zero dependencies, Node >= 20, ESM. Farm-only agent: no shell, no file
// editing, no browser. See README.md and docs/ARCHITECTURE.md.

import process from "node:process";
import { resolveConfig, configPath, loadConfig, CONFIG_KEYS, setConfigValue, unsetConfigValue, coerceConfigValue } from "../src/config.js";
import { LLMClient } from "../src/client.js";
import { runAgent } from "../src/agent.js";
import { buildToolRegistry, TOOL_CATEGORIES } from "../src/tools.js";
import { journalPath, addEntry, listEntries, journalSummary, getEntry, searchEntries } from "../src/journal-store.js";
import { parseFlags } from "../src/cli-flags.js";
import { runDoctor } from "../src/doctor.js";
import {
  formatTools,
  formatDoctor,
  formatJournalList,
  formatJournalSummary,
  formatJournalDetails,
} from "../src/format.js";
import { createTheme, colorEnabled } from "../src/theme.js";
import { formatUsage, formatDuration } from "../src/usage.js";
import { runTui } from "../src/tui.js";
import { runRepl } from "../src/repl.js";
import { VERSION, APP_NAME } from "../src/version.js";
import { buildSystemPrompt } from "../src/prompts.js";
import { runSetupWizard, needsSetup, formatPlaceLabel } from "../src/setup.js";
import { listSensors, readSensors, sensorHistory, sensorPresets } from "../src/tools/sensors.js";
import { addSensor, removeSensor } from "../src/sensors-store.js";
import { formatSensors, formatSensorHistory } from "../src/format.js";
import { dataSourcesSummary } from "../src/region.js";
import { mergeAttachments, slimImages, extractImageRefs, DEFAULT_IMAGE_PROMPT, attachmentLabels } from "../src/images.js";

const KNOWN_COMMANDS = new Set(["exec", "repl", "tools", "doctor", "journal", "config", "setup", "sensors", "help", "version"]);

const USAGE = `Usage:
  farm-harness                         Launch the full-screen TUI (on a terminal)
  farm-harness "<prompt>"              Ask once and print the answer
  farm-harness exec [--json] [--quiet] [--image <path>]... "<prompt>"
                                       Headless mode (JSON includes tool-call names, trace, usage, images)
  farm-harness repl [--plain]          Interactive session (TUI on a terminal, plain REPL when piped)
  farm-harness tools [--search t] [--category c] [--json]
                                       List the farm tools (grouped by category)
  farm-harness doctor [--json]         Check model endpoint, config, journal and live data sources
  farm-harness config list|get|set|unset|path [key] [value]
                                       Persistent settings in ~/.farm-harness/config.json
  farm-harness journal list|summary|add|search|show [options]
                                       Local farm journal (JSON file, no server)
  farm-harness setup [--place "City, Country"] [--units celsius|fahrenheit] [--yes] [--json]
                                       Location wizard: finds your place, picks the right national
                                       data sources for your country, sets units, saves config
  farm-harness sensors <command>
                                       Connect your own hardware (weather station, Home Assistant,
                                       Ecowitt, Ambient Weather, Weather Underground, Shelly, Tasmota
                                       or a DIY HTTP probe) and read it read-only

Global flags (all commands):
  --image <path>        Attach a photo to your question (repeatable; .jpg .png .webp .gif .bmp).
                        "@path" inside the prompt, dragging a file in, /image and /paste also work.
  --model <id>          Override the model (default: auto-discover a loaded chat model)
  --base-url <url>      OpenAI-compatible endpoint (default http://127.0.0.1:1234/v1)
  --max-steps <n>       Tool-step budget per question (default 8)
  --temperature <n>     Sampling temperature (default 0.2)
  --timeout <ms>        LLM request timeout (default 120000)
  --vision-model <id>   Vision model for diagnose_photo
  --cannaai <url>       CannaAI instance URL for the connector
  --place "<place>"     Default place for /weather, /alerts, /frost, /soil
  --units fahrenheit|celsius
  --no-color            Disable colour  ·  --quiet: no tool/usage chatter on stderr

Sensors commands:
  presets                                  List supported sensor source types
  list [--json]                            Show configured sensor sources
  add <preset> --name <name> [--url <url>] [--entities a,b] [--station ID] [--fields k=path,k2=path2] [--kind weather|soil|...]
  remove <name>                            Remove a source
  read [name] [--json]                     Read now (logs the reading to ~/.farm-harness/sensor-log.jsonl)
  log [name] [--hours 24] [--json]         Trend summary from the local reading log
  Tokens/keys come from env only: FARM_HA_TOKEN, FARM_AMBIENT_APP_KEY, FARM_AMBIENT_API_KEY, FARM_WU_API_KEY.

Journal options:
  journal list    [--type t] [--plot p] [--crop c] [--since YYYY-MM-DD] [--search q] [--limit n] [--json]
  journal add     [--title "…"] [--type planting|harvest|note|…] [--plot p] [--crop c] [--details "…"] [--date YYYY-MM-DD] [--json]
  journal summary [--json]
  journal search  "<query>" [--json]
  journal show    <id> [--json]

Environment:
  FARM_BASE_URL, FARM_MODEL, FARM_API_KEY, FARM_TIMEOUT_MS, FARM_MAX_STEPS,
  FARM_TEMPERATURE, FARM_UNITS, FARM_PLACE, FARM_VISION_MODEL,
  FARM_CANNAAI_URL, FARM_CANNAAI_TOKEN, FARM_JOURNAL, FARM_CONFIG, FARM_HISTORY,
  FARM_COUNTRY, FARM_LATITUDE, FARM_LONGITUDE, FARM_TIMEZONE,
  FARM_SENSORS, FARM_SENSOR_LOG, FARM_HA_TOKEN, FARM_AMBIENT_APP_KEY,
  FARM_AMBIENT_API_KEY, FARM_WU_API_KEY

Precedence: CLI flags > environment > ~/.farm-harness/config.json > defaults.
Secrets are never written to the config file — put the API key in FARM_API_KEY.`;

const JOURNAL_USAGE = `Usage: farm-harness journal <command>

Commands:
  list     [--type t] [--plot p] [--crop c] [--since YYYY-MM-DD] [--search q] [--limit n] [--json]
  summary  [--json]
  add      --title "…" [--type planting|water|harvest|pest|note|…] [--plot p] [--crop c]
           [--details "…"] [--date YYYY-MM-DD] [--json]
  search   "<query>" [--json]
  show     <id> [--json]

The journal is a local JSON file (default ~/.farm-harness/journal.json, FARM_JOURNAL overrides).`;

const CONFIG_USAGE = `Usage: farm-harness config <command>

  list                     Show config file path and every known key
  get <key>                Show the effective value of a key
  set <key> <value>        Validate and save a value to ~/.farm-harness/config.json
  unset <key>              Remove a key from the config file
  path                     Print the config file path

Keys: ${Object.keys(CONFIG_KEYS).join(", ")}
Secrets are never stored here — the API key stays in FARM_API_KEY.`;

function out(s = "") {
  process.stdout.write(s + "\n");
}

function errOut(s = "") {
  process.stderr.write(s + "\n");
}

function exitCodeFor(err) {
  if (err?.aborted || err?.code === "aborted") return 130;
  return 1;
}

// ── one-shot ──

/** Collect --image/--img/--attach flags plus any photo paths typed in the prompt. */
function collectImages(prompt, flags) {
  const list = [];
  for (const key of ["image", "img", "attach"]) {
    const v = flags[key];
    if (Array.isArray(v)) list.push(...v);
    else if (typeof v === "string") list.push(v);
  }
  const parsed = extractImageRefs(prompt || "");
  const all = [...list, ...parsed.specs];
  const merged = mergeAttachments([], all);
  let text = parsed.text;
  if (!text.trim() && merged.attachments.length) text = DEFAULT_IMAGE_PROMPT;
  return { text, images: merged.attachments, errors: merged.errors, hadRefs: all.length > 0 };
}

async function runOnce(prompt, { cfg, flags, theme }) {
  const json = Boolean(flags.json);
  const quiet = Boolean(flags.quiet);
  const client = new LLMClient(cfg);
  const t0 = Date.now();
  const collected = collectImages(prompt, flags);
  for (const e of collected.errors) errOut(theme.red(`✗ ${e.error}`));
  if (collected.errors.length && !collected.images.length) return 1;
  if (collected.images.length && !json && !quiet) errOut(theme.dim(`  ${attachmentLabels(collected.images)}`));
  const finalPrompt = collected.text || prompt;
  try {
    const result = await runAgent({
      client,
      prompt: finalPrompt,
      images: collected.images,
      systemPrompt: buildSystemPrompt(cfg),
      maxSteps: cfg.maxSteps,
      temperature: cfg.temperature,
      onEvent: (ev) => {
        if (json || quiet) return;
        if (ev.type === "tool_call") {
          errOut(theme.dim(`  ↳ ${ev.name}`));
        } else if (ev.type === "tool_result") {
          errOut(theme.dim(`    ${ev.result?.ok === false ? "✗" : "✓"} ${ev.name} (${formatDuration(ev.ms)})`));
        }
      },
    });
    if (json) {
      const payload = {
        answer: result.answer,
        model: client.model || cfg.model || null,
        steps: result.steps,
        toolCalls: result.toolCalls.map((t) => t.name),
        toolTrace: result.toolCalls.map((t) => ({
          name: t.name,
          args: t.args,
          ok: t.result?.ok !== false,
          error: t.result?.ok === false ? t.result.error : undefined,
          ms: t.ms,
        })),
        usage: result.usage,
        elapsedMs: result.elapsedMs,
        images: slimImages(collected.images),
      };
      out(JSON.stringify(payload, null, 2));
    } else {
      out(result.answer);
      if (!quiet) {
        const n = result.toolCalls.length;
        errOut(
          theme.dim(
            `  ✓ ${n} tool call${n === 1 ? "" : "s"} · ${formatDuration(Date.now() - t0)} · ${formatUsage(result.usage)}${result.usage?.estimated ? " (estimated)" : ""}`,
          ),
        );
      }
    }
    return 0;
  } catch (err) {
    if (json) {
      out(JSON.stringify({ error: err?.message || String(err), code: err?.code || "error" }, null, 2));
    } else {
      errOut(theme.red(`✗ ${err?.message || String(err)}`));
    }
    return exitCodeFor(err);
  }
}

// ── commands ──

async function cmdDoctor(cfg, flags, theme) {
  const client = new LLMClient(cfg);
  const result = await runDoctor(cfg, client, { place: cfg.place || "Huber Heights, Ohio" });
  if (flags.json) out(JSON.stringify(result, null, 2));
  else out(formatDoctor(result));
  return result.ok ? 0 : 1;
}

function cmdTools(cfg, flags, positional, theme) {
  const registry = buildToolRegistry({ config: cfg });
  const search = String(flags.search || "").trim();
  const category = String(flags.category || "").trim().toLowerCase();
  if (flags.json) {
    const list = registry.list
      .filter((t) => !category || t.category === category)
      .filter((t) => !search || t.name.includes(search.toLowerCase()) || t.description.toLowerCase().includes(search.toLowerCase()));
    if (category && !TOOL_CATEGORIES[category]) {
      errOut(`Unknown category "${category}". Categories: ${Object.keys(TOOL_CATEGORIES).join(", ")}`);
      return 1;
    }
    out(JSON.stringify({ count: list.length, categories: TOOL_CATEGORIES, tools: list.map((t) => ({ name: t.name, category: t.category, description: t.description, parameters: t.parameters })) }, null, 2));
    return 0;
  }
  if (search) {
    const list = registry.list.filter(
      (t) =>
        (!category || t.category === category) &&
        (t.name.toLowerCase().includes(search.toLowerCase()) ||
          t.description.toLowerCase().includes(search.toLowerCase()) ||
          t.category.includes(search.toLowerCase())),
    );
    if (!list.length) {
      errOut(`No tools match "${search}"${category ? ` in category ${category}` : ""}.`);
      return 1;
    }
    out(formatTools(list, {}));
    return 0;
  }
  out(formatTools(registry.list, { category: category || "" }));
  return 0;
}

function sourceOf(env, file, key, envKey) {
  if (env[envKey] !== undefined && env[envKey] !== "") return "env";
  if (key in file) return "config";
  return "default";
}

function cmdConfig(flags, positional, env, theme) {
  const sub = String(positional[1] || "list").toLowerCase();
  const key = positional[2];
  const value = positional.slice(3).join(" ");
  const path = configPath(env);
  const { values: file } = loadConfig(env, path);
  const cfg = resolveConfig({ env, flags });
  const json = Boolean(flags.json);
  try {
    if (sub === "path") {
      if (json) out(JSON.stringify({ path }));
      else out(path);
      return 0;
    }
    if (sub === "list") {
      const rows = Object.keys(CONFIG_KEYS).map((k) => ({
        key: k,
        value: cfg[k] !== undefined ? cfg[k] : null,
        fileValue: k in file ? file[k] : null,
        source: sourceOf(env, file, k, {
          baseUrl: "FARM_BASE_URL",
          model: "FARM_MODEL",
          timeoutMs: "FARM_TIMEOUT_MS",
          maxSteps: "FARM_MAX_STEPS",
          temperature: "FARM_TEMPERATURE",
          units: "FARM_UNITS",
          place: "FARM_PLACE",
          visionModel: "FARM_VISION_MODEL",
          cannaaiUrl: "FARM_CANNAAI_URL",
        }[k] || ""),
        label: CONFIG_KEYS[k].label,
      }));
      if (json) out(JSON.stringify({ path, keys: rows }, null, 2));
      else {
        out(`config file: ${path}${Object.keys(file).length ? "" : "  (not created yet — defaults in use)"}`);
        for (const r of rows) {
          const display = r.value === "" || r.value === null ? "(empty)" : String(r.value);
          out(`  ${r.key.padEnd(12)} ${display}  [${r.source}]`);
        }
        out(`\nEdit with: farm-harness config set <key> <value>  ·  API key goes in FARM_API_KEY, never in this file.`);
      }
      return 0;
    }
    if (sub === "get") {
      if (!key || !CONFIG_KEYS[key]) {
        errOut(`Unknown config key "${key || ""}". Keys: ${Object.keys(CONFIG_KEYS).join(", ")}`);
        return 1;
      }
      const v = cfg[key];
      if (json) out(JSON.stringify({ key, value: v === undefined ? null : v, source: sourceOf(env, file, key, "") }));
      else out(v === "" || v === undefined || v === null ? "(empty)" : String(v));
      return 0;
    }
    if (sub === "set") {
      if (!key || value === "") {
        errOut("Usage: farm-harness config set <key> <value>");
        return 1;
      }
      const coerced = coerceConfigValue(key, value);
      const res = setConfigValue(key, coerced, env);
      if (json) out(JSON.stringify(res));
      else out(`Saved ${key} = ${coerced} → ${res.path}`);
      return 0;
    }
    if (sub === "unset") {
      if (!key) {
        errOut("Usage: farm-harness config unset <key>");
        return 1;
      }
      const res = unsetConfigValue(key, env);
      if (json) out(JSON.stringify(res));
      else out(res.removed ? `Removed ${key} from ${res.path}` : `${key} was not set in ${res.path}`);
      return 0;
    }
    errOut(`Unknown config command "${sub}".\n\n${CONFIG_USAGE}`);
    return 1;
  } catch (err) {
    errOut(`✗ ${err.message}`);
    return 1;
  }
}

function cmdJournal(flags, positional) {
  const sub = String(positional[1] || "help").toLowerCase();
  const jp = journalPath();
  const json = Boolean(flags.json);
  try {
    if (sub === "list") {
      const res = listEntries(jp, {
        type: flags.type || "",
        plot: flags.plot || "",
        crop: flags.crop || "",
        search: flags.search || "",
        since: flags.since || "",
        limit: flags.limit ? Number(flags.limit) : 20,
      });
      if (json) out(JSON.stringify(res, null, 2));
      else out(formatJournalList(res));
      return 0;
    }
    if (sub === "summary") {
      const s = journalSummary(jp);
      if (json) out(JSON.stringify(s, null, 2));
      else out(formatJournalSummary(s));
      return 0;
    }
    if (sub === "add") {
      const title = flags.title || positional.slice(2).join(" ");
      if (!title) {
        errOut(`journal add needs a title: farm-harness journal add --title "Planted garlic" [--type planting] [--plot bed-3] [--crop garlic] [--details "…"] [--date YYYY-MM-DD]`);
        return 1;
      }
      const rec = addEntry(jp, {
        title,
        type: flags.type || "note",
        plot: flags.plot || "",
        crop: flags.crop || "",
        details: flags.details || "",
        date: flags.date || undefined,
      });
      if (json) out(JSON.stringify(rec, null, 2));
      else out(`Logged: ${rec.date} [${rec.type}] ${rec.title}${rec.plot ? ` — ${rec.plot}` : ""}${rec.crop ? ` (${rec.crop})` : ""}\nid: ${rec.id}\nfile: ${jp}`);
      return 0;
    }
    if (sub === "search") {
      const q = flags.query || positional.slice(2).join(" ");
      if (!q) {
        errOut('Usage: farm-harness journal search "<query>" [--json]');
        return 1;
      }
      const res = searchEntries(jp, q, { limit: flags.limit ? Number(flags.limit) : 20 });
      if (json) out(JSON.stringify(res, null, 2));
      else if (!res.count) out(`No journal entries match "${q}".`);
      else out(formatJournalList(res));
      return 0;
    }
    if (sub === "show") {
      const id = positional[2];
      if (!id) {
        errOut("Usage: farm-harness journal show <id>");
        return 1;
      }
      const res = getEntry(jp, id);
      if (json) out(JSON.stringify(res, null, 2));
      else out(formatJournalDetails(res.entry));
      return 0;
    }
    if (sub === "help" || sub === "--help") {
      out(JOURNAL_USAGE);
      return 0;
    }
    errOut(`Unknown journal command "${sub}".\n\n${JOURNAL_USAGE}`);
    return 1;
  } catch (err) {
    errOut(`✗ ${err.message}`);
    return 1;
  }
}


// ── setup / sensors commands ──

async function cmdSetup(flags, env, theme) {
  const r = await runSetupWizard({
    env,
    flags: {
      place: typeof flags.place === "string" ? flags.place : "",
      yes: Boolean(flags.yes),
      units: typeof flags.units === "string" ? flags.units : "",
      country: typeof flags.country === "string" ? flags.country : "",
      countryCode: typeof flags.countrycode === "string" ? flags.countrycode : typeof flags.countryCode === "string" ? flags.countryCode : "",
    },
  });
  if (r.ok) {
    if (flags.json) {
      out(JSON.stringify(r, null, 2));
    } else {
      out(`✓ Setup saved: ${r.place}${r.country ? " · " + r.country : ""}${r.countryCode ? " (" + r.countryCode + ")" : ""} · ${r.latitude},${r.longitude} · units ${r.units}`);
      if (flags.yes) out(dataSourcesSummary(r.countryCode, r.latitude, r.longitude));
    }
    return 0;
  }
  if (r.cancelled) return 0;
  errOut(`✗ ${r.error || "Setup failed"}`);
  return 1;
}

function parseFieldMap(spec) {
  const out = {};
  for (const pair of String(spec || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return out;
}

async function cmdSensors(flags, positional, env, theme) {
  const sub = positional[1] || "list";
  const json = Boolean(flags.json);
  if (sub === "presets") {
    const list = sensorPresets();
    if (json) out(JSON.stringify(list, null, 2));
    else {
      out("Sensor presets (all read-only, all zero-dependency):");
      for (const p of list) out(`  ${p.id}${p.env?.length ? "  [env: " + p.env.join(", ") + "]" : ""}${p.needsStation ? "  [needs --station ID]" : ""}\n      ${p.label}`);
    }
    return 0;
  }
  if (sub === "list") {
    const r = listSensors(env);
    if (json) out(JSON.stringify(r, null, 2));
    else out(formatSensors(r));
    return 0;
  }
  if (sub === "add") {
    const preset = positional[2] || flags.preset || "";
    const entityList = typeof flags.entities === "string" ? flags.entities.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const source = {
      name: flags.name || (preset ? `${preset.replace(/-/g, " ")}${flags.url ? " @ " + String(flags.url).replace(/^https?:\/\//, "").split("/")[0] : ""}` : ""),
      preset,
      url: flags.url,
      kind: flags.kind,
      stationId: flags.station,
      entities: entityList,
      fields: flags.fields ? parseFieldMap(flags.fields) : undefined,
      headers: flags.headers ? (() => { try { return JSON.parse(flags.headers); } catch { return undefined; } })() : undefined,
      method: flags.method,
      body: flags.body,
    };
    try {
      const r = addSensor(source, env);
      if (json) out(JSON.stringify(r, null, 2));
      else out(`✓ Added sensor "${r.source.name}" (${r.source.preset}). ${r.count} source${r.count === 1 ? "" : "s"} configured.\n  Test it: farm-harness sensors read "${r.source.name}"`);
      return 0;
    } catch (err) {
      errOut(`✗ ${err.message}`);
      return 1;
    }
  }
  if (sub === "remove" || sub === "rm") {
    const name = positional[2] || flags.name || "";
    if (!name) { errOut("Usage: farm-harness sensors remove <name>"); return 1; }
    try {
      const r = removeSensor(name, env);
      if (json) out(JSON.stringify(r, null, 2));
      else out(`✓ Removed sensor "${r.removed.name}". ${r.count} left.`);
      return 0;
    } catch (err) {
      errOut(`✗ ${err.message}`);
      return 1;
    }
  }
  if (sub === "read" || sub === "test") {
    const name = positional[2] || (typeof flags.name === "string" ? flags.name : "");
    const r = await readSensors({ name, all: !name, log: true, env });
    if (json) out(JSON.stringify(r, null, 2));
    else out(formatSensors(r));
    return r.ok ? 0 : 1;
  }
  if (sub === "log" || sub === "history") {
    const name = positional[2] || (typeof flags.name === "string" ? flags.name : "");
    const hours = Number(flags.hours) || 24;
    const r = sensorHistory({ name, hours }, env);
    if (json) out(JSON.stringify(r, null, 2));
    else out(formatSensorHistory(r));
    return 0;
  }
  errOut(`Unknown sensors command "${sub}". Try: presets | list | add | remove | read | log`);
  return 1;
}

// ── interactive launch ──

async function launchInteractive({ cfg, flags, theme, forcePlain = false }) {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  // First run: no saved place or coords -> run the location wizard before the TUI/REPL.
  if (interactive && !flags["no-setup"] && needsSetup(cfg)) {
    const r = await runSetupWizard({ env: process.env, flags: { yes: false } });
    if (r.ok) cfg = resolveConfig({ env: process.env, flags });
    else return 0;
  }
  let initialImages = [];
  const flagSpecs = [];
  for (const key of ["image", "img", "attach"]) {
    const v = flags[key];
    if (Array.isArray(v)) flagSpecs.push(...v);
    else if (typeof v === "string") flagSpecs.push(v);
  }
  if (flagSpecs.length) {
    const merged = mergeAttachments([], flagSpecs);
    initialImages = merged.attachments;
    for (const e of merged.errors) errOut(theme.red(`✗ ${e.error}`));
    if (initialImages.length) out(`📎 ${initialImages.length} photo${initialImages.length === 1 ? "" : "s"} ready: ${attachmentLabels(initialImages)}`);
  }
  if (interactive && !forcePlain && !flags.plain) {
    try {
      await runTui({ client: new LLMClient(cfg), cfg, initialImages });
      return 0;
    } catch (err) {
      errOut(theme.dim(`(full-screen TUI unavailable: ${err?.message || err}; using plain REPL)`));
    }
  }
  await runRepl({ client: new LLMClient(cfg), cfg, initialImages });
  return 0;
}

// ── main ──

async function main() {
  const argv = process.argv.slice(2);
  const { flags, positional } = parseFlags(argv);
  const env = process.env;
  const cfg = resolveConfig({ env, flags });
  const color = flags["no-color"] ? false : colorEnabled(process.stdout);
  const theme = createTheme({ color });

  if (flags.version) {
    out(VERSION);
    return 0;
  }

  const cmd = positional[0];
  if (cmd && !KNOWN_COMMANDS.has(cmd)) {
    // Bare prompt: farm-harness "what should I plant now?"
    const prompt = positional.join(" ").trim();
    if (!prompt) {
      out(USAGE);
      return 1;
    }
    return await runOnce(prompt, { cfg, flags, theme });
  }

  switch (cmd) {
    case "help":
      if (positional[1] === "journal") out(JOURNAL_USAGE);
      else if (positional[1] === "config") out(CONFIG_USAGE);
      else out(USAGE);
      return 0;
    case "version":
      out(VERSION);
      return 0;
    case "doctor":
      if (flags.help) { out("Usage: farm-harness doctor [--json]\nChecks Node, config, journal path, LLM endpoint, model, geocoding, forecast, zone and optional vision/CannaAI."); return 0; }
      return await cmdDoctor(cfg, flags, theme);
    case "tools":
      if (flags.help) { out("Usage: farm-harness tools [--search <term>] [--category <name>] [--json]"); return 0; }
      return cmdTools(cfg, flags, positional, theme);
    case "config":
      if (flags.help) { out(CONFIG_USAGE); return 0; }
      return cmdConfig(flags, positional, env, theme);
    case "journal":
      if (flags.help) { out(JOURNAL_USAGE); return 0; }
      return cmdJournal(flags, positional);
    case "setup":
      if (flags.help) { out("Usage: farm-harness setup [--place \"City, Country\"] [--units celsius|fahrenheit] [--yes] [--json]\nInteractive location wizard: resolves your place, shows which national data sources apply, sets units."); return 0; }
      return await cmdSetup(flags, env, theme);
    case "sensors":
      if (flags.help) { out("Usage: farm-harness sensors presets|list|add|remove|read|log [options]  (see farm-harness help)"); return 0; }
      return await cmdSensors(flags, positional, env, theme);
    case "exec": {
      const prompt = positional.slice(1).join(" ").trim();
      const hasFlagImages = ["image", "img", "attach"].some((k) => (Array.isArray(flags[k]) ? flags[k].length : Boolean(flags[k])));
      if (!prompt && !hasFlagImages) {
        errOut("exec needs a prompt: farm-harness exec [--json] [--image <path>] \"<prompt>\"");
        return 1;
      }
      return await runOnce(prompt, { cfg, flags, theme });
    }
    case "repl":
      return await launchInteractive({ cfg, flags, theme, forcePlain: Boolean(flags.plain) });
    case undefined: {
      if (flags.help) {
        out(USAGE);
        return 0;
      }
      if (flags.json && !process.stdin.isTTY) {
        errOut("json output is for exec/doctor/tools/journal/config — not the interactive prompt.");
        return 1;
      }
      return await launchInteractive({ cfg, flags, theme, forcePlain: Boolean(flags.plain) });
    }
    default:
      out(USAGE);
      return 1;
  }
}

main()
  .then((code) => {
    if (typeof code === "number") process.exitCode = code;
  })
  .catch((err) => {
    errOut(`✗ ${err?.message || String(err)}`);
    process.exit(1);
  });

export { USAGE, JOURNAL_USAGE, CONFIG_USAGE };
