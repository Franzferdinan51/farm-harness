// First-run / on-demand setup wizard: asks where the grower is, resolves the
// place with Open-Meteo geocoding (any country), picks country-appropriate
// units, explains which national data sources will be used, and saves it all
// to ~/.farm-harness/config.json. Zero dependencies (node:readline/promises).

import { createInterface } from "node:readline/promises";
import process from "node:process";
import { geocode } from "./tools/weather.js";
import { setConfigValue, loadConfig } from "./config.js";
import { defaultUnitsFor, dataSourcesSummary, countryName, hemisphereFor, normalizeCountryCode, alertRouting } from "./region.js";

const CANCEL = new Set(["q", "quit", "exit", "cancel"]);

export function formatPlaceLabel(hit) {
  const parts = [hit.name];
  if (hit.admin1 && hit.admin1 !== hit.name) parts.push(hit.admin1);
  if (hit.country) parts.push(hit.country);
  return parts.join(", ");
}

export function parseUnitsAnswer(answer, fallback) {
  const a = String(answer || "").trim().toLowerCase();
  if (!a) return fallback;
  if (["1", "f", "fahrenheit", "imperial"].includes(a)) return "fahrenheit";
  if (["2", "c", "celsius", "metric", "centigrade"].includes(a)) return "celsius";
  return null;
}

/**
 * Run the wizard. io streams are injectable for tests; `geocoder` defaults to
 * the real Open-Meteo geocode and returns { ok, results: [...] }.
 * Non-interactive path: flags.place + flags.yes (and optional flags.units).
 * Returns { ok, cancelled?, ...saved keys }.
 */
export async function runSetupWizard({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  flags = {},
  geocoder = geocode,
} = {}) {
  const write = (s = "") => output.write(`${s}\n`);
  const nonInteractive = Boolean(flags.yes && flags.place);

  let rl = null;
  let it = null;
  if (!nonInteractive) {
    rl = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
    // Consume lines through the async iterator from the start so piped input
    // (text arriving before a prompt is shown) is buffered, not dropped.
    it = rl[Symbol.asyncIterator]();
  }
  const ask = async (q) => {
    output.write(q);
    if (!it) return "";
    const { value, done } = await it.next();
    if (done) return "q"; // EOF = cancel
    return String(value ?? "").trim();
  };
  const close = () => {
    try {
      rl?.close();
    } catch {
      /* ignore */
    }
  };

  try {
    if (!nonInteractive) {
      write("");
      write("  Farm Harness setup — let's point it at your part of the world.");
      write("  Your answers are saved to ~/.farm-harness/config.json (never any secrets).");
      write("  Type q to cancel.");
      write("");
    }

    // 1. Place -> geocode -> pick
    let hit = null;
    let query = String(flags.place || "").trim();
    while (!hit) {
      if (!query) {
        const a = await ask("Where are you growing? Town, city, postcode (e.g. 'Dayton, Ohio', 'Sydney', 'Nairobi'): ");
        if (CANCEL.has(a.toLowerCase()) || a === "" && !rl) {
          close();
          write("Setup cancelled — nothing saved.");
          return { ok: false, cancelled: true };
        }
        query = a;
        if (CANCEL.has(a.toLowerCase())) {
          close();
          write("Setup cancelled — nothing saved.");
          return { ok: false, cancelled: true };
        }
        if (!query) continue;
      }
      let g;
      try {
        g = await geocoder(query, { count: 5, country: flags.country || "" });
      } catch (err) {
        close();
        return { ok: false, error: `Geocoding failed (${err.message}). Check the internet connection and try again.` };
      }
      let results = g.results || [];
      if (flags.countryCode) {
        const cc = normalizeCountryCode(flags.countryCode);
        const filtered = results.filter((r) => normalizeCountryCode(r.countryCode || r.country_code) === cc);
        if (filtered.length) results = filtered;
      }
      if (!results.length) {
        if (nonInteractive) {
          close();
          return { ok: false, error: `No place found for "${query}". Try adding the country, e.g. "${query}, <country>".` };
        }
        write(`  No match for "${query}". Try adding a country (e.g. "Orange, Australia").`);
        query = "";
        continue;
      }
      if (results.length === 1 || nonInteractive) {
        hit = results[0];
        break;
      }
      write("");
      results.forEach((r, i) => {
        const label = formatPlaceLabel(r);
        const extra = [r.countryCode || r.country_code, r.timezone].filter(Boolean).join(" · ");
        write(`  ${i + 1}. ${label}  (${Number(r.latitude).toFixed(2)}, ${Number(r.longitude).toFixed(2)}${extra ? " · " + extra : ""})`);
      });
      const pick = await ask(`Which one? [1-${results.length}] or press Enter for 1 (or type a new place): `);
      if (CANCEL.has(pick.toLowerCase())) {
        close();
        write("Setup cancelled — nothing saved.");
        return { ok: false, cancelled: true };
      }
      if (!pick) {
        hit = results[0];
      } else if (/^\d+$/.test(pick) && Number(pick) >= 1 && Number(pick) <= results.length) {
        hit = results[Number(pick) - 1];
      } else if (/^\d+$/.test(pick)) {
        write(`  Enter a number from 1 to ${results.length}.`);
      } else {
        query = pick; // treat as a new search
      }
    }

    const code = normalizeCountryCode(hit.countryCode || hit.country_code);
    const country = hit.country || countryName(code);
    const place = formatPlaceLabel(hit);
    const timezone = hit.timezone || "";
    const latitude = Number(hit.latitude);
    const longitude = Number(hit.longitude);
    const hemi = hemisphereFor(latitude);

    // 2. Units
    const suggested = defaultUnitsFor(code);
    let units = flags.units ? parseUnitsAnswer(flags.units, suggested) : null;
    if (flags.units && !units) {
      close();
      return { ok: false, error: `--units must be fahrenheit or celsius` };
    }
    if (!units && !nonInteractive) {
      write("");
      write(`  Found: ${place}  (${Math.abs(latitude).toFixed(2)}°${latitude < 0 ? "S" : "N"} ${Math.abs(longitude).toFixed(2)}°${longitude < 0 ? "W" : "E"}${timezone ? ", " + timezone : ""})`);
      const labels = { fahrenheit: "Fahrenheit / inches", celsius: "Celsius / mm" };
      const other = suggested === "celsius" ? "fahrenheit" : "celsius";
      const a = await ask(`  Units? [Enter] = ${labels[suggested]} (default for ${country || code || "this country"}) · type "m" for ${labels[other]}: `);
      if (CANCEL.has(a.toLowerCase())) {
        close();
        write("Setup cancelled — nothing saved.");
        return { ok: false, cancelled: true };
      }
      units = parseUnitsAnswer(a, suggested) || (a.toLowerCase() === "m" ? other : null);
      if (!units) units = suggested;
    }
    units = units || suggested;
    close();

    // 3. Save (place, country, countryCode, latitude, longitude, timezone, units)
    setConfigValue("place", place, env);
    setConfigValue("country", country || "", env);
    setConfigValue("countryCode", code || "", env);
    setConfigValue("latitude", latitude, env);
    setConfigValue("longitude", longitude, env);
    setConfigValue("timezone", timezone || "", env);
    setConfigValue("units", units, env);

    if (!nonInteractive) {
      write("");
      write(`  ✓ Saved: ${place}`);
      write(`    Country: ${country || "(unknown)"}${code ? " (" + code + ")" : ""} · hemisphere: ${hemi || "?"} · units: ${units}`);
      write("");
      write("  Data sources for your country:");
      for (const line of dataSourcesSummary(code, latitude, longitude).split("\n")) write(`    · ${line}`);
      const routing = alertRouting(code, latitude, longitude);
      if (routing.provider === "none" && routing.note) write(`    ${routing.note}`);
      write("");
      write("  Tip: change it any time with `farm-harness setup`, `farm-harness config set place …`,");
      write("       or inside the app with /place set <place>. Add sensors later with `farm-harness sensors add`.");
      write("");
      write("  Ready. Run `farm-harness` to start.");
      write("");
    }
    return { ok: true, place, country, countryCode: code, latitude, longitude, timezone, hemisphere: hemi, units };
  } finally {
    close();
  }
}

/** True when the user has no saved location yet (no place and no coordinates). */
export function needsSetup(cfg = {}) {
  const hasPlace = Boolean(String(cfg.place || "").trim());
  const hasCoords = Number.isFinite(Number(cfg.latitude)) && Number.isFinite(Number(cfg.longitude)) && cfg.latitude !== null && cfg.latitude !== "" && cfg.longitude !== null && cfg.longitude !== "";
  return !hasPlace && !hasCoords;
}

export function hasConfigFile(env = process.env) {
  return loadConfig(env).values && Object.keys(loadConfig(env).values).length > 0;
}
