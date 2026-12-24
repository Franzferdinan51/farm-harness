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
import { vpdCalc, dliCalc, ventilationCalc, growCostCalc, harvestCalc } from "./tools/growroom.js";
import { diagnosePhoto } from "./tools/vision.js";
import { cannaaiStatus, cannaaiPlants, cannaaiAlerts } from "./tools/cannaai.js";
import { listSensors, readSensors, sensorHistory } from "./tools/sensors.js";
import { US_CODES } from "./region.js";
import { resolveConfig } from "./config.js";
import { journalPath, addEntry, listEntries, journalSummary } from "./journal-store.js";

/** Display names for the tool groups used by `farm-harness tools` and /tools. */
export const TOOL_CATEGORIES = {
  weather: "Weather & sky",
  crops: "Crops & planting",
  identification: "Plant & pest ID",
  soil: "Soil & air",
  diagnosis: "Diagnosis & photo",
  calculators: "Garden calculators",
  growroom: "Grow room & harvest",
  homestead: "Homestead & animals",
  almanac: "Almanac & moon",
  journal: "Farm journal",
  web: "Web",
  sensors: "Sensors & equipment (your hardware)",
  connectors: "Connectors (optional services)",
};

/** Category for every tool; drives grouped listing. Kept beside the registry so new tools are forced to classify. */
export const TOOL_CATEGORY_MAP = {
  geocode: "weather", weather_forecast: "weather", weather_alerts: "weather", frost_dates: "weather",
  nws_forecast: "weather", nws_observation: "weather", historical_weather: "weather", sun_info: "weather",
  air_quality: "soil",
  crop_info: "crops", crop_search: "crops", companions: "crops", planting_plan: "crops",
  crop_rotation: "crops", rotation_check: "crops", succession: "crops", succession_plan: "crops",
  pests_for_crop: "crops", pest_info: "crops", pest_intelligence: "crops", beneficials: "crops",
  beneficial_info: "crops", garden_plan: "crops", gdd_predict: "crops", crop_list: "crops", pair_check: "crops",
  taxon_lookup: "identification", observation_search: "identification",
  soil_profile: "soil", soil_moisture: "soil",
  diagnose_plant: "diagnosis", diagnose_photo: "diagnosis",
  bed_planner: "calculators", fertilizer_blend: "calculators", gdd_forecast: "calculators",
  irrigation_advice: "calculators", convert: "calculators", gdd_history: "calculators",
  compost_ratio: "calculators", lime_calc: "calculators", mulch_calc: "calculators",
  vpd: "growroom", dli: "growroom", ventilation: "growroom", grow_cost: "growroom", harvest_calc: "growroom",
  hen_feed: "homestead", animal_red_flags: "homestead",
  moon_phase: "almanac", almanac_lookup: "almanac",
  journal_add: "journal", journal_list: "journal", journal_summary: "journal",
  web_fetch: "web", web_search: "web",
  sensor_list: "sensors", sensor_read: "sensors", sensor_history: "sensors",
  cannaai_status: "connectors", cannaai_plants: "connectors", cannaai_alerts: "connectors",
};

const num = (description) => ({ type: "number", description });
const str = (description) => ({ type: "string", description });

export function buildToolRegistry(ctx = {}) {
  const jpath = ctx.journalPath || journalPath(ctx.env || process.env);
  const cfg = ctx.config || resolveConfig({ env: ctx.env || process.env });
  const tools = [
    {
      name: "geocode",
      description: "Turn a place name (town, ZIP, address fragment) into latitude/longitude. Use before weather/zone/planting tools.",
      parameters: { type: "object", properties: { place: str("Place name, e.g. 'Huber Heights, Ohio' or '45424'") }, required: ["place"] },
      handler: (a) => geocode(a.place),
    },
    {
      name: "weather_forecast",
      description: "7-16 day forecast for any coordinate worldwide (Open-Meteo): current conditions, daily highs/lows, precipitation probability, ET0, and frost-risk days.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), days: num("Forecast days, 1-16 (default 7)"), units: { type: "string", enum: ["fahrenheit", "celsius"] } }, required: ["latitude", "longitude"] },
      handler: (a) => weatherForecast(a.latitude, a.longitude, { days: a.days ?? 7, units: a.units || cfg.units || "fahrenheit" }),
    },
    {
      name: "weather_alerts",
      description: "Active official weather alerts for a coordinate, routed by country: US NWS watches/warnings/advisories, Environment Canada (ECCC) for Canada, Meteoalarm for 31 European countries. Elsewhere returns coverage \"none\" honestly — then point the grower to their national weather service.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude"), countryCode: str("ISO country code if known (e.g. 'AU', 'CA', 'FR'); the saved location's country is used automatically otherwise"), region: str("Optional region/state name to narrow European national feeds") }, required: ["latitude", "longitude"] },
      handler: (a) => weatherAlerts(a.latitude, a.longitude, { countryCode: a.countryCode || cfg.countryCode || "", region: a.region || "" }),
    },
    {
      name: "frost_dates",
      description: "Hardiness zone (USDA scale), average last-spring / first-fall frost dates and growing-season length. US: USDA zones + NOAA normals (CropGraph). Outside the US (or if that fails): computed from 10 years of ERA5 reanalysis at the coordinate — hemisphere-aware, averages not an official map.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => frostDates(a.latitude, a.longitude, { countryCode: cfg.countryCode || "" }),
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
      description: "What to plant at a coordinate right now, based on zone, climate, frost dates and season. US: CropGraph. Everywhere else (or if CropGraph fails): dated planting windows computed from ERA5 frost normals + the bundled crop catalog.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => plantingPlan(a.latitude, a.longitude, { countryCode: cfg.countryCode || "" }),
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
      description: "Soil profile for a coordinate. US: USDA NRCS SSURGO survey (soil series, drainage, texture, pH range, crop recommendations) via CropGraph. Outside the US (or if SSURGO is missing): ISRIC SoilGrids 250 m — pH, sand/clay/silt, approximate USDA texture class, organic carbon.",
      parameters: { type: "object", properties: { latitude: num("Latitude"), longitude: num("Longitude") }, required: ["latitude", "longitude"] },
      handler: (a) => soilProfile(a.latitude, a.longitude, { countryCode: cfg.countryCode || "" }),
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
      description: "Predict harvest date from a plant date using climate normals: US NOAA 1991-2020 normals via CropGraph; outside the US computed from ERA5 reanalysis normals + bundled crop GDD targets — a long-run estimate, unlike gdd_forecast (live forecast) and gdd_history (past season).",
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
      handler: async (a) => {
        const r = await almanacLookup(a.topic);
        if (cfg.countryCode && !US_CODES.has(cfg.countryCode)) {
          r.note = "Farmers' Almanac is a US publication — check planting dates against frost_dates for your country instead.";
        }
        return r;
      },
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
    {
      name: "vpd",
      description: "Vapour pressure deficit (kPa) from temperature + humidity, with leaf-temperature offset, dew point, and whether it is in the comfortable band for a growth stage. For grow tents, greenhouses and indoor starts.",
      parameters: {
        type: "object",
        properties: {
          tempF: num("Air temperature in °F"),
          tempC: num("Air temperature in °C (use instead of tempF)"),
          humidityPct: num("Relative humidity %"),
          leafTempOffsetF: num("Leaf surface is this many °F cooler than air (default 2; 0 = air VPD)"),
          stage: { type: "string", enum: ["seedling", "vegetative", "flowering", "fruiting", "ripening", "general"], description: "Growth stage for the target band" },
        },
        required: ["humidityPct"],
      },
      handler: (a) => vpdCalc(a),
    },
    {
      name: "dli",
      description: "Daily light integral (mol/m²/day) from PPFD and hours of light, with reference targets and hours/PPFD needed for a target DLI. For grow lights and indoor starts.",
      parameters: {
        type: "object",
        properties: {
          ppfd: num("PPFD at canopy top (µmol/m²/s)"),
          hoursPerDay: num("Hours of light per day (e.g. 16)"),
          targetDli: num("Optional target DLI (mol/m²/day) to compare against"),
          crop: str("Optional crop note"),
        },
        required: ["ppfd", "hoursPerDay"],
      },
      handler: (a) => dliCalc(a),
    },
    {
      name: "ventilation",
      description: "Ventilation fan sizing for a grow tent, grow room, greenhouse, chicken coop, barn or drying room: room volume, air exchanges per hour, CFM needed and a recommended fan size.",
      parameters: {
        type: "object",
        properties: {
          lengthFt: num("Length in feet"), widthFt: num("Width in feet"), heightFt: num("Height in feet"),
          spaceType: { type: "string", enum: ["grow_tent", "grow_room", "greenhouse", "coop", "coop_winter", "barn", "drying_room"], description: "Space type (default grow_tent)" },
          airChangesPerHour: num("Override the preset air changes per hour"),
          fanCfm: num("Optional existing fan CFM to check"),
        },
        required: ["lengthFt", "widthFt", "heightFt"],
      },
      handler: (a) => ventilationCalc(a),
    },
    {
      name: "grow_cost",
      description: "Electricity and input cost of a grow or brood cycle (watts × hours × days × rate), optionally cost per gram/ounce/pound of yield.",
      parameters: {
        type: "object",
        properties: {
          watts: num("Equipment draw in watts (light + fans + pumps; sum them)"),
          hoursPerDay: num("Hours per day on (default 18)"),
          days: num("Cycle length in days (default 70)"),
          ratePerKwh: num("Electricity rate $/kWh (default 0.15; check your bill)"),
          suppliesCost: num("Seed, soil, nutrients, feed and other input cost ($)"),
          otherKwh: num("Extra kWh not captured by watts (dehumidifier, heater; optional)"),
          yieldAmount: num("Optional harvested weight"),
          yieldUnit: { type: "string", enum: ["g", "oz", "lb", "kg"] },
        },
        required: ["watts"],
      },
      handler: (a) => growCostCalc(a),
    },
    {
      name: "harvest_calc",
      description: "Harvest estimate: wet-to-dry weight from a dry ratio, yield per plant, and a drying + curing timeline with dates.",
      parameters: {
        type: "object",
        properties: {
          wetWeight: num("Fresh / wet harvest weight"),
          wetUnit: { type: "string", enum: ["g", "oz", "lb", "kg"] },
          dryRatioPct: num("Percent of wet weight that remains after drying (default 22; flowers/buds ~20-25)"),
          plants: num("Number of plants, for per-plant yield"),
          dryDays: num("Days of drying (default 12)"),
          cureWeeks: num("Weeks of curing after drying (default 3)"),
          harvestDate: str("Harvest date YYYY-MM-DD (default today)"),
        },
        required: ["wetWeight"],
      },
      handler: (a) => harvestCalc(a),
    },
    {
      name: "diagnose_photo",
      description: "Diagnose a plant or animal from a PHOTO: local vision model (LM Studio VLM) or a configured CannaAI instance. Accepts a local image path (.jpg/.jpeg/.png/.webp/.gif, max 10 MB), an http(s) image URL, or a data:image URL. Returns a ranked, organic-first possibility list — not a certainty.",
      parameters: {
        type: "object",
        properties: {
          image: str("Local image path, http(s) URL, or data:image/...;base64 URL"),
          symptoms: { type: "array", items: { type: "string" }, description: "Optional symptoms you can see or the user reported" },
          crop: str("Plant or animal name, if known"),
          notes: str("Context: watering, weather, stage, recent changes"),
          model: str("Override the vision model id (optional)"),
          provider: { type: "string", enum: ["auto", "local", "cannaai"], description: "Backend: auto (CannaAI if configured, else local VLM), local, or cannaai" },
        },
        required: ["image"],
      },
      handler: (a) => diagnosePhoto(a, cfg),
    },
    {
      name: "sensor_list",
      description: "List the grower's configured sensor sources (weather station, Home Assistant, Ecowitt gateway, Shelly/Tasmota, DIY HTTP probe, …) with their type, URL and whether required env vars are set. Start here before reading sensors.",
      parameters: { type: "object", properties: {} },
      handler: () => listSensors(ctx.env || process.env),
    },
    {
      name: "sensor_read",
      description: "Read current measurements from the grower's configured sensor source(s) — temperature, humidity, soil moisture, light, CO2, rain, wind, power, battery — plus derived VPD/dew point/DLI estimates and plain-language warnings (frost, heat, humidity, dry soil, battery). Omit name to read every configured source. Read-only; never actuates equipment.",
      parameters: { type: "object", properties: { name: str("Sensor name from sensor_list (omit to read all)"), lightHours: num("Assumed daily light hours for the DLI estimate (default 14)") } },
      handler: (a) => readSensors({ name: a.name || "", all: !a.name, log: true, lightHours: a.lightHours ?? 14, env: ctx.env || process.env }),
    },
    {
      name: "sensor_history",
      description: "Trend summary (min/max/avg/first/last/delta per metric) from the local sensor reading log (~/.farm-harness/sensor-log.jsonl) over the last N hours. Readings are logged automatically each time sensor_read runs.",
      parameters: { type: "object", properties: { name: str("Sensor name (omit for all sensors)"), hours: num("Look-back window in hours (default 24)") } },
      handler: (a) => sensorHistory({ name: a.name || "", hours: a.hours ?? 24 }, ctx.env || process.env),
    },
    {
      name: "cannaai_status",
      description: "Check a local CannaAI instance (grow-room app): health, AI provider availability. Read-only connector — reports honestly if CannaAI is not running.",
      parameters: { type: "object", properties: {} },
      handler: () => cannaaiStatus(cfg),
    },
    {
      name: "cannaai_plants",
      description: "List the plants tracked in a local CannaAI instance (name, stage, health). Read-only connector.",
      parameters: { type: "object", properties: {} },
      handler: () => cannaaiPlants(cfg),
    },
    {
      name: "cannaai_alerts",
      description: "List active alerts from a local CannaAI instance (environment, VPD, sensor, plant alerts). Read-only connector.",
      parameters: { type: "object", properties: {} },
      handler: () => cannaaiAlerts(cfg),
    },
  ];

  for (const t of tools) t.category = TOOL_CATEGORY_MAP[t.name] || "other";

  return {
    list: tools,
    get: (name) => tools.find((t) => t.name === name) || null,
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
