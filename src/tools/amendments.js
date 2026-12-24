// Offline soil-amendment calculators: compost ratios, lime, mulch.
// All estimates carry their assumptions on their sleeve — a soil test
// beats any formula here.

import { ToolError, round1, round2 } from "../util.js";

// Typical carbon:nitrogen ratios (extension guides).
const GREEN_MATERIALS = {
  "fresh grass clippings": 15,
  "food scraps": 15,
  "manure": 20,
  "green leaves": 25,
  "fresh veg trimmings": 15,
};
const BROWN_MATERIALS = {
  "dry leaves": 60,
  "straw": 80,
  "cardboard": 165,
  "shredded paper": 165,
  "wood chips": 300,
  "dry hay": 35,
};

function lookupRatio(table, name) {
  const key = Object.keys(table).find((k) => k.toLowerCase() === String(name).toLowerCase());
  if (!key) {
    throw new ToolError(
      `Unknown material "${name}". Known greens: ${Object.keys(GREEN_MATERIALS).join(", ")}. Known browns: ${Object.keys(BROWN_MATERIALS).join(", ")}.`,
      "bad_args",
    );
  }
  return { name: key, cn: table[key] };
}

export function compostRatio({ greenMaterial, greenVolumeCuFt = 1, brownMaterial, targetCN = 30 }) {
  const green = lookupRatio(GREEN_MATERIALS, greenMaterial);
  const brown = lookupRatio(BROWN_MATERIALS, brownMaterial);
  if (!(greenVolumeCuFt > 0)) throw new ToolError("greenVolumeCuFt must be > 0", "bad_args");
  // Mix carbon and nitrogen: C_green + C_brown = target * (N_green + N_brown)
  // Let green mass = 1 (volume proxy), brown mass = x. C = N * CN.
  // Solve: (green.cn * 1 + brown.cn * x) = target * (1 + x)  [per unit N=1 proxy]
  // => brown.cn * x - target * x = target - green.cn
  // => x = (target - green.cn) / (brown.cn - target)
  if (brown.cn <= targetCN) throw new ToolError("Brown material C:N is not above the target — cannot raise the mix ratio", "bad_args");
  if (green.cn >= targetCN) throw new ToolError("Green material C:N is already at/above target — no browns needed", "bad_args");
  const brownPerGreen = (targetCN - green.cn) / (brown.cn - targetCN);
  return {
    ok: true,
    green: { material: green.name, carbonNitrogen: green.cn },
    brown: { material: brown.name, carbonNitrogen: brown.cn },
    targetCN,
    brownVolumeCuFt: round2(brownPerGreen * greenVolumeCuFt),
    ratioByVolume: `${greenVolumeCuFt} cu ft ${green.name} : ${round2(brownPerGreen * greenVolumeCuFt)} cu ft ${brown.name}`,
    note: "Volumes are a proxy for mass; fluffy browns (straw, wood chips) hold more air than their weight suggests. Aim for a moist sponge, turn regularly, and expect 2-6 months for finished compost. Typical C:N values vary by source — these are common extension averages.",
  };
}

// Rough dolomitic-lime response: lb per 1000 sq ft per 1.0 pH unit,
// by texture (extension-rule-of-thumb, not a lab recommendation).
const LIME_PER_PH_UNIT = { sand: 100, sandy: 100, loam: 150, clay: 200, silt: 150 };

export function limeCalc({ currentPh, targetPh, soil = "loam", areaSqFt = 1000 }) {
  if (!(currentPh >= 3.5 && currentPh <= 8.5)) throw new ToolError("currentPh looks unrealistic (3.5-8.5 expected)", "bad_args");
  if (!(targetPh >= 3.5 && targetPh <= 8.5)) throw new ToolError("targetPh looks unrealistic (3.5-8.5 expected)", "bad_args");
  if (targetPh <= currentPh) {
    return {
      ok: true,
      note: "Target pH is not above current pH — no lime needed. To lower pH, use sulfur or acid-forming amendments; a soil test with buffer pH is the right way to plan that.",
      currentPh,
      targetPh,
    };
  }
  const factor = LIME_PER_PH_UNIT[String(soil).toLowerCase()] ?? LIME_PER_PH_UNIT.loam;
  const delta = targetPh - currentPh;
  const lbPer1000 = round1(delta * factor);
  const totalLb = round1((lbPer1000 * areaSqFt) / 1000);
  return {
    ok: true,
    source: "rule-of-thumb estimate (not a lab lime recommendation)",
    currentPh,
    targetPh,
    soil,
    deltaPh: round2(delta),
    lbPer1000SqFt: lbPer1000,
    totalLbForArea: totalLb,
    areaSqFt,
    note: "Real lime need depends on buffer pH, organic matter, and clay content — a lab soil test is far more reliable than this formula. Apply, water in, and retest in 6-12 months. Do not exceed label rates.",
  };
}

export function mulchCalc({ areaSqFt, depthIn = 3 }) {
  if (!(areaSqFt > 0)) throw new ToolError("areaSqFt must be > 0", "bad_args");
  if (!(depthIn > 0)) throw new ToolError("depthIn must be > 0", "bad_args");
  // 1 cubic yard = 27 cu ft. Volume = area * depth(in)/12.
  const cuFt = areaSqFt * (depthIn / 12);
  const cuYards = round2(cuFt / 27);
  const bags = Math.ceil((cuFt / 2) * 1.15); // 2 cu ft bags + 15% waste
  return {
    ok: true,
    areaSqFt,
    depthIn,
    cubicYards: cuYards,
    bags2CuFt: bags,
    note: "Keep mulch 2-3 inches deep, pulled back 2-3 inches from stems. Straw/mulch math assumes even coverage.",
  };
}
