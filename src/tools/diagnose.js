// Rule-based plant diagnosis from the bundled symptom KB.
// Scores entries by symptom-keyword overlap + leaf-age / pattern hints.
// Output is a ranked possibility list — never a certainty.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ToolError, keywordScore } from "../util.js";

const KB_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "knowledge", "diagnosis.json");
let kbCache = null;
function kb() {
  if (!kbCache) kbCache = JSON.parse(readFileSync(KB_PATH, "utf8")).entries;
  return kbCache;
}

export function scoreEntry(entry, { symptoms = [], leafAge = "", pattern = "", crop = "" }) {
  const hay = `${entry.title} ${entry.signs.join(" ")} ${entry.symptoms.join(" ")}`;
  let score = keywordScore(symptoms.join(" "), hay);
  // Boost when the user's symptom words appear in the entry's symptom list.
  for (const s of symptoms) {
    const sl = String(s).toLowerCase();
    if (entry.symptoms.some((k) => sl.includes(k) || k.includes(sl))) score += 2;
  }
  if (leafAge && entry.leafAge === leafAge) score += 2;
  if (leafAge && entry.leafAge === "both") score += 0.5;
  if (pattern && entry.pattern.toLowerCase().includes(String(pattern).toLowerCase())) score += 2;
  return score;
}

export function diagnosePlant({ crop = "", symptoms = [], leafAge = "", pattern = "", notes = "" }) {
  if (!Array.isArray(symptoms) || symptoms.length === 0) {
    throw new ToolError("diagnose_plant needs at least one symptom, e.g. symptoms: ['yellow leaves', 'brown edges']", "bad_args");
  }
  const scored = kb()
    .map((e) => ({ entry: e, score: scoreEntry(e, { symptoms, leafAge, pattern, crop }) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);
  if (!scored.length) {
    return {
      ok: true,
      crop,
      matches: [],
      message: "No KB entry matched those symptoms. Describe where the damage is (new vs old leaves, one side, fruit, stem), when it started, and recent weather/watering — or check with a local extension service.",
      disclaimer: "Rule-based possibilities only. Confirm visually; a photo and a soil test help most.",
    };
  }
  return {
    ok: true,
    crop,
    matches: scored.map(({ entry, score }) => ({
      title: entry.title,
      kind: entry.kind,
      severity: entry.severity,
      score,
      signs: entry.signs,
      firstAid: entry.firstAid,
      confirm: entry.confirm,
      doNot: entry.doNot,
    })),
    disclaimer: "These are symptom-based possibilities, not a confirmed diagnosis. Prefer cultural/organic first steps. Do not use chemical products without reading the label; confirm severe or spreading problems with a local extension service.",
  };
}
