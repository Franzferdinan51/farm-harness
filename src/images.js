// Image input for Farm Harness — let the grower attach photos to a question.
//
// Zero dependencies: reads local image files, encodes them as base64 data URLs
// and builds OpenAI-compatible multimodal message content. Photos are attached
// from:
//   - an explicit path:      "What's wrong with this leaf? C:\shots\leaf.jpg"
//   - an @mention:           "@leaf.jpg what is chewing the edges?"
//   - drag-and-drop / paste: a quoted path with spaces works too
//   - /image <path>          (TUI + REPL; keeps the photo pending for the next question)
//   - /paste                 (image currently on the system clipboard)
//   - --image <path>         (CLI one-shot / exec)
//
// Limits mirror local-grok-cli's draft-image rules: a small allowlist of
// formats, per-image and per-message byte caps, and a max image count.

import { readFileSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolError } from "./util.js";

export const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};
export const IMAGE_EXTS = Object.keys(IMAGE_MIME);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 4;
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
/** Used when a photo is attached with no question text. */
export const DEFAULT_IMAGE_PROMPT =
  "Look at this photo and help me with what it shows — identify the plant, pest, disease, damage, animal, equipment or sensor, and tell me what to check or do next.";

const EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

export function humanBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImagePath(s) {
  return EXT_RE.test(String(s ?? "").trim().replace(/^["']|["']$/g, ""));
}

/** Expand ~, strip quotes, convert file:// URLs, make absolute. */
export function normalizeImageSpec(spec) {
  let s = String(spec ?? "").trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = decodeURIComponent(s.replace(/^file:\/\//i, ""));
    }
  }
  if (s === "~") s = homedir();
  else if (s.startsWith("~/") || s.startsWith("~\\")) s = homedir() + s.slice(1);
  return resolve(s);
}

/**
 * Read and validate one local image for attachment.
 * Returns { path, filename, mime, bytes, dataUrl, label }.
 * Throws ToolError("bad_args") with a grower-readable message on failure.
 */
export function resolveImageAttachment(spec) {
  const raw = String(spec ?? "").trim();
  if (!raw) throw new ToolError("No image path given.", "bad_args");
  if (/^data:image\/(png|jpe?g|webp|gif|bmp);base64,/i.test(raw)) {
    const mime = raw.slice(5, raw.indexOf(";")).toLowerCase().replace("image/jpg", "image/jpeg");
    const b64 = raw.slice(raw.indexOf(",") + 1);
    const bytes = Buffer.byteLength(b64, "base64");
    if (bytes > MAX_IMAGE_BYTES) throw new ToolError(`That image is ${humanBytes(bytes)} — the limit is ${humanBytes(MAX_IMAGE_BYTES)} per photo. Resize or screenshot it smaller.`, "bad_args");
    return { path: "", filename: "pasted-image", mime, bytes, dataUrl: raw, label: `📎 pasted-image · ${humanBytes(bytes)}` };
  }
  const full = normalizeImageSpec(raw);
  if (!full) throw new ToolError("No image path given.", "bad_args");
  if (!existsSync(full)) throw new ToolError(`Image file not found: ${raw}`, "bad_args");
  let st;
  try {
    st = statSync(full);
  } catch (err) {
    throw new ToolError(`Can't read ${raw}: ${err.message}`, "bad_args");
  }
  if (st.isDirectory()) throw new ToolError(`${raw} is a folder — give a photo file (.jpg, .png, .webp, .gif, .bmp).`, "bad_args");
  const ext = extname(full).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) {
    throw new ToolError(`Unsupported image type "${ext || "(none)"}". Use .jpg, .jpeg, .png, .webp, .gif or .bmp.`, "bad_args");
  }
  if (!st.size) throw new ToolError(`${basename(full)} is empty (0 bytes).`, "bad_args");
  if (st.size > MAX_IMAGE_BYTES) {
    throw new ToolError(`That photo is ${humanBytes(st.size)} — the limit is ${humanBytes(MAX_IMAGE_BYTES)} per photo. Resize it (e.g. to ~1600 px wide) and try again.`, "bad_args");
  }
  const b64 = readFileSync(full).toString("base64");
  return {
    path: full,
    filename: basename(full),
    mime,
    bytes: st.size,
    dataUrl: `data:${mime};base64,${b64}`,
    label: `📎 ${basename(full)} · ${humanBytes(st.size)}`,
  };
}

/**
 * Merge new specs onto existing pending attachments, de-duplicating by path and
 * enforcing the per-message count + total byte limits. Never throws: bad specs
 * come back as `errors` so a good photo in the same prompt still attaches.
 */
export function mergeAttachments(existing = [], specs = [], { maxCount = MAX_ATTACHMENTS, maxTotalBytes = MAX_TOTAL_IMAGE_BYTES } = {}) {
  const attachments = existing.slice();
  const errors = [];
  const seen = new Set(attachments.map((a) => a.path || a.filename).filter(Boolean));
  let added = 0;
  for (const spec of specs) {
    let img;
    try {
      img = resolveImageAttachment(spec);
    } catch (err) {
      errors.push({ spec: String(spec), error: err?.message || String(err) });
      continue;
    }
    const key = img.path || img.filename;
    if (seen.has(key)) continue;
    if (attachments.length >= maxCount) {
      errors.push({ spec: String(spec), error: `Only ${maxCount} photos per message — send these, then attach more for the next question.` });
      continue;
    }
    const total = attachments.reduce((n, a) => n + (a.bytes || 0), 0) + img.bytes;
    if (total > maxTotalBytes) {
      errors.push({ spec: String(spec), error: `Photos would total ${humanBytes(total)} — keep a message under ${humanBytes(maxTotalBytes)}.` });
      continue;
    }
    attachments.push(img);
    seen.add(key);
    added++;
  }
  return { attachments, added, errors };
}

/** Split a /image argument string into tokens, honouring quotes and backslash-escaped spaces. */
export function splitPathArgs(str) {
  const s = String(str ?? "").trim();
  if (!s) return [];
  const out = [];
  let cur = "";
  let quote = "";
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) { quote = ""; continue; }
      cur += ch;
      has = true;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (ch === "\\" && i + 1 < s.length && (s[i + 1] === " " || s[i + 1] === '"' || s[i + 1] === "'")) {
      cur += s[i + 1];
      i++;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || cur) { out.push(cur); cur = ""; has = false; }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) out.push(cur);
  return out.filter(Boolean);
}

/**
 * Find local image paths mentioned in a prompt and return the cleaned text plus
 * the specs to attach. Understands:
 *   @plain.png   @"C:\My Photos\leaf.jpg"   '~/shots/a.png'
 *   C:\shots\leaf.jpg   ./photos/tomato.png   /tmp/a.webp   file:///...
 * Remote http(s) URLs are left in the text untouched (diagnose_photo can fetch them).
 */
export function extractImageRefs(text) {
  const src = String(text ?? "");
  const spans = [];
  const taken = [];
  const overlaps = (a, b) => taken.some(([x, y]) => a < y && b > x);
  const push = (start, end, spec) => {
    if (start < 0 || end <= start || overlaps(start, end)) return;
    taken.push([start, end]);
    spans.push({ start, end, spec });
  };

  // 1) @"quoted path" / @'quoted path' / @token
  const atRe = /(^|[\s([{,;])@(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'<>|,;]+))/g;
  let m;
  while ((m = atRe.exec(src))) {
    const spec = (m[2] || m[3] || m[4] || "").trim();
    if (!isImagePath(spec)) continue;
    const start = m.index + m[1].length;
    push(start, start + 1 + (m[2] || m[3] || m[4]).length + (m[2] || m[3] ? 2 : 0), spec);
  }

  // 2) quoted paths: "C:\My Photos\leaf.jpg" or '~/a.png'
  const qRe = /(["'])([^"'\n]+?\.(?:png|jpe?g|webp|gif|bmp))\1/gi;
  while ((m = qRe.exec(src))) {
    push(m.index, m.index + m[0].length, m[2].trim());
  }

  // 3) bare paths ending in an image extension (Windows drive or backslash paths included)
  const bareRe = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)?[^\s"'<>|,;()]+\.(?:png|jpe?g|webp|gif|bmp)\b/gi;
  while ((m = bareRe.exec(src))) {
    const raw = m[0];
    if (/^https?:\/\//i.test(raw)) continue;
    if (raw.includes("@")) continue; // e-mail / @mention already handled above
    // Skip e-mail-like / @mention leftovers already handled.
    const before = m.index > 0 ? src[m.index - 1] : "";
    if (before === "@" || /[A-Za-z0-9._%+-]/.test(before)) {
      // allow a preceding path separator or start; skip tokens glued to a word (e.g. "seeleaf.jpg"? no — only if it looks like an email domain)
      if (before !== "") {
        // e.g. "foo@bar.png" is an address; "path/leaf.jpg" the before is "/" so fine.
        if (/[A-Za-z0-9._%+-]/.test(before)) continue;
      }
    }
    push(m.index, m.index + raw.length, raw);
  }

  // Remove matched spans from the text, collapse whitespace.
  let cleaned = "";
  let cursor = 0;
  for (const sp of spans.slice().sort((a, b) => a.start - b.start)) {
    cleaned += src.slice(cursor, sp.start) + " ";
    cursor = sp.end;
  }
  cleaned += src.slice(cursor);
  cleaned = cleaned.replace(/[ \t]+/g, " ").replace(/\s+([?!.,;:])/g, "$1").replace(/\s{2,}/g, " ").trim();

  // Deduplicate while preserving order.
  const specs = [];
  const seen = new Set();
  for (const sp of spans.sort((a, b) => a.start - b.start)) {
    const key = sp.spec.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    specs.push(sp.spec);
  }
  return { text: cleaned, specs, hadRefs: spans.length > 0 };
}

/**
 * Build the OpenAI-compatible `content` for a user message.
 * No images -> plain string (unchanged behaviour). With images -> array of
 * { type: "text" } and { type: "image_url", image_url: { url: dataUrl } } parts.
 */
export function buildUserContent(text, images = []) {
  const body = String(text ?? "");
  const list = Array.isArray(images) ? images.filter((i) => i && i.dataUrl) : [];
  if (!list.length) return body;
  const parts = [];
  if (body.trim()) parts.push({ type: "text", text: body });
  for (const img of list) parts.push({ type: "image_url", image_url: { url: img.dataUrl } });
  return parts;
}

/** Compact metadata for JSON output / transcripts (no base64). */
export function slimImages(images = []) {
  return (images || []).map((i) => ({ filename: i.filename || "image", mime: i.mime || "", bytes: i.bytes || 0 }));
}

/** Friendly one-line list of pending photos, e.g. "📎 leaf.jpg · 1.2 MB, 📎 soil.png · 800 KB". */
export function attachmentLabels(images = []) {
  return (images || []).map((i) => i.label || `📎 ${i.filename} · ${humanBytes(i.bytes)}`).join("   ");
}

/** Extra guidance when a model rejects an image request (no VLM loaded). */
export function imageErrorHint(err, imageCount = 0) {
  if (!imageCount) return "";
  const msg = String(err?.message || err || "");
  if (/image|vision|multimodal|mmproj|multi-modal|does not support/i.test(msg)) {
    return "Attached photos need a vision-capable model — load a VLM in LM Studio (e.g. a Qwen-VL / Gemma 3 / Muse Glimmer build) and try again, or use /model to switch.";
  }
  return "";
}

export { EXT_RE };
