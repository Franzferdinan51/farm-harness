// Homestead animal helpers: laying-hen feed/egg estimates and a
// red-flag symptom checker. Estimates only — animal health decisions
// belong with a vet.

import { ToolError, round1, round2 } from "../util.js";

// Approximate lay rate (%) by hen age in weeks (dual-purpose/brown layers).
const LAY_CURVE = [
  [18, 5], [20, 25], [22, 50], [24, 70], [26, 82], [28, 88], [30, 92],
  [36, 90], [44, 85], [52, 80], [64, 72], [76, 62], [88, 50], [104, 35],
];
function layRatePct(ageWeeks) {
  if (ageWeeks < LAY_CURVE[0][0]) return 0;
  for (let i = 1; i < LAY_CURVE.length; i++) {
    if (ageWeeks <= LAY_CURVE[i][0]) {
      const [w0, p0] = LAY_CURVE[i - 1];
      const [w1, p1] = LAY_CURVE[i];
      return round1(p0 + ((p1 - p0) * (ageWeeks - w0)) / (w1 - w0));
    }
  }
  return LAY_CURVE[LAY_CURVE.length - 1][1];
}

export function henFeed({ hens, ageWeeks = 26, laying = true, feedLbPerHenPerDay = 0.22 } = {}) {
  if (!(hens > 0)) throw new ToolError("hen_feed needs hens > 0", "bad_args");
  const rate = laying ? layRatePct(ageWeeks) : 0;
  return {
    ok: true,
    hens,
    ageWeeks,
    layRatePct: rate,
    expectedEggsPerDay: round2((hens * rate) / 100),
    feedLbPerDay: round2(hens * feedLbPerHenPerDay),
    feedLbPerWeek: round1(hens * feedLbPerHenPerDay * 7),
    waterGallonsPerDayApprox: round1(hens * 0.1),
    note: "Lay-rate curve is an approximation for typical brown layers. Watch body condition — increase feed if hens look thin, decrease if they are getting fat and laying poorly. Use a layer ration at point of lay; chicks need a starter ration.",
  };
}

const RED_FLAGS = [
  { keys: ["breathing", "gasping", "open mouth", "labored", "wheeze"], advice: "Breathing difficulty — isolate and contact a vet promptly." },
  { keys: ["not eating", "won't eat", "refusing food", "lethargic", "floppy"], advice: "Not eating / lethargic — check water access, isolate if ill, contact a vet." },
  { keys: ["bloody", "blood", "poop blood", "diarrhea", "pale comb"], advice: "Blood in droppings or pale comb — vet promptly; check for parasites and water/feed issues." },
  { keys: ["egg bound", "straining", "swollen", "laying problem"], advice: "Egg-binding signs — vet promptly; do not give antibiotics without diagnosis." },
  { keys: ["seizure", "twitching", "bent neck", "torticollis"], advice: "Nervous signs — vet promptly." },
  { keys: ["swollen face", "snotting", "nasal"], advice: "Respiratory signs — isolate the bird, keep others observed, vet promptly." },
  { keys: ["broken leg", "fracture", "limping"], advice: "Injury/lameness — confine, rest, and get a vet to check for fracture." },
];

export function animalRedFlags({ species = "", symptoms = [] } = {}) {
  if (!Array.isArray(symptoms) || !symptoms.length) {
    throw new ToolError("animal_red_flags needs symptoms, e.g. ['lethargic', 'not eating']", "bad_args");
  }
  const hay = symptoms.join(" ").toLowerCase();
  const hits = RED_FLAGS.filter((r) => r.keys.some((k) => hay.includes(k)));
  return {
    ok: true,
    species,
    symptoms,
    redFlags: hits.map((h) => h.advice),
    verdict: hits.length
      ? "Red-flag signs present — see a vet promptly and isolate the animal if it is ill."
      : "No red-flag signs matched. Keep observing; record symptoms with journal_add. If the animal worsens, see a vet.",
    note: "This is a triage checklist, not a diagnosis. When in doubt, a vet beats guessing.",
  };
}
