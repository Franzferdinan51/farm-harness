// Photo diagnosis — CannaAI's core idea, made generic for every plant and
// homestead animal. Two backends, both optional and honest:
//   1. A local vision model on the OpenAI-compatible endpoint (LM Studio VLM)
//   2. A local CannaAI instance (/api/analyze) when FARM_CANNAAI_URL is set
// The image must be a local path (.jpg/.jpeg/.png/.webp/.gif, max 10 MB),
// an http(s) URL, or a data:image/... URL. Nothing else is read from disk.

import { readFileSync, statSync } from "node:fs";
import { resolve as resolvePath, extname } from "node:path";
import { homedir } from "node:os";
import { ToolError, round1 } from "../util.js";
import { cannaaiAnalyze, cannaaiBaseUrl } from "./cannaai.js";

const IMAGE_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return resolvePath(homedir(), p.slice(2));
  return p;
}

/** Resolve an image argument to { kind: "dataUrl" | "url", value, mime, bytes, filename }. */
export function resolveImage(image) {
  const s = String(image ?? "").trim();
  if (!s) throw new ToolError("diagnose_photo needs an image: a local path, http(s) URL, or data:image/... URL", "bad_args");
  if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s)) {
    const mime = s.slice(5, s.indexOf(";")).toLowerCase().replace("image/jpg", "image/jpeg");
    const b64 = s.slice(s.indexOf(",") + 1);
    const bytes = Math.floor((b64.length * 3) / 4);
    if (bytes > MAX_IMAGE_BYTES) throw new ToolError(`Image data URL is too large (${Math.round(bytes / 1048576)} MB). Max 10 MB.`, "bad_args");
    return { kind: "dataUrl", value: s, mime, bytes };
  }
  if (/^https?:\/\//i.test(s)) {
    return { kind: "url", value: s, mime: null, bytes: null, filename: s.split("/").pop()?.split("?")[0] || "" };
  }
  const full = resolvePath(expandHome(s));
  let st;
  try {
    st = statSync(full);
  } catch {
    throw new ToolError(`Image file not found: ${full}`, "bad_args");
  }
  if (!st.isFile()) throw new ToolError(`Not a file: ${full}`, "bad_args");
  const ext = extname(full).toLowerCase();
  const mime = IMAGE_EXT[ext];
  if (!mime) {
    throw new ToolError(
      `Unsupported image type "${ext || "(none)"}". Use .jpg, .jpeg, .png, .webp or .gif.`,
      "bad_args",
    );
  }
  if (st.size > MAX_IMAGE_BYTES) {
    throw new ToolError(`Image is too large (${round1(st.size / 1048576)} MB). Max 10 MB — resize or crop it first.`, "bad_args");
  }
  if (st.size === 0) throw new ToolError(`Image file is empty: ${full}`, "bad_args");
  const b64 = readFileSync(full).toString("base64");
  return { kind: "dataUrl", value: `data:${mime};base64,${b64}`, mime, bytes: st.size, filename: full.split("/").pop() };
}

async function fetchAsDataUrl(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "farm-harness/vision" } });
    if (!res.ok) throw new ToolError(`Could not fetch image URL (HTTP ${res.status})`, "bad_args");
    const ctype = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (ctype && !ctype.startsWith("image/")) throw new ToolError(`URL is not an image (content-type ${ctype})`, "bad_args");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) throw new ToolError("Image URL is larger than 10 MB", "bad_args");
    if (!buf.length) throw new ToolError("Image URL returned no bytes", "bad_args");
    const mime = ctype && ctype.startsWith("image/") ? ctype.replace("image/jpg", "image/jpeg") : "image/jpeg";
    return { dataUrl: `data:${mime};base64,${buf.toString("base64")}`, bytes: buf.length, mime };
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (err?.name === "AbortError") throw new ToolError("Timed out fetching the image URL", "timeout");
    throw new ToolError(`Could not fetch image URL: ${err.message}`, "network_error");
  } finally {
    clearTimeout(timer);
  }
}

export function buildVisionPrompt({ crop = "", symptoms = [], notes = "" } = {}) {
  const sym = Array.isArray(symptoms) ? symptoms.join(", ") : String(symptoms || "");
  return `You are a plant and homestead health inspector looking at one photo.

Subject: ${crop || "not specified"}
Reported symptoms: ${sym || "none given"}
Context: ${notes || "none"}

Look carefully at what is actually visible (leaf colour, spots, edges, pests, mould, wilting, stem, soil, or animal condition if it is an animal).
Respond with ONLY a JSON object, no prose and no code fence, using exactly these keys:
{
  "diagnosis": "one short sentence naming the most likely problem",
  "severity": "none | mild | moderate | severe | critical",
  "confidence": 0-100,
  "healthScore": 0-100,
  "observations": ["specific things you can see in the photo"],
  "possibleCauses": [{"cause": "name", "likelihood": "high | medium | low", "evidence": "what in the photo supports it"}],
  "firstAid": ["organic and cultural steps, most urgent first"],
  "askUser": ["what photo or detail would confirm it"]
}

Rules: report only what the photo supports; say when it is unclear. Prefer cultural and organic-first steps. Never prescribe specific chemical products or spray dosages. If the subject looks severely hurt or it is an animal, say to confirm with a local extension service or a vet.
Keep it concise: every string under 160 characters, at most 4 observations, 3 possibleCauses, 4 firstAid steps and 2 askUser items. Output the JSON object only.`;
}

/** Parse a model's JSON answer tolerantly. Returns null when it is not usable JSON. */
export function parseVisionJson(text) {
  if (!text) return null;
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    return obj;
  } catch {
    return null;
  }
}

function asStringArray(v, max = 10) {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => (typeof x === "string" ? x : x && typeof x === "object" ? x.cause || x.name || JSON.stringify(x) : String(x)))
    .filter(Boolean)
    .slice(0, max);
}

function clampPct(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  return Math.max(0, Math.min(100, Math.round(v)));
}

const SEVERITIES = ["none", "mild", "moderate", "severe", "critical"];

/** Normalise parsed (or raw) vision output into the agent-facing shape. */
export function normalizeVisionResult(parsed, raw, model) {
  if (!parsed) {
    return {
      ok: true,
      source: `local vision model (${model})`,
      model,
      diagnosis: String(raw || "").trim().slice(0, 1500),
      severity: "unknown",
      structured: false,
      disclaimer: "The model replied without the requested JSON structure. Treat the text above as a possibility list, not a diagnosis.",
    };
  }
  const sev = String(parsed.severity || "unknown").toLowerCase();
  const causes = Array.isArray(parsed.possibleCauses)
    ? parsed.possibleCauses.slice(0, 6).map((c) => (typeof c === "string" ? { cause: c } : {
        cause: c?.cause || c?.name || "cause",
        likelihood: c?.likelihood || null,
        evidence: c?.evidence || null,
      }))
    : [];
  return {
    ok: true,
    source: `local vision model (${model})`,
    model,
    diagnosis: parsed.diagnosis || (raw || "").slice(0, 300),
    severity: SEVERITIES.includes(sev) ? sev : "unknown",
    confidencePct: clampPct(parsed.confidence ?? parsed.confidencePct),
    healthScore: clampPct(parsed.healthScore),
    observations: asStringArray(parsed.observations, 8),
    possibleCauses: causes,
    firstAid: asStringArray(parsed.firstAid ?? parsed.recommendations, 8),
    askUser: asStringArray(parsed.askUser, 5),
    structured: true,
    disclaimer:
      "Photo-based visual assessment only — a possibility list, not a confirmed diagnosis. Confirm in person; prefer organic/cultural first steps; follow product labels; ask a local extension service or vet for severe or spreading problems.",
  };
}

/** Candidate models in preference order: explicit override, configured, then loaded VLMs/LLMs. */
async function visionCandidates(cfg, override = "") {
  const list = [];
  const add = (m) => {
    const id = typeof m === "string" ? m.trim() : "";
    if (id && !list.includes(id)) list.push(id);
  };
  add(override);
  add(cfg.visionModel);
  add(cfg.model);
  try {
    const baseUrl = String(cfg.baseUrl || "").replace(/\/+$/, "");
    const root = baseUrl.replace(/\/v1$/, "");
    for (const url of [`${baseUrl}/api/v0/models`, `${root}/api/v0/models`]) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(url, {
          signal: ctrl.signal,
          headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {},
        });
        if (res.ok) {
          const data = await res.json();
          const models = Array.isArray(data?.data) ? data.data : [];
          const usable = models.filter((m) => m.state === "loaded" && m.type !== "embeddings" && !/audio_tokenizer/i.test(m.id || ""));
          for (const m of usable.filter((m) => m.type === "vlm" || m.vision)) add(m.id);
          for (const m of usable.filter((m) => m.type === "llm")) add(m.id);
          if (usable.length) break;
        }
      } catch {
        /* try next path */
      } finally {
        clearTimeout(timer);
      }
    }
  } catch {
    /* endpoint may not expose /api/v0/models */
  }
  return list;
}

async function callLocalVision({ dataUrl, prompt, cfg, modelOverride = "" }) {
  const base = String(cfg.baseUrl || "").replace(/\/+$/, "");
  const candidates = await visionCandidates(cfg, modelOverride);
  if (!candidates.length) {
    throw new ToolError(
      "No vision model available. Load a vision (VLM) model in LM Studio or set FARM_VISION_MODEL, then retry.",
      "no_vision_model",
    );
  }
  const errors = [];
  for (const model of candidates) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(cfg.timeoutMs || 120000, 180000));
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "Content-Type": "application/json",
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 3200,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: dataUrl } },
              ],
            },
          ],
        }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        errors.push(`${model}: HTTP ${res.status} ${text.slice(0, 160)}`);
        continue;
      }
      const data = await res.json();
      const msg = data?.choices?.[0]?.message;
      let content = msg?.content;
      if (Array.isArray(content)) {
        content = content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("");
      }
      if (typeof content !== "string" || !content.trim()) {
        const reason = data?.choices?.[0]?.finish_reason || "unknown";
        errors.push(`${model}: empty response (finish_reason=${reason}${msg?.reasoning_content ? ", reasoning used the token budget" : ""})`);
        continue;
      }
      return { content, model: data?.model || model };
    } catch (err) {
      if (err?.name === "AbortError") {
        errors.push(`${model}: timed out`);
        continue;
      }
      // Connection failure — no point trying more models on the same dead endpoint.
      throw new ToolError(
        `Vision endpoint unreachable at ${base} (${err.message}). Start LM Studio's server (or set FARM_BASE_URL) and retry.`,
        "llm_unreachable",
      );
    } finally {
      clearTimeout(timer);
    }
  }
  const imageHint = errors.some((e) => /image|vision|multimodal|mmproj|does not support/i.test(e));
  throw new ToolError(
    imageHint
      ? `No vision-capable model answered (${errors.join("; ")}). Load a VLM in LM Studio or set FARM_VISION_MODEL to one.`
      : `Vision request failed for every candidate model: ${errors.join("; ")}`,
    "no_vision_model",
  );
}

/**
 * Diagnose a plant (or animal) from a photo.
 * cfg = resolved config ({ baseUrl, apiKey, model, visionModel, timeoutMs, cannaaiUrl }).
 */
export async function diagnosePhoto({ image, symptoms = [], crop = "", notes = "", model = "", provider = "auto" } = {}, cfg = {}) {
  const resolved = resolveImage(image);
  const sym = Array.isArray(symptoms) ? symptoms : symptoms ? [String(symptoms)] : [];
  const prov = String(provider || "auto").toLowerCase();
  const cannaaiConfigured = Boolean(cfg.cannaaiUrl || process.env.FARM_CANNAAI_URL);

  let cannaaiError = null;
  if (prov === "cannaai" || (prov === "auto" && cannaaiConfigured)) {
    try {
      let dataUrl;
      if (resolved.kind === "dataUrl") dataUrl = resolved.value;
      else {
        const fetched = await fetchAsDataUrl(resolved.value);
        dataUrl = fetched.dataUrl;
      }
      const result = await cannaaiAnalyze({ image: dataUrl, symptoms: sym, crop, notes }, cfg);
      return {
        ...result,
        image: { kind: resolved.kind === "url" ? "url (fetched)" : "local/data", filename: resolved.filename || null, bytes: resolved.bytes ?? null },
        configured: cannaaiBaseUrl(cfg),
        symptomsReported: sym,
      };
    } catch (err) {
      cannaaiError = err;
      if (prov === "cannaai") throw err;
      // auto: fall through to the local vision model, and say what happened.
    }
  }

  const prompt = buildVisionPrompt({ crop, symptoms: sym, notes });
  let dataUrl;
  if (resolved.kind === "dataUrl") dataUrl = resolved.value;
  else {
    const fetched = await fetchAsDataUrl(resolved.value);
    dataUrl = fetched.dataUrl;
  }
  const { content, model: usedModel } = await callLocalVision({ dataUrl, prompt, cfg, modelOverride: model });
  const parsed = parseVisionJson(content);
  const out = normalizeVisionResult(parsed, content, usedModel);
  if (cannaaiError) {
    out.note = `CannaAI was configured but failed (${cannaaiError.message}); answered with the local vision model instead.`;
  }
  if (sym.length) out.symptomsReported = sym;
  out.image = { kind: resolved.kind === "url" ? "url (fetched)" : "local/data", filename: resolved.filename || null, bytes: resolved.bytes ?? null };
  return out;
}
