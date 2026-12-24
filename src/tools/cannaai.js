// CannaAI connector — read-only tie-in to a local CannaAI instance.
// CannaAI (github.com/Franzferdinan51/CannaAI) exposes a REST API + MCP
// endpoint for grow-room plants, sensors, alerts and photo analysis.
// Configure FARM_CANNAAI_URL (default probe http://127.0.0.1:3000) and
// FARM_CANNAAI_TOKEN if the instance requires a bearer token.

import { fetchJson, ToolError } from "../util.js";

export function cannaaiBaseUrl(cfg = {}) {
  const raw = cfg.cannaaiUrl || process.env.FARM_CANNAAI_URL || "http://127.0.0.1:3000";
  return String(raw).replace(/\/+$/, "");
}

function headers(cfg = {}) {
  const h = { "Content-Type": "application/json" };
  const token = cfg.cannaaiToken || process.env.FARM_CANNAAI_TOKEN || "";
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function get(path, cfg, query = null) {
  const base = cannaaiBaseUrl(cfg);
  const qs = query ? `?${new URLSearchParams(query)}` : "";
  try {
    return await fetchJson(`${base}${path}${qs}`, { headers: headers(cfg), timeoutMs: 15000 });
  } catch (err) {
    throw new ToolError(
      `CannaAI is not reachable at ${base} (${err.message}). Is the CannaAI backend running? Set FARM_CANNAAI_URL or \`farm-harness config set cannaaiUrl <url>\`.`,
      "cannaai_unreachable",
    );
  }
}

/** Health + provider summary. */
export async function cannaaiStatus(cfg = {}) {
  const base = cannaaiBaseUrl(cfg);
  let health;
  try {
    health = await fetchJson(`${base}/api/health-check`, { headers: headers(cfg), timeoutMs: 10000 });
  } catch (err) {
    return {
      ok: false,
      source: "CannaAI",
      url: base,
      error: `CannaAI is not reachable at ${base}: ${err.message}`,
      hint: "Start the CannaAI backend (npm run dev or npm run start in the CannaAI repo) or set FARM_CANNAAI_URL.",
    };
  }
  let providers = null;
  try {
    providers = await fetchJson(`${base}/api/ai/providers`, { headers: headers(cfg), timeoutMs: 10000 });
  } catch {
    /* optional */
  }
  return {
    ok: true,
    source: "CannaAI",
    url: base,
    health,
    providers,
    note: "Read-only snapshot of the CannaAI instance (grow-room database + AI provider status).",
  };
}

/** Tracked plants list, compacted. */
export async function cannaaiPlants(cfg = {}) {
  const data = await get("/api/plants", cfg);
  const raw = Array.isArray(data) ? data : data?.plants || data?.data || [];
  const plants = raw.slice(0, 50).map((p) => ({
    id: p.id ?? p.plantId ?? null,
    name: p.name ?? p.strain ?? p.commonName ?? "unnamed",
    strain: p.strain ?? null,
    stage: p.stage ?? p.growthStage ?? null,
    health: p.health ?? p.healthScore ?? null,
    planted: p.plantedDate ?? p.createdAt ?? null,
    notes: typeof p.notes === "string" ? p.notes.slice(0, 200) : undefined,
  }));
  return {
    ok: true,
    source: "CannaAI (/api/plants)",
    count: plants.length,
    total: raw.length,
    plants,
    note: raw.length > 50 ? "Showing the first 50 plants. Use the CannaAI UI for the full list." : "Plants tracked in the CannaAI instance.",
  };
}

/** Active alerts, compacted. */
export async function cannaaiAlerts(cfg = {}) {
  const data = await get("/api/alerts", cfg);
  const raw = Array.isArray(data) ? data : data?.alerts || data?.data || [];
  const alerts = raw.slice(0, 30).map((a) => ({
    id: a.id ?? null,
    severity: a.severity ?? a.level ?? null,
    title: a.title ?? a.message ?? a.type ?? "alert",
    message: typeof a.message === "string" ? a.message.slice(0, 300) : undefined,
    createdAt: a.createdAt ?? a.timestamp ?? null,
    acknowledged: a.acknowledged ?? a.isAcknowledged ?? null,
  }));
  return {
    ok: true,
    source: "CannaAI (/api/alerts)",
    count: alerts.length,
    alerts,
  };
}

/**
 * Send an image to CannaAI's /api/analyze and normalise its response.
 * Accepts a data URL or raw base64 (CannaAI accepts both).
 */
export async function cannaaiAnalyze({ image, symptoms = [], crop = "", notes = "" }, cfg = {}) {
  const base = cannaaiBaseUrl(cfg);
  const body = {
    image,
    plantImage: image,
    leafSymptoms: Array.isArray(symptoms) ? symptoms.join(", ") : String(symptoms || ""),
  };
  if (crop) body.plantName = crop;
  if (notes) body.notes = notes;
  let data;
  try {
    data = await fetchJson(`${base}/api/analyze`, {
      method: "POST",
      headers: headers(cfg),
      body: JSON.stringify(body),
      timeoutMs: 300000,
    });
  } catch (err) {
    throw new ToolError(`CannaAI analyze failed at ${base}: ${err.message}`, "cannaai_error");
  }
  if (data?.success === false || data?.error) {
    throw new ToolError(`CannaAI analyze returned an error: ${data.error || data.message || "unknown"}`, "cannaai_error");
  }
  const a = data?.analysis || data || {};
  const actions = Array.isArray(a.priorityActions)
    ? a.priorityActions
    : Array.isArray(a.recommendations)
      ? a.recommendations
      : Array.isArray(a.actions)
        ? a.actions
        : [];
  return {
    ok: true,
    source: "CannaAI /api/analyze",
    provider: data?.provider || data?.analysisProvider || "cannaai",
    model: data?.model || data?.aiModel || null,
    diagnosis: a.diagnosis || a.summary || a.primaryIssue || null,
    severity: a.severity || null,
    confidencePct: a.confidence ?? a.confidencePct ?? null,
    healthScore: a.healthScore ?? null,
    urgency: a.urgency ?? null,
    priorityActions: actions.slice(0, 8),
    observations: Array.isArray(a.observations) ? a.observations.slice(0, 10) : undefined,
    causes: Array.isArray(a.possibleCauses)
      ? a.possibleCauses
      : Array.isArray(a.causes)
        ? a.causes
        : Array.isArray(a.diseases)
          ? a.diseases
          : undefined,
    disclaimer: "CannaAI photo analysis is a visual possibility list, not a confirmed diagnosis. Confirm in person and follow label directions for any product.",
  };
}
