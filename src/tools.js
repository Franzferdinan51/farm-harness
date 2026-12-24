// Farm-only tool registry. Deliberately no shell, no file editing, no
// code execution, no browser. If a tool is not useful to a gardener,
// homesteader, or farmer, it does not belong here.

import { geocode, weatherForecast, weatherAlerts, frostDates } from "./tools/weather.js";
import { cropInfo, cropSearch, companions, plantingPlan } from "./tools/crops.js";
import { diagnosePlant } from "./tools/diagnose.js";
import {
  bedPlanner,
  fertilizerBlend,
  gddForecast,
  irrigationAdvice,
  convertValue,
} from "./tools/calc.js";
import { henFeed, animalRedFlags } from "./tools/homestead.js";
import { webFetch, webSearch } from "./tools/web.js";
import { journalPath, addEntry, listEntries, journalSummary } from "./journal-store.js";

const num = (description) => ({ type: "number", description });
const str = (description) => ({ type: "string", description });

export function buildToolRegistry(ctx = {}) {
  const jpath = ctx.journalPath || journalPath(ctx.env || process.env);
  const tools = [
    {
      name: "geocode",
      description: "Turn a place name (town, ZIP, address fragment) into latitude/longitude. Use before weather/zone/planting tools.",
      parameters: { type: "object", properties: { place: str("Place name, e.g. 'Huber Heights, Ohio' or '45424'") }, required: ["place"] },
      handler: (a) => geocode(a.place),
    },
    {
      name: "weather_forecast",
      description: "7-16 day forecast for a coordinate (Open-Meteo): current conditions, daily highs/lows, precipitation probability, ET0, and frost-risk days.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), days: num("Forecast days, 1-16 (default 7)"), units: { type: "string", enum: ["fahrenheit", "celsius"] } }, required: ["latitude", "longitude"] },
      handler: (a) => weatherForecast(a.latitude, a.longitude, { days: a.days ?? 7, units: a.units || "fahrenheit" }),
    },
    {
      name: "weather_alerts",
      description: "Active NWS watches/warnings/advisories for a US coordinate (frost, freeze, wind, flood, severe weather).",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => weatherAlerts(a.latitude, a.longitude),
    },
    {
      name: "frost_dates",
      description: "USDA hardiness zone, average last-spring / first-fall frost dates and growing-season length for a coordinate.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => frostDates(a.latitude, a.longitude),
    },
    {
      name: "crop_info",
      description: "Full record for one crop: season, days to harvest, planting windows relative to last frost, spacing, depth, germination temperature, sun/water needs, notes, companions.",
      parameters: { type: "object", properties: { crop: str("Crop name, e.g. 'tomato', 'kale', 'sweet corn'") }, required: ["crop"] },
      handler: (a) => cropInfo(a.crop),
    },
    {
      name: "crop_search",
      description: "Search crops by name or description (e.g. 'cold tolerant greens', 'sweet pepper').",
      parameters: { type: "object", properties: { query: str("Search text"), limit: num("Max results (default 8)") }, required: ["query"] },
      handler: (a) => cropSearch(a.query, { limit: a.limit ?? 8 }),
    },
    {
      name: "companions",
      description: "Good companions and antagonists for a crop, with the mechanism. Optionally check a specific pair.",
      parameters: { type: "object", properties: { crop: str("Crop name"), other: str("Optional second crop to check as a pair") }, required: ["crop"] },
      handler: (a) => companions(a.crop, a.other || ""),
    },
    {
      name: "planting_plan",
      description: "What to plant at a coordinate right now, based on zone, climate, frost dates and season (CropGraph).",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => plantingPlan(a.latitude, a.longitude),
    },
    {
      name: "diagnose_plant",
      description: "Match observed plant symptoms (yellowing, holes, spots, wilting...) against a symptom knowledge base. Returns ranked possibilities with organic-first first aid. Not a certainty — confirm visually.",
      parameters: {
        type: "object",
        properties: {
          crop: str("Crop name, if known"),
          symptoms: { type: "array", items: { type: "string" }, description: "Observed symptoms, e.g. ['yellow leaves', 'brown edges', 'wilting']" },
          leafAge: { type: "string", enum: ["young", "old", "both"], description: "Which leaves are affected" },
          pattern: str("Pattern, e.g. 'one side wilts', 'new leaves only', 'fruit bottom rot'"),
          notes: str("Anything else: recent weather, watering, fertilizing, transplant date"),
        },
        required: ["symptoms"],
      },
      handler: (a) => diagnosePlant(a),
    },
    {
      name: "bed_planner",
      description: "How many plants fit in a bed (length x width) for a crop or given spacing, and how many seeds to sow allowing for germination.",
      parameters: {
        type: "object",
        properties: {
          lengthFt: num("Bed length in feet"),
          widthFt: num("Bed width in feet"),
          crop: str("Crop name (spacing looked up automatically)"),
          spacingIn: num("Plant spacing in inches (overrides crop lookup)"),
          rowSpacingIn: num("Row spacing in inches (overrides crop lookup)"),
          germinationPct: num("Expected germination % (default 85)"),
        },
        required: ["lengthFt", "widthFt"],
      },
      handler: (a) => bedPlanner(a),
    },
    {
      name: "fertilizer_blend",
      description: "Work out a fertilizer blend: given a target N-P2O5-K2O percentage and products with known grades, return mix fractions. Use with label guidance.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "object", properties: { n: num("Target % N"), p: num("Target % P2O5"), k: num("Target % K2O") }, required: ["n", "p", "k"] },
          products: { type: "array", items: { type: "object", properties: { name: str("Product name"), n: num("% N"), p: num("% P2O5"), k: num("% K2O") } }, description: "Products with their grade, e.g. 10-10-10" },
        },
        required: ["target", "products"],
      },
      handler: (a) => fertilizerBlend(a.target, a.products),
    },
    {
      name: "gdd_forecast",
      description: "Project growing degree days from the 16-day forecast for a crop or base temperature, and estimate progress toward maturity.",
      parameters: {
        type: "object",
        properties: {
          latitude: num("Latitude"), longitude: num("Longitude"),
          crop: str("Crop name (uses its base temp and maturity GDD)"),
          baseF: num("Base temperature in Fahrenheit (default: crop's, or 50)"),
          days: num("Forecast days, 1-16 (default 16)"),
        },
        required: ["latitude", "longitude"],
      },
      handler: (a) => gddForecast(a.latitude, a.longitude, a),
    },
    {
      name: "irrigation_advice",
      description: "Estimate crop water need (ETc = ET0 x Kc) for the next days from the forecast, with soil-water depletion advice.",
      parameters: {
        type: "object",
        properties: {
          latitude: num("Latitude"), longitude: num("Longitude"),
          crop: str("Crop name (optional)"),
          growthStage: { type: "string", enum: ["initial", "development", "mid", "late"] },
          soil: { type: "string", enum: ["sand", "loam", "clay"] },
          days: num("Forecast days, 1-16 (default 7)"),
        },
        required: ["latitude", "longitude"],
      },
      handler: (a) => irrigationAdvice(a.latitude, a.longitude, a),
    },
    {
      name: "convert",
      description: "Convert between units: temperature (F/C/K), length (ft/in/yd/m/cm/mm), weight (lb/kg/oz/g), area (sqft/acre/sqm), volume (gal/qt/pt/cup/L/ml).",
      parameters: {
        type: "object",
        properties: { value: num("Value to convert"), from: str("Source unit"), to: str("Target unit") },
        required: ["value", "from", "to"],
      },
      handler: (a) => convertValue(a.value, a.from, a.to),
    },
    {
      name: "hen_feed",
      description: "Laying-hen feed and egg estimates: expected eggs per day from age-based lay rate, feed per day/week, and water.",
      parameters: {
        type: "object",
        properties: {
          hens: num("Number of hens"),
          ageWeeks: num("Age in weeks (default 26)"),
          laying: { type: "boolean", description: "True if hens are laying (default true)" },
        },
        required: ["hens"],
      },
      handler: (a) => henFeed(a),
    },
    {
      name: "animal_red_flags",
      description: "Triage animal symptoms against a red-flag checklist (breathing trouble, not eating, egg-binding, injuries...). Advice is to see a vet — not a diagnosis.",
      parameters: {
        type: "object",
        properties: {
          species: str("Animal, e.g. 'chicken', 'goat', 'cow'"),
          symptoms: { type: "array", items: { type: "string" }, description: "Observed symptoms" },
        },
        required: ["symptoms"],
      },
      handler: (a) => animalRedFlags(a),
    },
    {
      name: "journal_add",
      description: "Record an entry in the local farm journal: a planting, observation, task, harvest, or note for a plot/bed.",
      parameters: {
        type: "object",
        properties: {
          title: str("Short title, e.g. 'Sowed carrots in Bed 3'"),
          type: { type: "string", enum: ["planting", "observation", "task", "harvest", "note"] },
          plot: str("Plot/bed name"),
          crop: str("Crop, if any"),
          date: str("Date YYYY-MM-DD (default: today)"),
          details: str("Details"),
        },
        required: ["title"],
      },
      handler: (a) => addEntry(jpath, a),
    },
    {
      name: "journal_list",
      description: "List recent entries from the local farm journal, optionally filtered by type or plot.",
      parameters: {
        type: "object",
        properties: { type: str("Filter by entry type"), plot: str("Filter by plot"), limit: num("Max entries (default 20)") },
      },
      handler: (a) => listEntries(jpath, a),
    },
    {
      name: "journal_summary",
      description: "Summary of the local farm journal: total entries, breakdown by type and plot, and the most recent entries.",
      parameters: { type: "object", properties: {} },
      handler: () => journalSummary(jpath),
    },
    {
      name: "web_fetch",
      description: "Fetch a web page and return its text (extension pages, seed catalogs, weather pages). Use a URL you already know.",
      parameters: { type: "object", properties: { url: str("http(s) URL") }, required: ["url"] },
      handler: (a) => webFetch(a.url),
    },
    {
      name: "web_search",
      description: "Search the web for a query and return result titles/URLs. Best-effort; use web_fetch on a result to read it.",
      parameters: { type: "object", properties: { query: str("Search query") }, required: ["query"] },
      handler: (a) => webSearch(a.query),
    },
  ];

  return {
    list: tools,
    definitions: () =>
      tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
    async call(name, args = {}) {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`Unknown tool: ${name}`);
      return await tool.handler(args);
    },
  };
}
