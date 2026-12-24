// Deep CropGraph connectors: rotation, succession, pests, beneficials,
// garden plans, and climate-normal GDD harvest prediction.
// All keyless. Fallbacks are honest: bundled data where we have it,
// a clear error where we don't.

import { fetchJson, slugify } from "../util.js";
import { findBundled } from "./crops.js";

const BASE = "https://api.cropgraph.com";

async function cg(path) {
  const data = await fetchJson(`${BASE}${path}`);
  if (data && data.error) throw new Error(data.message || `CropGraph error ${data.code || ""}`);
  return data;
}

function fail(label, err, hint) {
  return { ok: false, source: "CropGraph", error: `${label} failed: ${err.message}`, hint: hint || "Try again, or use the bundled offline tools (crop_info, diagnose_plant)." };
}

export async function cropRotation(crop) {
  try {
    const data = await cg(`/api/rotation/${encodeURIComponent(slugify(crop))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    const local = findBundled(crop);
    if (local) {
      return {
        ok: true,
        source: "bundled offline catalog (CropGraph unreachable)",
        crop: local.commonName,
        family: local.family,
        note: "Bundled records do not carry rotation years. Use the crop's family to rotate: never replant the same family in the same bed for at least 3 years.",
      };
    }
    return fail("crop_rotation", err);
  }
}

export async function rotationCheck(sequence) {
  if (!Array.isArray(sequence) || sequence.length < 2) {
    return { ok: false, error: "rotation_check needs a sequence of at least 2 crops, e.g. ['tomato', 'kale', 'bean-bush']" };
  }
  try {
    const data = await cg(`/api/rotation-check?sequence=${encodeURIComponent(sequence.map(slugify).join(","))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("rotation_check", err);
  }
}

export async function succession(crop) {
  try {
    const data = await cg(`/api/succession/${encodeURIComponent(slugify(crop))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("succession", err);
  }
}

export async function successionPlan(crop, lat, lon) {
  try {
    const data = await cg(`/api/succession-plan?crop=${encodeURIComponent(slugify(crop))}&lat=${lat}&lng=${lon}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("succession_plan", err);
  }
}

export async function pestsForCrop(crop) {
  try {
    const data = await cg(`/api/pests/${encodeURIComponent(slugify(crop))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    const local = findBundled(crop);
    if (local?.commonPests?.length) {
      return {
        ok: true,
        source: "bundled offline catalog (CropGraph unreachable)",
        crop: local.commonName,
        pests: local.commonPests,
        note: "Bundled list only — CropGraph carries full symptom + organic-management records when reachable.",
      };
    }
    return fail("pests_for_crop", err);
  }
}

export async function pestInfo(pest) {
  try {
    const data = await cg(`/api/pest/${encodeURIComponent(slugify(pest))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("pest_info", err, "Try a specific name (e.g. 'tomato-hornworm', 'aphid') or use diagnose_plant with symptoms.");
  }
}

export async function pestIntelligence(pest, plant) {
  try {
    const params = new URLSearchParams({ pest: slugify(pest) });
    if (plant) params.set("plant", slugify(plant));
    const data = await cg(`/api/pest-intelligence?${params}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("pest_intelligence", err);
  }
}

export async function beneficials({ category = "", limit = 10 } = {}) {
  try {
    const params = new URLSearchParams();
    if (category) params.set("category", category);
    const data = await cg(`/api/beneficials${params.toString() ? `?${params}` : ""}`);
    const entries = (data.entries || data.beneficials || data || []).slice(0, limit);
    return { ok: true, source: "CropGraph", category: category || "all", count: data.count ?? entries.length, entries };
  } catch (err) {
    return fail("beneficials", err);
  }
}

export async function beneficialInfo(name) {
  try {
    const data = await cg(`/api/beneficial/${encodeURIComponent(slugify(name))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("beneficial_info", err);
  }
}

export async function gardenPlan(lat, lon, crops) {
  if (!Array.isArray(crops) || !crops.length) {
    return { ok: false, error: "garden_plan needs crops: ['tomato', 'kale', ...] plus latitude/longitude" };
  }
  try {
    const data = await cg(`/api/garden-plan?lat=${lat}&lng=${lon}&crops=${encodeURIComponent(crops.map(slugify).join(","))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("garden_plan", err);
  }
}

export async function gddPredict(lat, lon, crop, plantDate) {
  if (!plantDate || !/^\d{4}-\d{2}-\d{2}$/.test(plantDate)) {
    return { ok: false, error: "gdd_predict needs plantDate as YYYY-MM-DD" };
  }
  try {
    const data = await cg(`/api/gdd?lat=${lat}&lng=${lon}&crop=${encodeURIComponent(slugify(crop))}&plant_date=${plantDate}`);
    return { ok: true, source: "CropGraph (NOAA Climate Normals 1991-2020)", ...data };
  } catch (err) {
    // NOAA normals via CropGraph are US-only; compute from ERA5 reanalysis anywhere else.
    try {
      const { climateGddPredict } = await import("./climate.js");
      const global = await climateGddPredict(lat, lon, crop, plantDate);
      global.usSurveyNote = `CropGraph /api/gdd not available here (${err.message}); computed from ERA5 reanalysis normals instead.`;
      return global;
    } catch (err2) {
      return fail("gdd_predict", err, `Global ERA5 fallback also failed (${err2.message}). Use gdd_forecast (live 16-day forecast) or gdd_history (archive data) instead.`);
    }
  }
}

export async function cropList({ category = "", limit = 10 } = {}) {
  try {
    const params = new URLSearchParams({ limit: String(limit) });
    if (category) params.set("category", category);
    const data = await cg(`/api/crops?${params}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("crop_list", err);
  }
}

export async function pairCheck(a, b) {
  try {
    const data = await cg(`/api/check?a=${encodeURIComponent(slugify(a))}&b=${encodeURIComponent(slugify(b))}`);
    return { ok: true, source: "CropGraph", ...data };
  } catch (err) {
    return fail("pair_check", err);
  }
}
