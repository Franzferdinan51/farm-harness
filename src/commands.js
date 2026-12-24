// Slash commands shared by the TUI and the plain REPL. Commands call farm
// tools directly (no model round-trip) and print formatted results through
// ctx.say(kind, text). `ctx` supplies the host's state callbacks:
//   client, cfg, model, journalPath
//   say(kind, text)   kind: "system" | "error"
//   clear(), newSession(), exit(), retry(), saveTranscript()
//   setModel(id), usage(), history()

import { geocode, weatherForecast, weatherAlerts, frostDates } from "./tools/weather.js";
import { soilProfile } from "./tools/soil.js";
import { moonPhase } from "./tools/almanac.js";
import { journalPath, addEntry, listEntries, journalSummary } from "./journal-store.js";
import { buildToolRegistry } from "./tools.js";
import { formatWeather, formatAlerts, formatFrost, formatSoil, formatMoon, formatJournalSummary, formatTools, formatDoctor } from "./format.js";
import { runDoctor } from "./doctor.js";
import { formatSessionUsage } from "./usage.js";
import { setConfigValue, unsetConfigValue } from "./config.js";
import { VERSION } from "./version.js";

function requirePlace(name, args, cfg) {
  const place = (args || "").trim() || (cfg.place || "").trim();
  if (!place) {
    throw new Error(`No place given and no default place saved. Use /${name} <place>, or save one with: /place set Huber Heights, OH`);
  }
  return place;
}

async function firstPlace(place) {
  const g = await geocode(place);
  const hit = g.results?.[0];
  if (!hit) throw new Error(`No place found for "${place}"`);
  const label = [hit.name, hit.admin1 || hit.country].filter(Boolean).join(", ");
  return { hit, label };
}

export const SLASH_COMMANDS = [
  {
    name: "help", aliases: ["?"], args: "", description: "Show this command list",
    run: async (_a, ctx) => ctx.say("system", helpText()),
  },
  {
    name: "weather", args: "<place>", description: "Forecast for a place (Open-Meteo); uses the default place if saved",
    run: async (args, ctx) => {
      const place = requirePlace("weather", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const w = await weatherForecast(hit.latitude, hit.longitude, { days: 5, units: ctx.cfg.units || "fahrenheit" });
      ctx.say("system", formatWeather(w, label));
    },
  },
  {
    name: "alerts", args: "<place>", description: "Active NWS watches/warnings/advisories",
    run: async (args, ctx) => {
      const place = requirePlace("alerts", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const a = await weatherAlerts(hit.latitude, hit.longitude);
      ctx.say("system", formatAlerts(a, label));
    },
  },
  {
    name: "frost", args: "<place>", description: "Hardiness zone + frost dates",
    run: async (args, ctx) => {
      const place = requirePlace("frost", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const z = await frostDates(hit.latitude, hit.longitude);
      ctx.say("system", formatFrost(z, label));
    },
  },
  {
    name: "soil", args: "<place>", description: "SSURGO soil profile",
    run: async (args, ctx) => {
      const place = requirePlace("soil", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const s = await soilProfile(hit.latitude, hit.longitude);
      ctx.say("system", formatSoil(s, label));
    },
  },
  {
    name: "moon", args: "[YYYY-MM-DD]", description: "Moon phase (offline, astronomical)",
    run: async (args, ctx) => ctx.say("system", formatMoon(moonPhase(args || null))),
  },
  {
    name: "journal", args: "[add <title>]", description: "Journal summary + recent entries, or log a quick note: /journal add <title>",
    run: async (args, ctx) => {
      const jp = ctx.journalPath || journalPath();
      const m = String(args || "").match(/^add\s+(.+)$/i);
      if (m) {
        const rec = addEntry(jp, { title: m[1].trim(), type: "note" });
        ctx.say("system", `Logged to journal: ${rec.date} [${rec.type}] ${rec.title}\nid: ${rec.id}`);
        return;
      }
      const summary = journalSummary(jp);
      const recent = listEntries(jp, { limit: 8 });
      ctx.say("system", formatJournalSummary(summary, recent.entries));
    },
  },
  {
    name: "tools", args: "[search]", description: "List the farm tools (grouped), or filter by name/description",
    run: async (args, ctx) => {
      const registry = buildToolRegistry({ config: ctx.cfg });
      ctx.say("system", formatTools(registry.list, { search: (args || "").trim() }));
    },
  },
  {
    name: "doctor", args: "", description: "Check model endpoint, config, journal and live data sources",
    run: async (_a, ctx) => {
      const result = await runDoctor(ctx.cfg, ctx.client);
      ctx.say(result.ok ? "system" : "error", formatDoctor(result));
    },
  },
  {
    name: "model", args: "[id]", description: "Show model + endpoint and available models, or switch the session model: /model <id>",
    run: async (args, ctx) => {
      const id = (args || "").trim();
      if (id) {
        await ctx.setModel(id);
        const note = ctx.cfg.model === id ? " (saved in config)" : " (this session only — save with: farm-harness config set model <id>)";
        ctx.say("system", `Model switched to ${id}${note}`);
        return;
      }
      const lines = [`model: ${ctx.model || "(auto-discover)"}`, `endpoint: ${ctx.cfg.baseUrl}`];
      try {
        const models = await ctx.client.listModels();
        if (models.length) {
          lines.push("", "Available models:");
          for (const m of models) {
            const mark = m.state === "loaded" ? "●" : "○";
            lines.push(`  ${mark} ${m.id}${m.vision ? "  [vision]" : ""}${m.type ? `  (${m.type})` : ""}`);
          }
          lines.push("", "● loaded · ○ available. Switch with /model <id>");
        }
      } catch (err) {
        lines.push(`(could not list models: ${err.message})`);
      }
      ctx.say("system", lines.join("\n"));
    },
  },
  {
    name: "usage", args: "", description: "Session token usage, turns and tool calls",
    run: async (_a, ctx) => {
      const u = ctx.usage();
      ctx.say("system", formatSessionUsage(u));
    },
  },
  {
    name: "place", args: "[set <place> | clear]", description: "Show or save the default place used by /weather, /alerts, /frost, /soil",
    run: async (args, ctx) => {
      const a = (args || "").trim();
      if (!a) {
        ctx.say("system", `default place: ${ctx.cfg.place || "(not set)"}\nSet it with: /place set Huber Heights, OH`);
        return;
      }
      if (/^clear$/i.test(a)) {
        unsetConfigValue("place");
        ctx.cfg.place = "";
        ctx.say("system", "Default place cleared.");
        return;
      }
      const value = a.replace(/^set\s+/i, "").trim();
      if (!value) throw new Error("Usage: /place set <place>");
      setConfigValue("place", value);
      ctx.cfg.place = value;
      ctx.say("system", `Default place saved: ${value}`);
    },
  },
  {
    name: "history", args: "", description: "Show your recent prompts from this session",
    run: async (_a, ctx) => {
      const h = ctx.history ? ctx.history() : [];
      if (!h.length) {
        ctx.say("system", "No prompts yet this session.");
        return;
      }
      ctx.say("system", h.map((p, i) => `${String(i + 1).padStart(2)}  ${p}`).join("\n"));
    },
  },
  {
    name: "retry", args: "", description: "Re-ask the last prompt",
    run: async (_a, ctx) => {
      if (!ctx.retry) {
        ctx.say("error", "/retry is not available here.");
        return;
      }
      await ctx.retry();
    },
  },
  {
    name: "save", args: "", description: "Save the transcript to ~/.farm-harness/transcripts/",
    run: async (_a, ctx) => {
      if (!ctx.saveTranscript) {
        ctx.say("error", "/save is not available here.");
        return;
      }
      const path = ctx.saveTranscript();
      ctx.say("system", path ? `Transcript saved to ${path}` : "Nothing to save yet.");
    },
  },
  {
    name: "new", args: "", description: "Start a fresh conversation (clears context and transcript)",
    run: async (_a, ctx) => {
      ctx.newSession();
      ctx.say("system", "New conversation started — context and transcript cleared.");
    },
  },
  {
    name: "clear", args: "", description: "Clear the transcript (keeps conversation context)",
    run: async (_a, ctx) => {
      ctx.clear();
    },
  },
  {
    name: "about", args: "", description: "Version, credits and links",
    run: async (_a, ctx) => {
      const tools = buildToolRegistry({ config: ctx.cfg }).list.length;
      ctx.say(
        "system",
        [
          `Farm Harness v${VERSION} — a barebones AI harness for gardeners, homesteaders and farmers.`,
          `${tools} farm tools · zero dependencies · local-first (LM Studio default).`,
          "Original idea and inspiration: @RightSideOfAI and @AlexFromAtomic.",
          "github.com/Franzferdinan51/farm-harness · MIT license",
        ].join("\n"),
      );
    },
  },
  {
    name: "exit", aliases: ["quit", "q"], args: "", description: "Leave the TUI",
    run: async (_a, ctx) => ctx.exit(),
  },
];

export function resolveSlashCommand(name) {
  const n = String(name || "").toLowerCase();
  return SLASH_COMMANDS.find((c) => c.name === n || (c.aliases || []).includes(n)) || null;
}

/** "/weather Huber Heights, Ohio" -> { name: "weather", args: "Huber Heights, Ohio" }; non-slash -> null. */
export function parseSlashCommand(line) {
  const m = String(line ?? "").trim().match(/^\/(\S+)(?:\s+(.*))?$/);
  if (!m) return null;
  return { name: m[1].toLowerCase(), args: (m[2] || "").trim() };
}

/** Names for Tab completion of the first word (prefix without the slash). */
export function commandCompletions(prefix = "") {
  const p = String(prefix || "").toLowerCase();
  const names = [];
  for (const c of SLASH_COMMANDS) {
    if (c.name.startsWith(p)) names.push(c.name);
    for (const a of c.aliases || []) if (a.startsWith(p)) names.push(a);
  }
  return [...new Set(names)].sort();
}

export function helpText() {
  const width = 22;
  const lines = ["Commands:"];
  for (const c of SLASH_COMMANDS) {
    const left = `  /${c.name}${c.args ? " " + c.args : ""}`;
    const pad = Math.max(1, width - left.length);
    lines.push(`${left}${" ".repeat(pad)}${c.description}`);
  }
  lines.push(
    "",
    "Keys: Enter send · Ctrl+J newline · ↑/↓ history · ←/→ edit · Tab complete  ·  PgUp/PgDn or mouse wheel scroll",
    "      Ctrl+C cancel a running answer (again on an empty prompt exits) · Ctrl+L clear · Ctrl+U/Ctrl+K/Ctrl+W edit",
    "Anything else is sent to the model as a question.",
  );
  return lines.join("\n");
}

/**
 * Execute a slash command against ctx. Returns a promise resolving to
 * { ok: true } or { ok: false, error } — callers show the error themselves
 * only if they need to; a failed command is reported through ctx.say("error").
 */
export async function runSlashCommand(slash, ctx) {
  const cmd = resolveSlashCommand(slash.name);
  if (!cmd) {
    ctx.say("error", `Unknown command /${slash.name}. Try /help.`);
    return { ok: false, error: `Unknown command /${slash.name}` };
  }
  try {
    await cmd.run(slash.args || "", ctx);
    return { ok: true };
  } catch (err) {
    ctx.say("error", `/${cmd.name}: ${err?.message || String(err)}`);
    return { ok: false, error: err?.message || String(err) };
  }
}
