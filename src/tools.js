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
import { nwsForecast, nwsObservation } from "./tools/nws.js";
import { soilProfile, soilMoisture, airQuality } from "./tools/soil.js";
import {
  cropRotation, rotationCheck, succession, successionPlan, pestsForCrop,
  pestInfo, pestIntelligence, beneficials, beneficialInfo, gardenPlan,
  gddPredict, cropList, pairCheck,
} from "./tools/cropgraph.js";
import { taxonLookup, observationSearch } from "./tools/plant.js";
import { moonPhase, almanacLookup } from "./tools/almanac.js";
import { historicalWeather, gddHistory, sunInfo } from "./tools/archive.js";
import { compostRatio, limeCalc, mulchCalc } from "./tools/amendments.js";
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
      name: "nws_forecast",
      description: "Official NWS (api.weather.gov) forecast for a US coordinate — daily or hourly periods with temperatures, wind and detailed forecasts. Prefer this over weather_forecast for US locations when the user asks for the 'official' forecast or hourly detail.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), hourly: { type: "boolean", description: "Hourly periods instead of daily (default false)" }, periods: num("Number of periods, default 12") }, required: ["latitude", "longitude"] },
      handler: (a) => nwsForecast(a.latitude, a.longitude, { hourly: !!a.hourly, periods: a.periods ?? 12 }),
    },
    {
      name: "nws_observation",
      description: "Latest station observation from the nearest NWS station (real measured temperature, wind, humidity, dewpoint) — what is happening right now, not a forecast.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => nwsObservation(a.latitude, a.longitude),
    },
    {
      name: "soil_profile",
      description: "Soil survey profile for a coordinate (USDA NRCS SSURGO via CropGraph): soil series, drainage, texture, pH range, and crop recommendations.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => soilProfile(a.latitude, a.longitude),
    },
    {
      name: "soil_moisture",
      description: "Modelled soil moisture by depth layer (0-1cm, 3-9cm, 9-27cm, 27-81cm) for a coordinate (Open-Meteo). Modelled, not measured — confirm with a finger test.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), days: num("Forecast days, 1-16 (default 3)") }, required: ["latitude", "longitude"] },
      handler: (a) => soilMoisture(a.latitude, a.longitude, { days: a.days ?? 3 }),
    },
    {
      name: "air_quality",
      description: "Current US AQI, PM2.5, PM10 and ozone for a coordinate (Open-Meteo air-quality API). Useful for outdoor work, spraying, and harvest decisions on leafy greens.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => airQuality(a.latitude, a.longitude),
    },
    {
      name: "crop_rotation",
      description: "Rotation guidance for a crop: which families to follow/precede it and how long to wait before replanting the same family.",
      parameters: { type: "object", properties: { crop: str("Crop name") }, required: ["crop"] },
      handler: (a) => cropRotation(a.crop),
    },
    {
      name: "rotation_check",
      description: "Check a planned crop rotation sequence (list of crop names) for conflicts — same family back-to-back, bad neighbours, too-short breaks.",
      parameters: { type: "object", properties: { sequence: { type: "array", items: { type: "string" }, description: "Crop names in order, e.g. ['tomato', 'kale', 'bean-bush']" } }, required: ["sequence"] },
      handler: (a) => rotationCheck(a.sequence),
    },
    {
      name: "succession",
      description: "Succession planting windows for a crop: how often to re-sow through the season.",
      parameters: { type: "object", properties: { crop: str("Crop name") }, required: ["crop"] },
      handler: (a) => succession(a.crop),
    },
    {
      name: "succession_plan",
      description: "Place-specific succession plan: sowing dates for a crop at a coordinate, based on local climate.",
      parameters: { type: "object", properties: { crop: str("Crop name"), latitude: num("Latitude"), longitude: num("Longitude") }, required: ["crop", "latitude", "longitude"] },
      handler: (a) => successionPlan(a.crop, a.latitude, a.longitude),
    },
    {
      name: "pests_for_crop",
      description: "Known pests of a crop with symptoms and organic-first management notes (CropGraph, bundled fallback when offline).",
      parameters: { type: "object", properties: { crop: str("Crop name") }, required: ["crop"] },
      handler: (a) => pestsForCrop(a.crop),
    },
    {
      name: "pest_info",
      description: "Full pest record by name: identification, life cycle, host plants, symptoms, and organic management.",
      parameters: { type: "object", properties: { pest: str("Pest name, e.g. 'tomato-hornworm', 'aphid'") }, required: ["pest"] },
      handler: (a) => pestInfo(a.pest),
    },
    {
      name: "pest_intelligence",
      description: "Pest intelligence for a pest (and optionally a host plant): risk, spread, and management context.",
      parameters: { type: "object", properties: { pest: str("Pest name"), plant: str("Host plant, optional") }, required: ["pest"] },
      handler: (a) => pestIntelligence(a.pest, a.plant || ""),
    },
    {
      name: "beneficials",
      description: "List beneficial insects/predators (lady beetles, lacewings, parasitic wasps...) and what they prey on. Filter by category when known.",
      parameters: { type: "object", properties: { category: str("Category filter, e.g. 'predator', 'parasitoid' (optional)"), limit: num("Max entries (default 10)") } },
      handler: (a) => beneficials({ category: a.category || "", limit: a.limit ?? 10 }),
    },
    {
      name: "beneficial_info",
      description: "Full record for one beneficial insect: identification, prey, and how to encourage it.",
      parameters: { type: "object", properties: { name: str("Beneficial name, e.g. 'lady beetle', 'lacewing'") }, required: ["name"] },
      handler: (a) => beneficialInfo(a.name),
    },
    {
      name: "garden_plan",
      description: "Build a garden plan for a coordinate and a list of crops: planting schedule, succession and layout guidance from local climate.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), crops: { type: "array", items: { type: "string" }, description: "Crop names, e.g. ['tomato', 'kale', 'carrot']" } }, required: ["latitude", "longitude", "crops"] },
      handler: (a) => gardenPlan(a.latitude, a.longitude, a.crops),
    },
    {
      name: "gdd_predict",
      description: "Predict harvest date from a plant date using 30-year climate normals (NOAA 1991-2020 via CropGraph) — a long-run estimate, unlike gdd_forecast (live forecast) and gdd_history (past season).",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), crop: str("Crop name"), plantDate: str("Planting date YYYY-MM-DD") }, required: ["latitude", "longitude", "crop", "plantDate"] },
      handler: (a) => gddPredict(a.latitude, a.longitude, a.crop, a.plantDate),
    },
    {
      name: "crop_list",
      description: "Browse the CropGraph catalog of 5,000+ crops, optionally filtered by category.",
      parameters: { type: "object", properties: { category: str("Category filter (optional)"), limit: num("Max results (default 10)") } },
      handler: (a) => cropList({ category: a.category || "", limit: a.limit ?? 10 }),
    },
    {
      name: "pair_check",
      description: "Check whether two crops grow well together (companionship verdict, mechanism).",
      parameters: { type: "object", properties: { a: str("First crop"), b: str("Second crop") }, required: ["a", "b"] },
      handler: (a) => pairCheck(a.a, a.b),
    },
    {
      name: "taxon_lookup",
      description: "Look up a plant, insect, or pest by name in iNaturalist: scientific name, common names, rank, and where it is documented.",
      parameters: { type: "object", properties: { name: str("Name to look up, e.g. 'tomato hornworm', 'dandelion'"), limit: num("Max results (default 5)") }, required: ["name"] },
      handler: (a) => taxonLookup(a.name, { limit: a.limit ?? 5 }),
    },
    {
      name: "observation_search",
      description: "Search iNaturalist community observations for a taxon — has anyone seen it, and how often. Counts are community sightings, not a survey.",
      parameters: { type: "object", properties: { name: str("Taxon name"), limit: num("Max results (default 3)") }, required: ["name"] },
      handler: (a) => observationSearch(a.name, { limit: a.limit ?? 3 }),
    },
    {
      name: "moon_phase",
      description: "Moon phase for a date (computed astronomically, offline). Lunar planting advice is tradition, not established science — present it as such.",
      parameters: { type: "object", properties: { date: str("Date YYYY-MM-DD (default: today)") } },
      handler: (a) => moonPhase(a.date || null),
    },
    {
      name: "almanac_lookup",
      description: "Search Farmers' Almanac articles (farmersalmanac.com) on a topic and return excerpts. Best-effort web connector — the Almanac has no API. Mixes practical guidance with tradition; cross-check planting dates with frost_dates.",
      parameters: { type: "object", properties: { topic: str("Topic, e.g. 'when to plant tomatoes', 'moon planting'",) }, required: ["topic"] },
      handler: (a) => almanacLookup(a.topic),
    },
    {
      name: "historical_weather",
      description: "Past daily weather for a coordinate (Open-Meteo ERA5 reanalysis): highs/lows, precipitation, frost days. Up to 366 days. Not station observation — reanalysis.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), startDate: str("Start YYYY-MM-DD"), endDate: str("End YYYY-MM-DD") }, required: ["latitude", "longitude", "startDate", "endDate"] },
      handler: (a) => historicalWeather(a.latitude, a.longitude, { startDate: a.startDate, endDate: a.endDate }),
    },
    {
      name: "gdd_history",
      description: "Accumulate growing degree days over a past date range from archive data, with maturity progress for a crop when given.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), crop: str("Crop name (optional)"), baseF: num("Base temperature °F (default: crop's, or 50)"), startDate: str("Start YYYY-MM-DD"), endDate: str("End YYYY-MM-DD") }, required: ["latitude", "longitude", "startDate", "endDate"] },
      handler: (a) => gddHistory(a.latitude, a.longitude, { crop: a.crop || "", baseF: a.baseF ?? null, startDate: a.startDate, endDate: a.endDate }),
    },
    {
      name: "sun_info",
      description: "Sunrise, sunset, and daylight duration for a coordinate (today, or a past date via archive).",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), date: str("Past date YYYY-MM-DD (optional; default today)") }, required: ["latitude", "longitude"] },
      handler: (a) => sunInfo(a.latitude, a.longitude, { date: a.date || null }),
    },
    {
      name: "compost_ratio",
      description: "Work out a compost green:brown mix by volume to hit a target C:N ratio, from named materials.",
      parameters: { type: "object", properties: {
        greenMaterial: str("e.g. 'fresh grass clippings', 'food scraps', 'manure', 'green leaves'"),
        greenVolumeCuFt: num("Volume of green material in cubic feet (default 1)"),
        brownMaterial: str("e.g. 'dry leaves', 'straw', 'cardboard', 'wood chips', 'dry hay'"),
        targetCN: num("Target C:N ratio (default 30)"),
      }, required: ["greenMaterial", "brownMaterial"] },
      handler: (a) => compostRatio({ greenMaterial: a.greenMaterial, greenVolumeCuFt: a.greenVolumeCuFt ?? 1, brownMaterial: a.brownMaterial, targetCN: a.targetCN ?? 30 }),
    },
    {
      name: "lime_calc",
      description: "Rough lime estimate to raise soil pH, by soil texture. A rule-of-thumb only — recommend a lab soil test for a real recommendation.",
      parameters: { type: "object", properties: { currentPh: num("Current pH"), targetPh: num("Target pH"), soil: { type: "string", enum: ["sand", "sandy", "loam", "clay", "silt"] }, areaSqFt: num("Area in square feet (default 1000)") }, required: ["currentPh", "targetPh"] },
      handler: (a) => limeCalc({ currentPh: a.currentPh, targetPh: a.targetPh, soil: a.soil || "loam", areaSqFt: a.areaSqFt ?? 1000 }),
    },
    {
      name: "mulch_calc",
      description: "How much mulch (cubic yards, or 2-cu-ft bags) covers an area at a given depth.",
      parameters: { type: "object", properties: { areaSqFt: num("Area in square feet"), depthIn: num("Depth in inches (default 3)") }, required: ["areaSqFt"] },
      handler: (a) => mulchCalc({ areaSqFt: a.areaSqFt, depthIn: a.depthIn ?? 3 }),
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
