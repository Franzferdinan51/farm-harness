// Plant & pest taxonomy via iNaturalist (api.inaturalist.org) — keyless.
// Useful for "what is this insect/plant, scientifically?" and for
// checking whether a pest has actually been seen in the area.

import { fetchJson, ToolError } from "../util.js";

const BASE = "https://api.inaturalist.org/v1";

export async function taxonLookup(name, { limit = 5 } = {}) {
  const params = new URLSearchParams({ q: name, per_page: String(limit) });
  const data = await fetchJson(`${BASE}/taxa?${params}`);
  const results = (data.results || []).map((r) => ({
    id: r.id,
    scientificName: r.name,
    commonName: r.preferred_common_name || null,
    rank: r.rank,
    iconicTaxon: r.iconic_taxon_name || null,
    isActive: r.is_active,
    wikipediaUrl: r.wikipedia_url || null,
    defaultPhotoUrl: r.default_photo?.medium_url || null,
  }));
  return {
    ok: true,
    source: "iNaturalist",
    query: name,
    totalResults: data.total_results ?? results.length,
    results,
  };
}

export async function observationSearch(name, { limit = 3 } = {}) {
  // Most recent observations of a taxon, anywhere (place filtering is a
  // follow-up; iNaturalist place IDs are not reliably guessable).
  const params = new URLSearchParams({
    taxon_name: name,
    per_page: String(limit),
    order: "desc",
    order_by: "created_at",
  });
  const data = await fetchJson(`${BASE}/observations?${params}`);
  const results = (data.results || []).map((r) => ({
    observedOn: r.observed_on || r.time_observed_at || null,
    placeGuess: r.place_guess || null,
    taxon: r.taxon ? { id: r.taxon.id, scientificName: r.taxon.name, commonName: r.taxon.preferred_common_name || null } : null,
    qualityGrade: r.quality_grade,
    uri: r.uri,
  }));
  return {
    ok: true,
    source: "iNaturalist",
    query: name,
    totalObservations: data.total_results ?? results.length,
    results,
    note: "Counts are iNaturalist community observations, not a survey. Absence here does not mean absence in the field.",
  };
}
