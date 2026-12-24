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
import { formatWeather, formatAlerts, formatFrost, formatSoil, formatMoon, formatJournalSummary, formatTools, formatDoctor, formatSensors, formatSensorHistory } from "./format.js";
import { runDoctor } from "./doctor.js";
import { formatSessionUsage } from "./usage.js";
import { setConfigValue, unsetConfigValue } from "./config.js";
import { listSensors, readSensors, sensorHistory } from "./tools/sensors.js";
import { dataSourcesSummary, normalizeCountryCode } from "./region.js";
import { VERSION } from "./version.js";
import { splitPathArgs } from "./images.js";
import { copyTextToClipboard } from "./clipboard.js";
import { writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function requirePlace(name, args, cfg) {
  const place = (args || "").trim() || (cfg.place || "").trim();
  if (!place) {
    throw new Error(`No place given and no default place saved. Use /${name} <place>, or run \`farm-harness setup\` (or /place set <place>) to save your location.`);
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
    name: "alerts", args: "<place>", description: "Official weather alerts (US NWS · Canada ECCC · Europe Meteoalarm)",
    run: async (args, ctx) => {
      const explicit = (args || "").trim();
      const place = requirePlace("alerts", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const cc = explicit ? hit.countryCode || "" : ctx.cfg.countryCode || hit.countryCode || "";
      const a = await weatherAlerts(hit.latitude, hit.longitude, { countryCode: cc });
      ctx.say("system", formatAlerts(a, label));
    },
  },
  {
    name: "frost", args: "<place>", description: "Hardiness zone + frost dates (USDA/CropGraph in the US, computed ERA5 normals elsewhere)",
    run: async (args, ctx) => {
      const explicit = (args || "").trim();
      const place = requirePlace("frost", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const cc = explicit ? hit.countryCode || "" : ctx.cfg.countryCode || hit.countryCode || "";
      const z = await frostDates(hit.latitude, hit.longitude, { countryCode: cc });
      ctx.say("system", formatFrost(z, label));
    },
  },
  {
    name: "soil", args: "<place>", description: "Soil profile (SSURGO in the US, SoilGrids worldwide elsewhere)",
    run: async (args, ctx) => {
      const explicit = (args || "").trim();
      const place = requirePlace("soil", args, ctx.cfg);
      const { hit, label } = await firstPlace(place);
      const cc = explicit ? hit.countryCode || "" : ctx.cfg.countryCode || hit.countryCode || "";
      const s = await soilProfile(hit.latitude, hit.longitude, { countryCode: cc });
      ctx.say("system", formatSoil(s, label));
    },
  },
  {
    name: "sensors", args: "", description: "List configured sensor sources (weather station, Home Assistant, Ecowitt, DIY probe…)",
    run: async (_a, ctx) => {
      const r = listSensors();
      ctx.say("system", formatSensors(r) + `\n\nAdd one: farm-harness sensors add <preset> --name <name> --url <url>  (presets: ${["ecowitt", "home-assistant", "ambient-weather", "weather-underground", "shelly", "tasmota", "generic"].join(", ")})`);
    },
  },
  {
    name: "read", args: "[sensor name]", description: "Read current sensor measurements (+ derived VPD/DLI and warnings) and log them",
    run: async (args, ctx) => {
      const name = (args || "").trim();
      const r = await readSensors({ name, all: !name, log: true });
      ctx.say("system", formatSensors(r));
    },
  },
  {
    name: "senslog", args: "[sensor name] [hours]", description: "Sensor trend summary from the local reading log (default: last 24 h)",
    run: async (args, ctx) => {
      const parts = (args || "").trim().split(/\s+/).filter(Boolean);
      let hours = 24;
      let name = "";
      for (const p of parts) {
        if (/^\d+$/.test(p)) hours = Number(p);
        else name = [name, p].filter(Boolean).join(" ");
      }
      ctx.say("system", formatSensorHistory(sensorHistory({ name, hours })));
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
    name: "place", args: "[set <place> | clear] | setup", description: "Show or change your saved location (country drives which national data sources are used)",
    run: async (args, ctx) => {
      const a = (args || "").trim();
      const show = () => {
        const c = ctx.cfg;
        const loc = c.place || "(not set)";
        const bits = [`place: ${loc}`];
        if (c.countryCode) bits.push(`country: ${c.country || c.countryCode} (${c.countryCode})`);
        if (c.latitude != null && c.longitude != null) bits.push(`coords: ${c.latitude}, ${c.longitude}`);
        bits.push(`units: ${c.units}${c.unitsSource === "country-default" ? " (country default for " + (c.countryCode || "unknown") + ")" : ""}`);
        let text = bits.join("\n");
        if (c.countryCode || c.latitude != null) text += `\n\nData sources:\n${dataSourcesSummary(c.countryCode, c.latitude, c.longitude).replace(/^/gm, "  ")}`;
        text += "\n\nChange: /place set <place> (geocodes and saves country/coords)  ·  full wizard: farm-harness setup";
        return text;
      };
      if (!a) {
        ctx.say("system", show());
        return;
      }
      if (/^clear$/i.test(a)) {
        for (const k of ["place", "country", "countryCode", "latitude", "longitude", "timezone"]) unsetConfigValue(k);
        Object.assign(ctx.cfg, { place: "", country: "", countryCode: "", latitude: null, longitude: null, timezone: "", hemisphere: null });
        ctx.say("system", "Saved location cleared.");
        return;
      }
      if (/^setup$/i.test(a)) {
        ctx.say("system", "Run the full setup wizard from your shell (asks place, shows country data sources, sets units):\n  farm-harness setup\nThen restart Farm Harness. /place set <place> also works inside the app.");
        return;
      }
      const value = a.replace(/^set\s+/i, "").trim();
      if (!value) throw new Error("Usage: /place set <place>");
      let saved = `Default place saved: ${value}`;
      try {
        const g = await geocode(value, { count: 1 });
        const hit = g.results?.[0];
        if (hit) {
          const label = [hit.name, hit.admin1 || hit.country].filter(Boolean).join(", ");
          const cc = normalizeCountryCode(hit.countryCode || hit.country_code);
          setConfigValue("place", label);
          setConfigValue("country", hit.country || "");
          setConfigValue("countryCode", cc);
          setConfigValue("latitude", hit.latitude);
          setConfigValue("longitude", hit.longitude);
          setConfigValue("timezone", hit.timezone || "");
          Object.assign(ctx.cfg, {
            place: label,
            country: hit.country || "",
            countryCode: cc,
            latitude: hit.latitude,
            longitude: hit.longitude,
            timezone: hit.timezone || "",
            hemisphere: hit.latitude < 0 ? "south" : "north",
          });
          saved =
            `Default place saved: ${label}` +
            (hit.country ? ` — ${hit.country}${cc ? " (" + cc + ")" : ""}` : "") +
            `\nData sources:\n${dataSourcesSummary(cc, hit.latitude, hit.longitude).replace(/^/gm, "  ")}` +
            (ctx.cfg.unitsSource === "country-default" ? `\nUnits follow the country default (${ctx.cfg.units}); change with /place setup or farm-harness config set units celsius|fahrenheit.` : "");
        } else {
          setConfigValue("place", value);
          ctx.cfg.place = value;
          saved += "\n(couldn't geocode it, so no country/coords saved — try 'City, Country' or run farm-harness setup)";
        }
      } catch {
        setConfigValue("place", value);
        ctx.cfg.place = value;
        saved += "\n(offline: saved the name only; country/coords not updated)";
      }
      ctx.say("system", saved);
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
    name: "image", aliases: ["img", "attach"], args: "<path>… | clear",
    description: "Attach photo(s) to your next message (or type @path, drag a file in, or use --image on the CLI)",
    run: async (args, ctx) => {
      if (typeof ctx.attachImages !== "function" || typeof ctx.pendingAttachments !== "function") {
        ctx.say("system", "Image attachment is not available in this mode.");
        return;
      }
      const a = String(args || "").trim();
      if (!a) {
        const pending = ctx.pendingAttachments();
        ctx.say(
          "system",
          pending.length
            ? `Pending photo${pending.length === 1 ? "" : "s"} for your next message:\n${pending.map((p) => "  " + p.label).join("\n")}\n\nAsk your question to send ${pending.length === 1 ? "it" : "them"}; /image clear to drop.`
            : "No photos attached.\n  /image <path>   attach a photo (or type @path in your message, or drag a file into the window)\n  /paste          grab an image from the clipboard\n  Limits: 4 per message · 10 MB each · .jpg .png .webp .gif .bmp",
        );
        return;
      }
      if (/^(clear|none|off)$/i.test(a)) {
        ctx.clearAttachments();
        ctx.say("system", "Cleared attached photo(s).");
        return;
      }
      const specs = splitPathArgs(a.replace(/^attach\s+/i, ""));
      const res = ctx.attachImages(specs);
      for (const e of res.errors || []) ctx.say("error", e.error || `${e.spec}: could not attach`);
      if (res.added?.length) {
        ctx.say("system", `Attached: ${res.added.join("   ")}\nAsk your question — it goes with the photo${res.added.length === 1 ? "" : "s"} on your next message.`);
      } else if (!(res.errors || []).length) {
        ctx.say("system", "Nothing attached — no image path given (or it was already attached).");
      }
    },
  },
  {
    name: "paste", args: "", description: "Grab an image from the system clipboard and attach it to your next message",
    run: async (_args, ctx) => {
      if (typeof ctx.pasteImage !== "function") {
        ctx.say("system", "Clipboard paste is not available in this mode.");
        return;
      }
      const res = await ctx.pasteImage();
      if (!res?.ok) {
        ctx.say("error", res?.error || "No image on the clipboard.");
        return;
      }
      ctx.say("system", `Attached from clipboard: ${res.label}\nAsk your question to send it with the photo.`);
    },
  },
  {
    name: "copy", args: "", description: "Copy the last answer to the system clipboard (backup in ~/.farm-harness/last-copy.txt)",
    run: async (_args, ctx) => {
      const text = typeof ctx.lastAnswer === "function" ? ctx.lastAnswer() : "";
      if (!text) {
        ctx.say("error", "No answer to copy yet.");
        return;
      }
      const backup = join(homedir(), ".farm-harness", "last-copy.txt");
      try {
        mkdirSync(join(homedir(), ".farm-harness"), { recursive: true });
        writeFileSync(backup, text);
      } catch {
        /* non-fatal */
      }
      const r = copyTextToClipboard(text);
      if (r.ok) ctx.say("system", `Copied ${text.length} chars to the clipboard (${r.method}). Backup: ${backup}`);
      else ctx.say("error", `Clipboard unavailable: ${r.error || "unknown error"}. Saved to ${backup} instead.`);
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
