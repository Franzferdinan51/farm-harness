// Grow-room / homegrower calculators (ported in spirit from CannaAI):
// VPD, light integral (DLI), ventilation, energy cost, and harvest
// wet-to-dry math. All offline, pure arithmetic, with assumptions stated.

import { ToolError, round1, round2, addDays, todayISO } from "../util.js";

const toGrams = (value, unit = "g") => {
  const u = String(unit).toLowerCase();
  if (u === "g" || u === "gram" || u === "grams") return value;
  if (u === "kg" || u === "kilogram" || u === "kilograms") return value * 1000;
  if (u === "oz" || u === "ounce" || u === "ounces") return value * 28.3495;
  if (u === "lb" || u === "lbs" || u === "pound" || u === "pounds") return value * 453.592;
  throw new ToolError(`Unknown weight unit "${unit}" (use g, oz, lb, kg)`, "bad_args");
};

/** Saturation vapour pressure (kPa) — Tetens equation. */
const satVp = (tempC) => 0.61078 * Math.exp((17.27 * tempC) / (tempC + 237.3));

export const VPD_BANDS = {
  seedling: { low: 0.4, high: 0.8, label: "seedlings / cuttings" },
  vegetative: { low: 0.8, high: 1.1, label: "vegetative growth" },
  flowering: { low: 1.0, high: 1.5, label: "flowering / fruiting" },
  fruiting: { low: 0.9, high: 1.4, label: "fruiting" },
  ripening: { low: 1.2, high: 1.6, label: "late flower / ripening" },
  general: { low: 0.8, high: 1.2, label: "general plants" },
};

/**
 * Vapour pressure deficit from temperature + relative humidity, with a leaf
 * temperature offset (leaf surfaces usually run cooler than air under light).
 */
export function vpdCalc({ tempF = null, tempC = null, humidityPct, leafTempOffsetF = 2, stage = "" } = {}) {
  let tC;
  if (tempC !== null && tempC !== undefined && tempC !== "") tC = Number(tempC);
  else if (tempF !== null && tempF !== undefined && tempF !== "") tC = ((Number(tempF) - 32) * 5) / 9;
  else throw new ToolError("vpd needs tempF or tempC", "bad_args");
  if (!Number.isFinite(tC) || tC < -20 || tC > 60) throw new ToolError("Temperature looks unrealistic (-20 to 60°C)", "bad_args");
  const rh = Number(humidityPct);
  if (!Number.isFinite(rh) || rh <= 0 || rh > 100) throw new ToolError("humidityPct must be between 1 and 100", "bad_args");
  const offsetF = Number(leafTempOffsetF ?? 2) || 0;
  const leafC = tC - offsetF / 1.8;
  const airEs = satVp(tC);
  const leafEs = satVp(leafC);
  const vpdKpa = round2(leafEs * (1 - rh / 100));
  const airVpdKpa = round2(airEs * (1 - rh / 100));
  // Magnus dew point
  const gamma = Math.log(rh / 100) + (17.27 * tC) / (237.3 + tC);
  const dewC = (237.3 * gamma) / (17.27 - gamma);
  const band = VPD_BANDS[String(stage || "").toLowerCase()] || VPD_BANDS.general;

  let status = "in range";
  let advice;
  if (vpdKpa < band.low) {
    status = "too low";
    advice = "VPD is low: air is humid relative to the canopy. Increase airflow or ventilation, reduce humidity, or warm the room slightly — persistently low VPD slows transpiration and invites moulds.";
  } else if (vpdKpa > band.high) {
    status = "too high";
    advice = "VPD is high: the air is pulling water out of leaves faster than roots can supply. Raise humidity, lower temperature, water deeply, or shade — plants may close stomata and stall.";
  } else {
    advice = "VPD is in the comfortable range for this stage — transpiration and nutrient flow should be steady.";
  }

  return {
    ok: true,
    source: "calculated (Tetens vapour-pressure equation)",
    tempC: round1(tC),
    tempF: round1((tC * 9) / 5 + 32),
    leafTempOffsetF: offsetF,
    leafTempF: round1((leafC * 9) / 5 + 32),
    humidityPct: rh,
    vpdKpa,
    airVpdKpa,
    dewPointC: round1(dewC),
    dewPointF: round1((dewC * 9) / 5 + 32),
    stage: band.label,
    bandKpa: { low: band.low, high: band.high },
    status,
    advice,
    note: "Leaf VPD assumes the leaf surface is leafTempOffsetF cooler than the air (default 2°F); pass leafTempOffsetF: 0 for air VPD. Bands are common indoor/greenhouse guidelines, not a rule for every crop.",
  };
}

export const DLI_TARGETS = [
  { name: "leafy greens / lettuce", low: 12, high: 16 },
  { name: "herbs / greens", low: 15, high: 25 },
  { name: "tomatoes, peppers, fruiting crops", low: 20, high: 30 },
  { name: "high-light crops (corn, melons, flowering crops)", low: 30, high: 45 },
];

/**
 * Daily light integral: DLI (mol/m²/day) = PPFD (µmol/m²/s) × hours × 0.0036.
 */
export function dliCalc({ ppfd, hoursPerDay, targetDli = null, crop = "" } = {}) {
  const ppfdN = Number(ppfd);
  const hoursN = Number(hoursPerDay);
  if (!Number.isFinite(ppfdN) || ppfdN <= 0) throw new ToolError("dli needs ppfd > 0 (µmol/m²/s at canopy)", "bad_args");
  if (!Number.isFinite(hoursN) || hoursN <= 0 || hoursN > 24) throw new ToolError("hoursPerDay must be between 1 and 24", "bad_args");
  const dli = round2(ppfdN * hoursN * 0.0036);
  const target = targetDli === null || targetDli === undefined ? null : Number(targetDli);
  let status = null;
  let advice = null;
  if (target && Number.isFinite(target)) {
    if (dli < target * 0.85) {
      status = "below target";
      advice = `Increase hours, raise PPFD, or move the light closer to canopy (keep manufacturer distance). Need ~${round1(target / (ppfdN * 0.0036))} h at ${ppfdN} PPFD.`;
    } else if (dli > target * 1.15) {
      status = "above target";
      advice = `Light may be more than needed (${dli} mol/m²/day vs ${target}); reduce hours or dim if you see bleaching, edge curl, or light stress.`;
    } else {
      status = "on target";
      advice = "DLI is on target.";
    }
  }
  return {
    ok: true,
    source: "calculated (DLI = PPFD × hours × 0.0036)",
    ppfd: ppfdN,
    hoursPerDay: hoursN,
    dliMolM2Day: dli,
    ...(crop ? { crop } : {}),
    ...(target ? { targetDli: target, status, advice } : {}),
    referenceTargets: DLI_TARGETS,
    hoursNeeded: target ? round1(target / (ppfdN * 0.0036)) : undefined,
    ppfdNeededForTarget: target ? Math.round(target / (hoursN * 0.0036)) : undefined,
    note: "PPFD is measured at the canopy top, not at the light. Outdoor full sun is roughly 30-60 mol/m²/day. Targets are common horticulture guidelines.",
  };
}

export const VENTILATION_PRESETS = {
  grow_tent: { airChangesPerHour: 60, label: "grow tent / grow room (1 exchange per minute)" },
  grow_room: { airChangesPerHour: 60, label: "grow room (1 exchange per minute)" },
  greenhouse: { airChangesPerHour: 60, label: "greenhouse (1 exchange per minute; more in summer)" },
  coop: { airChangesPerHour: 8, label: "chicken coop (8 exchanges per hour, summer/warmer)" },
  coop_winter: { airChangesPerHour: 4, label: "chicken coop (winter: 4 exchanges per hour, still ventilated)" },
  barn: { airChangesPerHour: 10, label: "barn / livestock shed" },
  drying_room: { airChangesPerHour: 6, label: "drying / curing room" },
};

export function ventilationCalc({ lengthFt, widthFt, heightFt, spaceType = "grow_tent", airChangesPerHour = null, fanCfm = null } = {}) {
  const L = Number(lengthFt);
  const W = Number(widthFt);
  const H = Number(heightFt);
  if (!(L > 0) || !(W > 0) || !(H > 0)) throw new ToolError("ventilation needs lengthFt, widthFt and heightFt > 0", "bad_args");
  const preset = VENTILATION_PRESETS[String(spaceType).toLowerCase()] || VENTILATION_PRESETS.grow_tent;
  const ach = airChangesPerHour !== null && airChangesPerHour !== undefined && airChangesPerHour !== "" ? Number(airChangesPerHour) : preset.airChangesPerHour;
  if (!(ach > 0)) throw new ToolError("airChangesPerHour must be > 0", "bad_args");
  const volumeCuFt = round1(L * W * H);
  const cfmNeeded = round1((volumeCuFt * ach) / 60);
  const recommendedFanCfm = Math.ceil(cfmNeeded * 1.25);
  const out = {
    ok: true,
    source: "calculated (volume × air changes per hour ÷ 60)",
    dimensionsFt: { length: L, width: W, height: H },
    volumeCuFt,
    spaceType: preset.label,
    airChangesPerHour: ach,
    cfmNeeded,
    recommendedFanCfm,
    note: "Size the fan at the recommended CFM (25% margin for filters and duct bends). Add more for carbon filters and long runs of ducting. Coop ventilation also needs protected high vents year-round.",
  };
  if (fanCfm !== null && fanCfm !== undefined && fanCfm !== "" && Number(fanCfm) > 0) {
    const f = Number(fanCfm);
    out.withFan = {
      fanCfm: f,
      airChangesPerHourAchieved: round1((f * 60) / volumeCuFt),
      secondsPerExchange: round1((volumeCuFt / f) * 60),
      verdict: f >= cfmNeeded ? "sufficient" : "undersized",
    };
  }
  return out;
}

/**
 * Electricity + input cost for a grow / brood cycle, optionally per yield.
 */
export function growCostCalc({ watts, hoursPerDay = 18, days = 70, ratePerKwh = 0.15, suppliesCost = 0, otherKwh = 0, yieldAmount = null, yieldUnit = "g" } = {}) {
  const w = Number(watts);
  if (!(w > 0)) throw new ToolError("grow_cost needs watts > 0 (light + fan + other equipment)", "bad_args");
  const h = Number(hoursPerDay);
  const d = Number(days);
  const rate = Number(ratePerKwh);
  if (!(h > 0) || h > 24) throw new ToolError("hoursPerDay must be 1-24", "bad_args");
  if (!(d > 0)) throw new ToolError("days must be > 0", "bad_args");
  if (!(rate >= 0)) throw new ToolError("ratePerKwh must be >= 0", "bad_args");
  const kwh = round2((w / 1000) * h * d + Number(otherKwh || 0));
  const energyCost = round2(kwh * rate);
  const totalCost = round2(energyCost + Number(suppliesCost || 0));
  const sources = "calculated (watts ÷ 1000 × hours × days × $/kWh) + supplies";
  const out = {
    ok: true,
    source: sources,
    watts: w,
    hoursPerDay: h,
    days: d,
    ratePerKwh: rate,
    kWh: kwh,
    energyCost: energyCost,
    suppliesCost: Number(suppliesCost || 0),
    totalCost,
    note: "Use your real utility rate (including delivery charges) from your bill. Fans, pumps, dehuey and heat add to watts — sum them or add otherKwh.",
  };
  if (yieldAmount !== null && yieldAmount !== undefined && yieldAmount !== "" && Number(yieldAmount) > 0) {
    const grams = toGrams(Number(yieldAmount), yieldUnit);
    out.yield = { amount: Number(yieldAmount), unit: yieldUnit, grams: round1(grams) };
    out.costPerGram = round2(totalCost / grams);
    out.costPerOz = round2(totalCost / (grams / 28.3495));
    out.costPerLb = round2(totalCost / (grams / 453.592));
    out.perUnitNote = "Cost per unit divides all inputs by harvested weight; include seedlings, seed, soil and nutrients in suppliesCost for the true number.";
  }
  return out;
}

/**
 * Harvest wet→dry estimate, per-plant yield, and drying/curing timeline.
 */
export function harvestCalc({ wetWeight, wetUnit = "g", dryRatioPct = 22, plants = null, dryDays = 12, cureWeeks = 3, harvestDate = null } = {}) {
  const w = Number(wetWeight);
  if (!(w > 0)) throw new ToolError("harvest_calc needs wetWeight > 0", "bad_args");
  if (!/^(g|gram|grams|oz|ounce|ounces|lb|lbs|pound|pounds|kg|kilogram|kilograms)$/i.test(String(wetUnit))) {
    throw new ToolError(`Unknown weight unit "${wetUnit}" (use g, oz, lb, kg)`, "bad_args");
  }
  const ratio = Number(dryRatioPct);
  if (!(ratio >= 5 && ratio <= 60)) throw new ToolError("dryRatioPct should be between 5 and 60 (% of wet weight that remains dry)", "bad_args");
  const wetG = toGrams(w, wetUnit);
  const dryG = (wetG * ratio) / 100;
  const dd = Number(dryDays) > 0 ? Number(dryDays) : 12;
  const cw = Number(cureWeeks) >= 0 ? Number(cureWeeks) : 3;
  const start = harvestDate && /^\d{4}-\d{2}-\d{2}$/.test(harvestDate) ? harvestDate : todayISO();
  const dryEnd = addDays(start, Math.round(dd));
  const cureEnd = addDays(dryEnd, Math.round(cw * 7));
  const out = {
    ok: true,
    source: "estimate (wet weight × dry ratio)",
    wetWeightG: round1(wetG),
    dryRatioPct: ratio,
    estimatedDryWeightG: round1(dryG),
    estimatedDryWeightOz: round2(dryG / 28.3495),
    estimatedDryWeightLb: round2(dryG / 453.592),
    timeline: {
      harvestDate: start,
      drying: `${start} → ${dryEnd} (${Math.round(dd)} days)`,
      curing: `${dryEnd} → ${cureEnd} (${cw} weeks)`,
      readyDate: cureEnd,
    },
    note: "Flowers and dense buds usually finish at ~20-25% of wet weight; leafy herbs ~15-25%. Weigh after stems snap. Dry at roughly 60°F and 60% RH with airflow, then cure in sealed jars, burping daily the first week and every few days after.",
  };
  if (plants !== null && plants !== undefined && Number(plants) > 0) {
    out.plants = Number(plants);
    out.wetPerPlantG = round1(wetG / Number(plants));
    out.dryPerPlantG = round1(dryG / Number(plants));
  }
  return out;
}
