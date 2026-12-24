# Farm Harness

> **The original idea belongs to, and was inspired by,**
> [@RightSideOfAI](https://x.com/RightSideOfAI) and
> [@AlexFromAtomic](https://x.com/AlexFromAtomic) — **all credit belongs to them.**

A **barebones AI harness built specifically for gardeners, homesteaders, homegrowers and farmers — anywhere in the world**.

No code editing. No shell access. No browser agent. No 40-tool bloat.
Just an agent loop, a farm-only toolset, and live keyless data sources —
weather, hardiness zones, frost dates, soil, crop records, a local farm
journal, photo diagnosis, and read-only connectors for the hardware growers
actually use (weather stations, Home Assistant, soil probes, Ecowitt, …).

## Why this exists

General-purpose coding harnesses (and heavyweight farm apps) come with
tools that are useless or dangerous in a garden context. Farm Harness is
the opposite: a small, local-first agent whose *only* tools are things a
grower actually needs, with honest fallbacks when a data source is down —
and it is not US-only: it routes to the right national data for your
location, and computes climate normals where no official feed exists.

Inspired by the agent-loop pattern in [local-grok-cli](https://github.com/Franzferdinan51/local-grok-cli),
[CannaAI](https://github.com/Franzferdinan51/CannaAI), and
[minimax-code](https://github.com/Franzferdinan51/minimax-code), and the
minimal-harness philosophy of [Pi](https://github.com/earendil-works/pi) —
distilled down to farming.

## Quick start

```bash
git clone https://github.com/Franzferdinan51/farm-harness.git
cd farm-harness
npm link           # installs the `farm-harness` command
farm-harness setup # first-run location wizard (anywhere in the world)
farm-harness "What should I plant right now, and what's the frost risk this week?"
```

(Without linking, `node bin/farm.mjs …` works the same. On the very first
interactive launch with no saved location, the setup wizard runs automatically.)

Requires Node ≥ 20. **Zero dependencies** — no `npm install` needed.
The model defaults to a local [LM Studio](https://lmstudio.ai) server
(`http://127.0.0.1:1234/v1`), and auto-discovers the first loaded chat
model. Any OpenAI-compatible endpoint works:

```bash
FARM_BASE_URL=http://127.0.0.1:1234/v1 \
FARM_MODEL=my-model \
farm-harness exec --json "My tomato leaves are yellowing on the bottom — what's wrong?"
```

## Works anywhere in the world

Run `farm-harness setup` (or `/place set <place>` inside the app). You type a
town/city/postcode; it geocodes the place, saves country + coordinates +
timezone, defaults your units (imperial only for the US, Liberia, Myanmar;
metric everywhere else), and shows which data sources apply to you:

| Data | United States | Canada | Europe (31 countries) | Elsewhere |
|---|---|---|---|---|
| Official weather alerts | NWS (`api.weather.gov`) | ECCC GeoMet | Meteoalarm (Atom feeds) | honest *"no keyless official feed wired"* — never US alerts |
| Frost dates & hardiness zone | USDA hardiness zone via CropGraph | computed from 10 years of ERA5 reanalysis | computed from ERA5 | computed from ERA5 (hemisphere-aware) |
| Soil profile | USDA-NRCS SSURGO via CropGraph | ISRIC SoilGrids 250 m | ISRIC SoilGrids 250 m | ISRIC SoilGrids 250 m |
| Planting calendar / GDD | CropGraph + NOAA climate normals | ERA5 normals × bundled crops | ERA5 normals × bundled crops | ERA5 normals × bundled crops |
| Forecast | Open-Meteo (global) | Open-Meteo | Open-Meteo | Open-Meteo |

Frost dates, zone and GDD outside the US are **computed from the 30-year
ERA5 reanalysis at your exact coordinate** (not guessed from latitude): the
results say how they were derived, show the year-to-year spread, and note
that they are averages — not an official national zone map. Southern
hemisphere seasons are handled (last frost Jul–Sep, first frost May–Jun).

## Your sensors & equipment

`farm-harness sensors` connects the hardware growers actually run, **read-only** —
it reads measurements and never actuates equipment.

| Preset | What it covers | Needs |
|---|---|---|
| `ecowitt` | Ecowitt / Fine Offset gateways (WS90, GW1000/2000/3000, Wittboy; soil, lightning, rain) | local gateway IP (`--url`) |
| `home-assistant` | Home Assistant — which means ESPHome, Zigbee, Z-Wave, MQTT, Shelly, Tuya… anything HA sees | `--url`, `FARM_HA_TOKEN` |
| `ambient-weather` | Ambient Weather personal weather stations | station MAC, keys in env |
| `weather-underground` | Weather Underground PWS | station ID + key in env |
| `shelly` | Shelly gen1/gen2 relays, power, add-on sensors | device IP (`--url`) |
| `tasmota` | Tasmota-flashed ESP32/ESP8266 sensors and plugs | device IP (`--url`) |
| `generic` | Any DIY ESP32/Arduino/Raspberry Pi endpoint returning JSON (field paths or auto-mapping) | `--url`, optional `--fields k=path` |

```bash
farm-harness sensors add home-assistant --name "Greenhouse" --url http://homeassistant.local:8123 \
  --entities sensor.gh_temp,sensor.gh_humidity,sensor.soil_moisture
farm-harness sensors read "Greenhouse"
farm-harness sensors log "Greenhouse" --hours 24
```

Readings are normalised to metric (`temperatureC`, `humidityPct`,
`soilMoisturePct`, `soilTempC`, `vpdKpa`, `pressureHpa`, `lightLux`/`lightWm2`,
`rainfallMm`, `windKmh`, `powerW`, `energyKwh`, `tankLevelPct`, `co2Ppm`,
`batteryPct` …), derive VPD / dew point / DLI, raise plain-language warnings
(frost risk, heat stress, VPD bands, very dry/too wet soil, high humidity /
mould risk, low battery), and are appended to a local JSONL log
(`~/.farm-harness/sensor-log.jsonl`) so `sensor_history` can show trends.
Inside the app the agent can call `sensor_list`, `sensor_read` and
`sensor_history` as tools; slash commands `/sensors`, `/read`, `/senslog`
do the same without the model. **Tokens live in environment variables only**
(`FARM_HA_TOKEN`, `FARM_AMBIENT_APP_KEY`, `FARM_AMBIENT_API_KEY`,
`FARM_WU_API_KEY`) — the sensor file stores just the env var *names*.

## Platforms

Works on **macOS, Linux, and Windows 10+** — plain Node ≥ 20 ESM, zero
dependencies, no platform-specific code paths. Config and journal live under
`~/.farm-harness/` (resolved via `os.homedir()`), and all HTTP access uses
the platform `fetch`.

- `farm-harness …` works everywhere (after `npm link`, or `node bin/farm.mjs`).
- The full-screen TUI needs a terminal that supports raw mode — on Windows
  use **Windows Terminal** (or PowerShell 7+). If raw mode is unavailable it
  falls back to a plain readline REPL, and all headless commands (`exec`,
  `setup`, `sensors`, `doctor`, `journal`) work anywhere.

CI runs the unit tests + tool-registry smoke check on all three OSes.

## The TUI

Running `farm-harness` with no arguments on a terminal launches a full-screen
TUI (zero dependencies — raw ANSI rendering on the alternate screen):

- **Streaming answers** with a live tool-call feed and spinner.
- **Scrollable transcript** (PageUp/PageDown), **input history** (↑/↓).
- **Usage accounting** — tool calls, tokens, elapsed time per turn.
- **Slash commands** that skip the model entirely:
  `/weather <place>`, `/alerts <place>`, `/frost <place>`, `/soil <place>`,
  `/sensors`, `/read [name]`, `/senslog [name] [hours]`, `/place [set <place> | clear | setup]`,
  `/moon [date]`, `/journal`, `/tools`, `/doctor`, `/model`, `/usage`, `/history`,
  `/retry`, `/save`, `/new`, `/clear`, `/about`, `/help`, `/exit`.

## Commands

| Command | What it does |
|---|---|
| `farm-harness "<prompt>"` | Ask once, print the answer |
| `farm-harness exec [--json] "<prompt>"` | Headless mode (JSON includes tool-call trace + usage) |
| `farm-harness repl [--plain]` | Interactive session |
| `farm-harness setup [--place "City, Country"] [--units celsius\|fahrenheit] [--yes] [--json]` | Location wizard: geocode, country data sources, units |
| `farm-harness sensors presets\|list\|add\|remove\|read\|log` | Read-only sensor/equipment connectors |
| `farm-harness tools [--category …] [--search …]` | List the farm tools |
| `farm-harness doctor` | Check model endpoint, data sources, location routing, sensors |
| `farm-harness journal list\|summary\|add\|search\|show` | Local farm journal (JSON file, no server) |
| `farm-harness config get\|set\|unset\|list` | Saved settings (`place`, `country`, `countryCode`, `latitude`, `longitude`, `timezone`, `units`, `model`, `baseUrl`, …) |

Environment: `FARM_BASE_URL`, `FARM_MODEL`, `FARM_API_KEY`, `FARM_PLACE`,
`FARM_COUNTRY`, `FARM_COUNTRY_NAME`, `FARM_LATITUDE`, `FARM_LONGITUDE`,
`FARM_TIMEZONE`, `FARM_UNITS`, `FARM_SENSORS`, `FARM_SENSOR_LOG`,
`FARM_HA_TOKEN`, `FARM_AMBIENT_APP_KEY`, `FARM_AMBIENT_API_KEY`,
`FARM_WU_API_KEY`, `FARM_JOURNAL`, `FARM_CONFIG`, `FARM_MAX_STEPS` (default 8),
`FARM_CANNAAI_URL`, `FARM_CANNAAI_TOKEN`.

## The farm toolset (61 tools)

**Weather & place (8)** — `geocode` (returns country code + population),
`weather_forecast` (Open-Meteo, units follow your config incl. ET₀ and
frost-risk days), `weather_alerts` (routes by country: NWS · ECCC GeoMet ·
Meteoalarm; honest `coverage:"none"` elsewhere), `frost_dates` (USDA zone +
frost dates; US via CropGraph, elsewhere computed from ERA5), `nws_forecast`
/ `nws_observation` (official api.weather.gov, US), `historical_weather`
(Open-Meteo ERA5 archive), `sun_info`

**Crops (17)** — `crop_info`, `crop_search`, `companions`, `planting_plan`
(CropGraph in the US; outside the US dated windows computed from ERA5 frost
dates over the bundled catalog), `crop_rotation`, `rotation_check`,
`succession`, `succession_plan`, `pests_for_crop`, `pest_info`,
`pest_intelligence`, `beneficials`, `beneficial_info`, `garden_plan`,
`gdd_predict` (CropGraph/NOAA in the US, ERA5 normals elsewhere),
`crop_list`, `pair_check`

**Soil & air (3)** — `soil_profile` (SSURGO in the US, ISRIC SoilGrids 250 m
worldwide with texture class + pH interpretation), `soil_moisture`
(modelled), `air_quality` (US AQI, PM2.5, PM10, ozone)

**Diagnosis & identification (4)** — `diagnose_plant` (25-entry symptom KB,
organic-first), `diagnose_photo` (vision model), `taxon_lookup`,
`observation_search` (iNaturalist)

**Grow room (5)** — `vpd_calc`, `dli_calc`, `co2_enrichment`,
`light_schedule`, `nutrient_ec`

**Calculators (9)** — `bed_planner`, `fertilizer_blend`, `gdd_forecast`,
`irrigation_advice` (ET₀ × Kc), `convert`, `compost_ratio`, `lime_calc`,
`mulch_calc`, `nursery_tray`

**Sensors (3)** — `sensor_list`, `sensor_read`, `sensor_history`

**Homestead (2)** — `hen_feed`, `animal_red_flags` (vet-first triage)

**Almanac & records (5)** — `moon_phase` (computed offline),
`almanac_lookup` (web lookup; non-US users get a note that it's a US
publication), `journal_add`, `journal_list`, `journal_summary`

**Connectors (3)** — `cannaai_status`, `cannaai_analyze`, `cannaai_plants`
(optional self-hosted CannaAI), plus `web_fetch` and `web_search`

## Honesty rules (built into the system prompt)

- Weather, zones, frost dates, soil, sensors and crop facts **must come from
  tools** — the model is told never to invent them and never to assume US
  data or units for a non-US grower.
- Every tool result carries its source. If a source is unreachable, tools
  say so and fall back clearly labelled (computed ERA5 normals, SoilGrids,
  bundled catalog, low-confidence latitude estimate).
- Outside the alert-coverage countries the harness returns
  `coverage: "none"` and tells the grower to check their national
  meteorological service — it does not substitute US alerts.
- Diagnosis is presented as possibilities, never certainties; cultural /
  organic first; no chemical product or dosage prescriptions.
- Animal symptoms: red flags first, vet when in doubt.
- Sensor tools are **read-only** — the harness never switches, doses or
  actuates equipment.

## Tests

```bash
npm test          # 96 tests: agent loop, tools, TUI/CLI, global routing,
                  # setup wizard, sensor parsers + real HTTP mock devices
npm run test:live # 12 live tests against the real public APIs
farm-harness doctor
```

## Layout

```
bin/farm.mjs          CLI (exec / repl / setup / sensors / tools / doctor / journal / config)
src/agent.js          Agent loop: model <-> tool calls, step budget, streaming
src/client.js         OpenAI-compatible client + LM Studio model discovery
src/tools.js          Registry of the 61 farm tools
src/region.js         Country awareness: units, hemisphere, alert routing, data-source summary
src/setup.js          Location setup wizard (readline, no deps)
src/config.js         Config file + env resolution (never stores secrets)
src/tools/*.js        weather, climate (ERA5 normals), soil (SSURGO + SoilGrids),
                      crops, cropgraph, nws, sensors, growroom, cannaai, vision,
                      plant, almanac, archive, amendments, diagnose, calc,
                      homestead, web
src/sensors-store.js  Sensor source list + JSONL reading log
src/journal-store.js  Local JSON farm journal (atomic writes)
src/knowledge/        Bundled offline crops + diagnosis KB
src/prompts.js        Global farm-only system prompt (location-aware)
src/tui.js, repl.js   Full-screen TUI + plain REPL
docs/ARCHITECTURE.md  Design notes
```

## Credits & AI-assistance disclosure

Built by Ryan (Duckets) with substantial help from AI coding assistants
(Claude / Grok / Hermes Agent). Data: Open-Meteo, NWS, Environment Canada,
Meteoalarm, ISRIC SoilGrids, USDA-NRCS, CropGraph, iNaturalist.

## License

MIT
