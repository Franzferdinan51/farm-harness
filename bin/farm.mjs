#!/usr/bin/env node
// farm-harness — barebones CLI for the Farm Harness.
//   farm-harness "what should I plant near Huber Heights right now?"
//   farm-harness exec --json "diagnose my tomato leaves..."
//   farm-harness repl
//   farm-harness tools
//   farm-harness doctor
//   farm-harness journal list | farm-harness journal add --title "..." --type observation

import { createInterface } from "node:readline";
import { LLMClient, defaultConfig } from "../src/client.js";
import { runAgent } from "../src/agent.js";
import { buildToolRegistry } from "../src/tools.js";
import { journalPath, addEntry, listEntries, journalSummary } from "../src/journal-store.js";
import { geocode, weatherForecast, frostDates } from "../src/tools/weather.js";

const HELP = `farm-harness — AI harness for gardeners, homesteaders & farmers

Usage:
  farm-harness                       Launch the interactive TUI (terminal)
  farm-harness "<prompt>"            Ask once and print the answer
  farm-harness exec [--json] "<prompt>"
  farm-harness repl                  Interactive session (TUI on a terminal)
  farm-harness tools                 List the farm tools
  farm-harness doctor                Check model endpoint + live data sources
  farm-harness journal list [--type observation] [--plot "Bed 3"] [--limit 20]
  farm-harness journal summary
  farm-harness journal add --title "..." [--type observation] [--plot "Bed 3"] [--crop tomato] [--details "..."]

Environment:
  FARM_BASE_URL   OpenAI-compatible endpoint (default http://127.0.0.1:1234/v1, LM Studio)
  FARM_MODEL      Model id (default: auto-discover first loaded chat model)
  FARM_API_KEY    API key, if the endpoint needs one
  FARM_JOURNAL    Path to the local journal JSON (default ~/.farm-harness/journal.json)
  FARM_MAX_STEPS  Tool-step budget per question (default 8)
`;

import { parseFlags } from "../src/cli-flags.js";
import { runTui } from "../src/tui.js";

function makeClient() {
  const cfg = defaultConfig();
  return { client: new LLMClient(cfg), cfg };
}

/** Launch the TUI on a real terminal; fall back to the readline REPL when
 *  the terminal can't do raw mode (or when stdout is redirected). */
async function launchInteractive() {
  if (process.stdin.isTTY && process.stdout.isTTY) {
    try {
      const { client, cfg } = makeClient();
      await runTui({ client, cfg });
      return;
    } catch (err) {
      console.error(`TUI unavailable (${err.message}); falling back to plain REPL.`);
    }
  }
  await repl();
}

async function runOnce(prompt, { json = false, onEvent = null } = {}) {
  const { client, cfg } = makeClient();
  const result = await runAgent({
    client,
    prompt,
    maxSteps: cfg.maxSteps,
    onEvent: onEvent ?? ((ev) => {
      if (ev.type === "tool_call") console.error(`  [tool] ${ev.name}(${JSON.stringify(ev.args).slice(0, 120)})`);
    }),
  });
  if (json) {
    console.log(JSON.stringify({ answer: result.answer, model: client.model, steps: result.steps, toolCalls: result.toolCalls.map((t) => t.name) }, null, 2));
  } else {
    console.log(result.answer);
  }
  return result;
}

async function repl() {
  const { client, cfg } = makeClient();
  const model = await client.discoverModel().catch(() => null);
  console.log(`Farm Harness — model: ${model || "(will discover)"} · endpoint: ${cfg.baseUrl}`);
  console.log("Ask anything about gardening, homesteading, or farming. Type 'exit' to quit.\n");
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "farm> " });
  const history = [];
  rl.on("line", async (line) => {
    const prompt = line.trim();
    if (!prompt) return;
    if (["exit", "quit", ":q"].includes(prompt.toLowerCase())) {
      rl.close();
      return;
    }
    try {
      const result = await runAgent({
        client,
        prompt,
        history,
        maxSteps: cfg.maxSteps,
        onEvent: (ev) => {
          if (ev.type === "tool_call") console.error(`  [tool] ${ev.name}`);
        },
      });
      console.log(`\n${result.answer}\n`);
      history.push({ role: "user", content: prompt }, { role: "assistant", content: result.answer });
    } catch (err) {
      console.error(`Error: ${err.message}`);
    }
    rl.prompt();
  });
}

async function doctor() {
  const { client, cfg } = makeClient();
  console.log(`Farm Harness doctor — Node ${process.version}`);
  const checks = [];
  try {
    await client.ping();
    checks.push(["LLM endpoint reachable", cfg.baseUrl, true]);
  } catch (err) {
    checks.push(["LLM endpoint reachable", err.message, false]);
  }
  try {
    const model = await client.discoverModel();
    checks.push(["Model discovered", model, true]);
  } catch (err) {
    checks.push(["Model discovered", err.message, false]);
  }
  try {
    const g = await geocode("Huber Heights, Ohio");
    const first = g.results[0];
    checks.push(["Geocoding (Open-Meteo)", first ? `${first.name} ${first.latitude},${first.longitude}` : "no results", Boolean(first)]);
  } catch (err) {
    checks.push(["Geocoding (Open-Meteo)", err.message, false]);
  }
  try {
    const w = await weatherForecast(40.709145, -84.19532, { days: 3 });
    checks.push(["Weather forecast (Open-Meteo)", `current ${w.current?.temperature}${w.current?.unit}, ${w.daily.length} days`, true]);
  } catch (err) {
    checks.push(["Weather forecast (Open-Meteo)", err.message, false]);
  }
  try {
    const z = await frostDates(40.709145, -84.19532);
    checks.push(["Zone / frost dates (CropGraph)", z.zone ? `zone ${z.zone.zone}, season ${z.seasonDays}d` : z.warning || z.error, Boolean(z.zone)]);
  } catch (err) {
    checks.push(["Zone / frost dates (CropGraph)", err.message, false]);
  }
  const jp = journalPath();
  checks.push(["Journal path", jp, true]);
  let allOk = true;
  for (const [name, detail, ok] of checks) {
    console.log(`${ok ? "✓" : "✗"} ${name}: ${detail}`);
    if (!ok) allOk = false;
  }
  console.log(allOk ? "\nAll core checks passed." : "\nSome checks failed — see above.");
  return allOk ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const [cmd, ...rest] = argv;

  if (!cmd) {
    // Bare `farm-harness`: launch the TUI on a terminal; print help when piped.
    if (process.stdin.isTTY && process.stdout.isTTY) {
      await launchInteractive();
    } else {
      console.log(HELP);
    }
    return;
  }
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "tools") {
    for (const t of buildToolRegistry().list) console.log(`- ${t.name}: ${t.description}`);
    return;
  }
  if (cmd === "doctor") {
    process.exitCode = await doctor();
    return;
  }
  if (cmd === "repl") {
    await launchInteractive();
    return;
  }
  if (cmd === "exec") {
    const { flags, positional } = parseFlags(rest);
    const prompt = positional.join(" ").trim();
    if (!prompt) {
      console.error('Usage: farm-harness exec [--json] "<prompt>"');
      process.exitCode = 1;
      return;
    }
    await runOnce(prompt, { json: Boolean(flags.json) });
    return;
  }
  if (cmd === "journal") {
    const { flags, positional } = parseFlags(rest.slice(1));
    const sub = rest[0];
    const jp = journalPath();
    if (sub === "list") {
      console.log(JSON.stringify(listEntries(jp, { type: flags.type || "", plot: flags.plot || "", limit: Number(flags.limit || 20) }), null, 2));
    } else if (sub === "summary") {
      console.log(JSON.stringify(journalSummary(jp), null, 2));
    } else if (sub === "add") {
      if (!flags.title) {
        console.error('Usage: farm-harness journal add --title "..." [--type observation] [--plot "Bed 3"] [--crop tomato] [--details "..."]');
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(addEntry(jp, { title: flags.title, type: flags.type || "note", plot: flags.plot || "", crop: flags.crop || "", details: flags.details || "" }), null, 2));
    } else {
      console.error("Usage: farm-harness journal list|summary|add ...");
      process.exitCode = 1;
    }
    return;
  }
  // Bare prompt: farm-harness "question"
  await runOnce(argv.join(" ").trim());
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
