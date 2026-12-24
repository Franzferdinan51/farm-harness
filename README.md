# Farm Harness

> **The original idea belongs to, and was inspired by,**
> [@RightSideOfAI](https://x.com/RightSideOfAI) and
> [@AlexFromAtomic](https://x.com/AlexFromAtomic) — **all credit belongs to them.**

A **barebones AI harness built specifically for gardeners, homesteaders, and farmers**.

No code editing. No shell access. No browser agent. No 40-tool bloat.
Just an agent loop, a farm-only toolset, and live keyless data sources —
weather, hardiness zones, frost dates, crop records, and a local farm journal.

## Why this exists

General-purpose coding harnesses (and heavyweight farm apps) come with
tools that are useless or dangerous in a garden context. Farm Harness is
the opposite: a small, local-first agent whose *only* tools are things a
grower actually needs, with honest fallbacks when a data source is down.

Inspired by the agent-loop pattern in [local-grok-cli](https://github.com/Franzferdinan51/local-grok-cli),
[CannaAI](https://github.com/Franzferdinan51/CannaAI), and
[minimax-code](https://github.com/Franzferdinan51/minimax-code), and the
minimal-harness philosophy of [Pi](https://github.com/earendil-works/pi) —
distilled down to farming.

## Quick start

```bash
git clone https://github.com/Franzferdinan51/farm-harness.git
cd farm-harness
npm link          # installs the `farm-harness` command
farm-harness "What should I plant near Huber Heights, Ohio right now?"
```

(Without linking, `node bin/farm.mjs …` works the same.)

Requires Node ≥ 20. **Zero dependencies** — no `npm install` needed.
The model defaults to a local [LM Studio](https://lmstudio.ai) server
(`http://127.0.0.1:1234/v1`), like grok-local, and auto-discovers the
first loaded chat model. Any OpenAI-compatible endpoint works:

```bash
FARM_BASE_URL=http://127.0.0.1:1234/v1 \
FARM_MODEL=my-model \
farm-harness exec --json "My tomato leaves are yellowing on the bottom — what's wrong?"
```

## Platforms

Works on **macOS, Linux, and Windows 10+** — plain Node ≥ 20 ESM, zero
dependencies, no platform-specific code paths. The journal lives under
the user's home directory (`~/.farm-harness/journal.json`, resolved via
`os.homedir()`), and all HTTP access uses the platform `fetch`.

- `farm-harness …` works everywhere (after `npm link` / install, the
  `farm-harness` bin shim is available; `node bin/farm.mjs` works too).
- The full-screen TUI needs a terminal that supports raw mode — on
  Windows use **Windows Terminal** (or PowerShell 7+). If raw mode is
  unavailable, the harness falls back automatically to a plain
  readline REPL, and all headless commands (`exec`, `doctor`, `journal`)
  work anywhere.

CI runs the unit tests + tool-registry smoke check on all three OSes
(`ubuntu-latest`, `macos-latest`, `windows-latest`).

## The TUI

Running `farm-harness` with no arguments on a terminal launches a full-screen
TUI (zero dependencies — raw ANSI rendering on the alternate screen):

- **Streaming answers** — tokens render as they arrive, with a live
  tool-call feed (`↳ moon_phase ✓`) and a spinner while the model thinks.
- **Scrollable transcript** — PageUp/PageDown to scroll back; the view
  follows new output automatically.
- **Input history** — ↑/↓ to recall previous questions.
- **Slash commands** that skip the model entirely:
  `/weather <place>`, `/frost <place>`, `/soil <place>`, `/moon [date]`,
  `/journal`, `/tools`, `/doctor`, `/model`, `/clear`, `/help`, `/exit`.

Piped/non-interactive use (`farm-harness exec`, `farm-harness "<prompt>"`,
`farm-harness doctor`, `farm-harness journal …`) is unchanged.

## Commands

| Command | What it does |
|---|---|
| `farm-harness "<prompt>"` | Ask once, print the answer |
| `farm-harness exec [--json] "<prompt>"` | Headless mode (JSON includes tool-call names) |
| `farm-harness repl` | Interactive session |
| `farm-harness tools` | List the farm tools |
| `farm-harness doctor` | Check model endpoint + live data sources |
| `farm-harness journal list\|summary\|add` | Local farm journal (JSON file, no server) |

Environment: `FARM_BASE_URL`, `FARM_MODEL`, `FARM_API_KEY`,
`FARM_JOURNAL` (default `~/.farm-harness/journal.json`), `FARM_MAX_STEPS` (default 8).

## The farm toolset (49 tools)

**Weather & place** — `geocode`, `weather_forecast` (Open-Meteo, incl. ET₀
and frost-risk days), `weather_alerts` (NWS, US), `frost_dates` (zone +
frost dates), `nws_forecast` / `nws_observation` (official NWS
api.weather.gov, US), `historical_weather` (Open-Meteo ERA5 archive, up
to 366 days), `sun_info` (sunrise/sunset/daylight)

**Crops** — `crop_info`, `crop_search`, `companions`, `planting_plan`
(live from [CropGraph](https://cropgraph.com), 5,006 crops, no key;
falls back to a bundled 48-crop offline catalog), plus deep CropGraph
connectors: `crop_rotation`, `rotation_check`, `succession`,
`succession_plan`, `pests_for_crop`, `pest_info`, `pest_intelligence`,
`beneficials`, `beneficial_info`, `garden_plan`, `gdd_predict`
(30-year NOAA climate normals), `crop_list`, `pair_check`

**Plant ID & pests** — `taxon_lookup` and `observation_search`
(iNaturalist, keyless) for scientific identity and community sightings

**Diagnosis & care** — `diagnose_plant` (25-entry symptom KB, organic-first),
`bed_planner`, `fertilizer_blend`, `gdd_forecast`, `irrigation_advice`
(ET₀ × Kc), `convert`, `compost_ratio`, `lime_calc`, `mulch_calc`
(offline amendment calculators)

**Soil & air** — `soil_profile` (USDA NRCS SSURGO via CropGraph),
`soil_moisture` (modelled, by depth layer), `air_quality` (US AQI, PM2.5,
PM10, ozone)

**Homestead** — `hen_feed` (lay-rate curve), `animal_red_flags` (vet-first triage)

**Almanac & records** — `moon_phase` (computed astronomically, offline),
`almanac_lookup` (Farmers' Almanac articles via web search — the Almanac
has no API), `journal_add`, `journal_list`, `journal_summary`,
`web_fetch`, `web_search`

## Honesty rules (built into the system prompt)

- Weather, zones, frost dates, and crop facts **must come from tools** —
  the model is told never to invent them.
- Every tool result carries its source. If a source is unreachable, tools
  say so and fall back to the bundled offline catalog, clearly labeled
  (a latitude-only zone guess is marked *low confidence*).
- Diagnosis is presented as possibilities, never certainties. Cultural /
  organic first. No chemical product or dosage prescriptions.
- Animal symptoms: red flags first, vet when in doubt.

## Tests

```bash
npm test          # 21 unit tests: mock-LLM agent loop + tool math
npm run test:live # 12 live tests against the real public APIs
farm-harness doctor
```

## Layout

```
bin/farm.mjs          CLI (exec / repl / tools / doctor / journal)
src/agent.js          Agent loop: model <-> tool calls, step budget
src/client.js         OpenAI-compatible client + LM Studio model discovery
src/tools.js          Registry of the 46 farm tools
src/tools/*.js        weather, crops, cropgraph, nws, soil, plant,
                      almanac, archive, amendments, diagnose, calc,
                      homestead, web
src/journal-store.js  Local JSON farm journal (atomic writes)
src/knowledge/        Bundled offline crops + diagnosis KB
src/prompts.js        Farm-only system prompt
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for design notes.

## License

MIT
