// Country / region awareness: which national data sources apply where.
// Used by the setup wizard, slash commands, tools and the system prompt so a
// grower in Australia, Kenya or Norway never silently gets US-only data.

export const US_CODES = new Set(["US", "PR", "VI", "GU", "AS", "MP"]);
export const FAHRENHEIT_COUNTRIES = new Set(["US", "PR", "VI", "GU", "AS", "MP", "LR", "MM"]);

/** Meteoalarm (Europe) Atom feed slugs by ISO-3166 alpha-2 country code. */
export const METEOALARM_SLUGS = {
  AT: "austria", BE: "belgium", BG: "bulgaria", HR: "croatia", CY: "cyprus", CZ: "czech-republic",
  DK: "denmark", EE: "estonia", FI: "finland", FR: "france", DE: "germany", GR: "greece",
  HU: "hungary", IS: "iceland", IE: "ireland", IT: "italy", LV: "latvia", LT: "lithuania",
  LU: "luxembourg", MT: "malta", NL: "netherlands", NO: "norway", PL: "poland", PT: "portugal",
  RO: "romania", SK: "slovakia", SI: "slovenia", ES: "spain", SE: "sweden", CH: "switzerland",
  GB: "united-kingdom",
};

const COUNTRY_NAMES = {
  US: "United States", CA: "Canada", GB: "United Kingdom", AU: "Australia", NZ: "New Zealand",
  IE: "Ireland", FR: "France", DE: "Germany", ES: "Spain", IT: "Italy", PT: "Portugal",
  NL: "Netherlands", BE: "Belgium", CH: "Switzerland", AT: "Austria", SE: "Sweden", NO: "Norway",
  DK: "Denmark", FI: "Finland", PL: "Poland", CZ: "Czechia", GR: "Greece", JP: "Japan",
  CN: "China", IN: "India", BR: "Brazil", AR: "Argentina", MX: "Mexico", ZA: "South Africa",
  KE: "Kenya", NG: "Nigeria", PH: "Philippines", ID: "Indonesia", TH: "Thailand", VN: "Vietnam",
  RU: "Russia", UA: "Ukraine", TR: "Turkey", IL: "Israel", AE: "United Arab Emirates",
};

export function normalizeCountryCode(code) {
  return String(code || "").trim().toUpperCase();
}

export function countryName(code) {
  const c = normalizeCountryCode(code);
  return COUNTRY_NAMES[c] || c || "";
}

/** Default units for a country: US/territories/Liberia/Myanmar -> Fahrenheit, else Celsius. */
export function defaultUnitsFor(countryCode) {
  return FAHRENHEIT_COUNTRIES.has(normalizeCountryCode(countryCode)) ? "fahrenheit" : "celsius";
}

export function hemisphereFor(lat) {
  const v = Number(lat);
  if (!Number.isFinite(v)) return null;
  return v < 0 ? "south" : "north";
}

/** Rough CONUS bounding box used only when no country code is known. */
export function inConus(lat, lon) {
  const la = Number(lat);
  const lo = Number(lon);
  return Number.isFinite(la) && Number.isFinite(lo) && la >= 24 && la <= 50 && lo >= -125 && lo <= -66;
}

/**
 * Which official weather-alert feed applies to a coordinate / country.
 * Returns { provider, label, slug?, note? }:
 *   nws        - US National Weather Service (api.weather.gov)
 *   eccc       - Environment and Climate Change Canada (GeoMet)
 *   meteoalarm - EUMETNET Meteoalarm Atom feeds (Europe)
 *   none       - no keyless official feed wired; tools say so honestly
 */
export function alertRouting(countryCode, lat = null, lon = null) {
  const code = normalizeCountryCode(countryCode);
  if (US_CODES.has(code) || (!code && inConus(lat, lon))) {
    return { provider: "nws", label: "US National Weather Service (NWS)" };
  }
  if (code === "CA") {
    return { provider: "eccc", label: "Environment and Climate Change Canada (GeoMet weather alerts)" };
  }
  const slug = METEOALARM_SLUGS[code];
  if (slug) {
    return {
      provider: "meteoalarm",
      label: "Meteoalarm (European national weather services)",
      slug,
      note: "National feed: entries name warning areas; check whether your district is listed.",
    };
  }
  return {
    provider: "none",
    label: "no official alert feed wired",
    note: code
      ? `No keyless official alert feed is wired for ${countryName(code)} yet. Check your national meteorological service directly (and weather_forecast for the outlook).`
      : "Country unknown (run `farm-harness setup` or save /place set <place>) and this coordinate is outside the US — no official alert feed selected.",
  };
}

/** Where each data domain comes from for this country. */
export function dataSources(countryCode, lat = null, lon = null) {
  const code = normalizeCountryCode(countryCode);
  const us = US_CODES.has(code) || (!code && inConus(lat, lon));
  const routing = alertRouting(code, lat, lon);
  return {
    weather: "Open-Meteo (global)",
    officialForecast: us ? "NWS api.weather.gov (US only)" : "not available — Open-Meteo forecast used",
    alerts: routing.label,
    alertsProvider: routing.provider,
    frostZone: us
      ? "USDA zone + frost normals (CropGraph, US)"
      : "computed from ERA5 climate normals (global; not an official national zone map)",
    soil: us ? "USDA NRCS SSURGO survey (US)" : "ISRIC SoilGrids 250 m (global)",
    crops: "CropGraph + bundled 48-crop catalog (global)",
  };
}

/** Human summary shown by the wizard / doctor. */
export function dataSourcesSummary(countryCode, lat = null, lon = null) {
  const s = dataSources(countryCode, lat, lon);
  return [
    `Weather forecast: ${s.weather}`,
    `Official forecast: ${s.officialForecast}`,
    `Weather alerts: ${s.alerts}`,
    `Frost dates & hardiness zone: ${s.frostZone}`,
    `Soil profile: ${s.soil}`,
  ].join("\n");
}

function coordText(lat, lon) {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return "";
  return `${Math.abs(la).toFixed(2)}°${la < 0 ? "S" : "N"} ${Math.abs(lo).toFixed(2)}°${lo < 0 ? "W" : "E"}`;
}

/**
 * Location block injected into the system prompt so the model knows the
 * grower's place, units and which national sources apply (and never assumes US).
 */
export function locationBrief(cfg = {}) {
  const hasPlace = Boolean(cfg.place);
  const hasCoords = Number.isFinite(Number(cfg.latitude)) && Number.isFinite(Number(cfg.longitude)) && cfg.latitude !== "" && cfg.longitude !== "";
  if (!hasPlace && !hasCoords) {
    return "The grower has not set a location yet. If a question depends on place, ask for a town/city (and country if ambiguous) or use geocode — do not assume a US location.";
  }
  const code = normalizeCountryCode(cfg.countryCode);
  const hemi = cfg.hemisphere || hemisphereFor(cfg.latitude);
  const bits = [];
  bits.push(cfg.place || "saved coordinate");
  if (code) bits.push(`country ${code}${countryName(code) && countryName(code) !== code ? ` (${countryName(code)})` : ""}`);
  if (hasCoords) bits.push(coordText(cfg.latitude, cfg.longitude));
  if (cfg.timezone) bits.push(`timezone ${cfg.timezone}`);
  if (hemi) bits.push(`${hemi}ern hemisphere`);
  const units = cfg.units || defaultUnitsFor(code);
  const lines = [
    `The grower's saved location is ${bits.join(", ")}. Default units: ${units}.`,
    "Use this location only when the grower does not name a different place.",
  ];
  if (code || (hemi && hemi !== "north")) {
    const r = alertRouting(code, cfg.latitude, cfg.longitude);
    lines.push(
      `Data sources for this country: weather Open-Meteo; alerts ${r.label}; ` +
        `${US_CODES.has(code) ? "USDA zone + SSURGO soil (CropGraph)" : "frost dates/zone computed from ERA5 climate normals and SoilGrids soil"}; ` +
        `NWS official forecast is ${US_CODES.has(code) ? "available" : "NOT available outside the US — use weather_forecast"}.`,
    );
  }
  return lines.join(" ");
}
