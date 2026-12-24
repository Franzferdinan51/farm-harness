// Pure-math farm calculators. No network except irrigation_advice (ET0)
// and gdd_forecast (forecast temps). All unit conversions are explicit.

import { ToolError, round1, round2, cToF, fToC, mmToIn } from "../util.js";
import { findBundled } from "./crops.js";
import { forecastHourlyTemps } from "./weather.js";

/** Plants in a bed from spacing, plus seed need allowing for germination. */
export function bedPlanner({ lengthFt, widthFt, crop = "", spacingIn = null, rowSpacingIn = null, germinationPct = 85 }) {
  if (!(lengthFt > 0) || !(widthFt > 0)) throw new ToolError("bed_planner needs lengthFt and widthFt > 0", "bad_args");
  let sp = spacingIn;
  let row = rowSpacingIn;
  let usedCrop = null;
  if (!sp || !row) {
    const c = findBundled(crop);
    if (!c) throw new ToolError(`Unknown crop "${crop}" and no spacing given. Pass spacingIn/rowSpacingIn.`, "bad_args");
    sp = c.spacingIn;
    row = c.rowSpacingIn;
    usedCrop = c.commonName;
  }
  const lengthIn = lengthFt * 12;
  const widthIn = widthFt * 12;
  const plantsPerRow = Math.max(1, Math.floor(lengthIn / sp));
  const rows = Math.max(1, Math.floor(widthIn / row));
  const plants = plantsPerRow * rows;
  const germ = Math.min(Math.max(germinationPct, 1), 100) / 100;
  const seedsNeeded = Math.ceil(plants / germ);
  return {
    ok: true,
    bed: { lengthFt, widthFt, areaSqFt: round1(lengthFt * widthFt) },
    crop: usedCrop || crop || null,
    spacingIn: sp,
    rowSpacingIn: row,
    plantsPerRow,
    rows,
    plants,
    seedsNeeded,
    germinationPct,
    note: "Counts plants by dividing bed dimensions by spacing (edge allowance not included). Plant 1-2 extra seeds for failures.",
  };
}

/** Solve a fertilizer blend: target N-P2O5-K2O % from products with known grades. */
export function fertilizerBlend(target, products) {
  // target: {n, p, k} percentages desired; products: [{name, n, p, k}] grades.
  // Solve least-squares-ish: if 2 products, solve exactly for the two largest
  // target nutrients; if 1 product, report limiting-nutrient rate; if 3, solve 3x3.
  if (!target || typeof target !== "object" || !Array.isArray(products) || !products.length) {
    throw new ToolError("fertilizer_blend needs target {n,p,k} and products [{name,n,p,k}]", "bad_args");
  }
  const t = [Number(target.n || 0), Number(target.p || 0), Number(target.k || 0)];
  const A = products.map((p) => [Number(p.n || 0), Number(p.p || 0), Number(p.k || 0)]);
  const names = products.map((p) => p.name || "product");

  if (products.length === 1) {
    // Rate (lb per 100 lb product basis: fraction of product needed to hit each nutrient)
    const rates = A[0].map((grade, i) => (t[i] > 0 && grade > 0 ? t[i] / grade : null));
    const limiting = rates.reduce((best, r, i) => (r !== null && (best === null || r < best.v) ? { i, v: r } : best), null);
    if (!limiting) throw new ToolError("Single product shares no nutrient with the target", "bad_args");
    const achieved = A[0].map((g) => round2(g * limiting.v));
    return {
      ok: true,
      method: "single product, limiting nutrient",
      product: names[0],
      fractionOfProduct: round2(limiting.v),
      achievedNPK: { n: achieved[0], p: achieved[1], k: achieved[2] },
      targetNPK: { n: t[0], p: t[1], k: t[2] },
      note: "Fraction = lb of product per 100 lb of final mix. Adjust to your total application rate; follow the product label.",
    };
  }

  // Solve A^T x = t where x = fractions of each product (mix fractions sum to 1 ideally).
  // Use normal equations via Gaussian elimination on A^T A x = A^T t.
  const m = products.length;
  const ATA = Array.from({ length: m }, () => Array(m).fill(0));
  const ATb = Array(m).fill(0);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      ATA[i][j] = A[i].reduce((s, g, r) => s + g * A[j][r], 0);
    }
    ATb[i] = A[i].reduce((s, g, r) => s + g * t[r], 0);
  }
  const x = solveLinear(ATA, ATb);
  if (!x || x.some((v) => !Number.isFinite(v))) {
    throw new ToolError("Could not solve blend — products may be collinear (same grade profile)", "unsolvable");
  }
  const achieved = [0, 1, 2].map((r) => round2(x.reduce((s, xi, i) => s + xi * A[i][r], 0)));
  return {
    ok: true,
    method: "least squares blend (fractions may not sum to exactly 1; normalize before use)",
    fractions: Object.fromEntries(names.map((n, i) => [n, round2(Math.max(0, x[i]))])),
    achievedNPK: { n: achieved[0], p: achieved[1], k: achieved[2] },
    targetNPK: { n: t[0], p: t[1], k: t[2] },
    note: "Check fractions are non-negative and sum to ~1.0 before mixing; follow product labels and local regulations.",
  };
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0, row = 0; col < n && row < n; col++, row++) {
    let sel = row;
    for (let i = row + 1; i < n; i++) if (Math.abs(M[i][col]) > Math.abs(M[sel][col])) sel = i;
    [M[row], M[sel]] = [M[sel], M[row]];
    if (Math.abs(M[row][col]) < 1e-12) return null;
    for (let i = 0; i < n; i++) {
      if (i === row) continue;
      const f = M[i][col] / M[row][col];
      for (let j = col; j <= n; j++) M[i][j] -= f * M[row][j];
    }
  }
  return M.map((r) => r[n] / r[n - 1]);
}

/** Accumulate growing degree days from hourly temps (C) for one base temp. */
export function accumulateGdd(times, tempsC, baseF) {
  const baseC = fToC(baseF);
  const byDay = new Map();
  for (let i = 0; i < times.length; i++) {
    const day = times[i].slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(tempsC[i]);
  }
  let total = 0;
  const daily = [];
  for (const [day, ts] of byDay) {
    const meanC = ts.reduce((a, b) => a + b, 0) / ts.length;
    const gdd = Math.max(0, meanC - baseC);
    total += gdd;
    daily.push({ date: day, meanTempF: round1(cToF(meanC)), gdd: round2(gdd) });
  }
  return { totalGdd: round2(total), daily };
}

export async function gddForecast(lat, lon, { crop = "", baseF = null, days = 16 } = {}) {
  let record = null;
  if (crop) record = findBundled(crop);
  const base = baseF ?? record?.gddBaseF ?? 50;
  const { times, tempsC } = await forecastHourlyTemps(lat, lon, { days });
  const { totalGdd, daily } = accumulateGdd(times, tempsC, base);
  const out = {
    ok: true,
    source: "Open-Meteo forecast (16-day max)",
    baseF: base,
    projectedGdd: totalGdd,
    daily,
    note: "Forecast GDD only covers the next 16 days. For a full season, re-run as the season progresses.",
  };
  if (record) {
    out.crop = record.commonName;
    out.gddToMaturityApprox = record.gddToMaturity;
    out.progressPct = round1(Math.min(100, (totalGdd / record.gddToMaturity) * 100));
  }
  return out;
}

/** Irrigation advice from ET0 + crop coefficient + soil water holding. */
export async function irrigationAdvice(lat, lon, { crop = "", growthStage = "mid", soil = "loam", days = 7 } = {}) {
  const fc = await weatherForecast(lat, lon, { days, units: "fahrenheit" });
  const kcMap = { initial: 0.4, development: 0.7, mid: 1.0, late: 0.75 };
  const kc = kcMap[growthStage] ?? 1.0;
  const soilCapMm = { sand: 50, loam: 100, clay: 140 }[soil] ?? 100;
  const daily = fc.daily.map((d) => {
    const et0 = d.et0Mm ?? 0;
    const etc = round2(et0 * kc);
    return { date: d.date, et0Mm: et0, etcMm: etc, etcInches: round2(mmToIn(etc)), minTempF: d.minTemp, maxTempF: d.maxTemp };
  });
  const totalEtcMm = round2(daily.reduce((s, d) => s + d.etcMm, 0));
  const depletionPct = round1((totalEtcMm / soilCapMm) * 100);
  return {
    ok: true,
    source: "Open-Meteo ET0",
    crop: crop || null,
    growthStage,
    kc,
    soil,
    daily,
    totalEtcMm,
    totalEtcInches: round2(mmToIn(totalEtcMm)),
    estimatedSoilWaterDepletionPct: depletionPct,
    advice: depletionPct >= 50
      ? "Soil water is depleting fast — irrigate soon (deep watering, morning)."
      : depletionPct >= 25
        ? "Moderate depletion — plan irrigation in the next few days."
        : "Soil water is comfortable for now — monitor.",
    note: "ETc = ET0 × Kc. Estimate only; check actual soil moisture before watering. Add rainfall credit when it occurs.",
  };
}

const UNIT_TABLE = {
  temperature: { F: (v) => v, C: (v) => fToC(v), K: (v) => fToC(v) + 273.15 },
  length: { ft: 12, in: 1, yd: 36, m: 39.3701, cm: 0.393701, mm: 0.0393701 },
  weight: { lb: 1, kg: 2.20462, oz: 0.0625, g: 0.00220462 },
  area: { "sqft": 1, acre: 43560, "sqm": 10.7639, "sqyd": 9 },
  volume: { gal: 1, qt: 0.25, pt: 0.125, cup: 0.0625, l: 0.264172, ml: 0.000264172 },
};

export function convertValue(value, from, to) {
  const dims = Object.entries(UNIT_TABLE).filter(([, table]) => from in table && to in table);
  if (!dims.length) throw new ToolError(`Cannot convert ${from} -> ${to}`, "bad_args");
  const [dim, table] = dims[0];
  if (dim === "temperature") {
    const c = from === "C" ? value : from === "K" ? value - 273.15 : fToC(value);
    return { ok: true, value: round2(to === "C" ? c : to === "K" ? c + 273.15 : cToF(c)), from, to, dimension: dim };
  }
  return { ok: true, value: round2((value * table[from]) / table[to]), from, to, dimension: dim };
}
