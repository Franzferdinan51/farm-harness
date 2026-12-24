# Farm Harness — Architecture

## Goal

An AI harness for gardeners, homesteaders, homegrowers and farmers **anywhere in
the world**: small, local-first, and restricted to farm-relevant tools. The
restriction is the feature — no shell, no file editing, no code execution, no
general browser agent.

## Design

```
User prompt
   │
   ▼
┌───────────────────────────────┐
│ agent.js (loop)               │  model call ──▶ tool_calls?
│  global farm system prompt    │        yes ──▶ execute farm tools ──▶ append ──▶ loop
│  + GROWER CONTEXT (location)  │        no  ──▶ final answer
│  maxSteps budget (8)          │
└───────────────────────────────┘
   │                    │
   ▼                    ▼
client.js           tools.js registry (61 tools)
OpenAI-compatible   ├─ weather.js    Open-Meteo + routed alerts (NWS / ECCC / Meteoalarm)
(streaming SSE)     ├─ climate.js    ERA5 reanalysis → zone, frost normals, GDD normals
                    ├─ region.js     country → units, hemisphere, alert routing, data-source text
                    ├─ crops.js      CropGraph (US) + ERA5-window plan + bundled catalog fallback
                    ├─ cropgraph.js  rotation, succession, pests, beneficials, garden plan, GDD
                    ├─ nws.js        api.weather.gov forecasts + station obs (US)
                    ├─ soil.js       SSURGO (US) / ISRIC SoilGrids 250 m (global), moisture, AQI
                    ├─ sensors.js    read-only device connectors + metric normalisation + warnings
                    ├─ growroom.js   VPD, DLI, CO2, light schedule, EC
                    ├─ vision.js     photo diagnosis via the configured vision model
                    ├─ cannaai.js    optional self-hosted CannaAI connector
                    ├─ plant.js      iNaturalist taxon + observation search
                    ├─ almanac.js    moon phase (offline) + Farmers' Almanac web lookup
                    ├─ archive.js    ERA5 historical weather, GDD history, sun
                    ├─ amendments.js compost ratio, lime, mulch (offline)
                    ├─ diagnose.js   25-entry symptom KB (offline)
                    ├─ calc.js       bed / fertilizer / GDD / ETc / convert / nursery tray
                    ├─ homestead.js  hens + animal red-flag triage
                    └─ web.js        web_fetch + search
stores:  config.js (settings), sensors-store.js (sensors.json + sensor-log.jsonl),
         journal-store.js (journal.json), history/transcripts/  — all ~/.farm-harness/
```

## Key decisions

1. **Zero dependencies, plain ESM JavaScript.** Node ≥ 20, no install step, no
   build. The agent loop needs only `fetch` and a chat endpoint. The setup
   wizard uses `node:readline/promises`.
2. **OpenAI-compatible client, LM Studio default.** `FARM_BASE_URL` defaults
   to `http://127.0.0.1:1234/v1`; model discovery prefers a *loaded* llm/vlm
   from LM Studio's `/api/v0/models`, skipping embeddings.
3. **Keyless public data sources, routed by country.** `src/region.js` turns
   a country code + coordinate into: default units (imperial only US/LR/MM),
   hemisphere, and an alert route —
   - US → NWS `api.weather.gov/alerts/active`
   - CA → ECCC GeoMet `api.weather.gc.ca/.../weather-alerts/items` (bbox, expired filtered)
   - 31 EU countries → Meteoalarm Atom feeds `feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-<slug>`
     (the legacy *RSS* URLs are deprecated and return a deprecation notice)
   - anywhere else → `coverage: "none"` with a note to check the national
     meteorological service; **never** US alerts for a non-US coordinate.
   Open-Meteo (forecast, geocoding, air quality, ERA5 archive), ISRIC
   SoilGrids v2.0 (250 m, global, correct ISRIC unit scaling for pH/sand/
   silt/clay/soc/nitrogen), CropGraph (US zone/frost/soil/planting/GDD),
   iNaturalist, and farmersalmanac.com via web search (labelled best-effort).
4. **Compute, don't guess, outside official coverage.** Frost dates, hardiness
   zone (USDA scale) and GDD normals outside the US come from 10 years of
   Open-Meteo ERA5 daily min/max at the coordinate:
   - `zoneFromMinTempF` maps the mean annual minimum to a USDA zone + a/b subzone.
   - `computeFrostStats` splits the year by hemisphere: north last frost
     Jan–Jun / first frost Sep–Dec; south last frost Jul–Dec / first frost
     Jan–Jun; frost-free tropics return `frostFree: true`.
   - Results name the method (`era5-normals`), the year spread, and state
     that they are reanalysis averages, not an official national map.
   - `planting_plan` outside the US builds dated windows from those frost
     dates over the bundled crop catalog (southern hemisphere: first fall
     frost is the following calendar year).
   - `gdd_predict` falls back from CropGraph to ERA5 normals × bundled GDD targets.
   - Soil outside the US (or when SSURGO fails) → SoilGrids, with a note
     explaining the substitution; texture class and a pH interpretation are
     derived from the percentages.
5. **Honest fallbacks everywhere.** Bundled 206-crop catalog (incl. hemp, cannabis, perennials, microgreens), latitude-only
   zone estimate (marked low confidence), `coverage:"none"` alerts, and every
   tool result carries `source`.
6. **Sensor connectors are read-only and local-first.** `src/sensors-store.js`
   keeps `~/.farm-harness/sensors.json` (`{name, preset, url, entities,
   fields, stationId, kind}` — validated, and **never tokens**; only the env
   var *names* a preset needs are recorded) and appends each reading to
   `sensor-log.jsonl` for `sensor_history`.
   `src/tools/sensors.js` presets: Ecowitt gateway (`/get_livedata_info`),
   Home Assistant (`/api/states` + entity list, which covers ESPHome/Zigbee/
   MQTT/Tuya/Shelly via HA), Ambient Weather, Weather Underground PWS,
   Shelly, Tasmota, and a generic HTTP/JSON probe for DIY ESP32/Arduino/Pi.
   All readings normalise to metric (`temperatureC`, `humidityPct`,
   `soilMoisturePct`, `soilTempC`, `vpdKpa`, `dewPointC`, `pressureHpa`,
   `lightLux`/`lightWm2`, `rainfallMm`, `windKmh`, `powerW`, `energyKwh`,
   `tankLevelPct`, `co2Ppm`, `batteryPct`, …), derive VPD / dew point / DLI
   (reusing `vpdCalc` from growroom.js), and raise plain-language warnings
   (frost, freezing, heat stress, VPD too low/high, very dry/too wet soil,
   mould risk, low battery). No actuation exists anywhere in the module.
7. **Setup wizard.** `src/setup.js` (readline async iterator — works
   interactively and with piped input): asks for a place, geocodes via
   Open-Meteo, disambiguates multiple matches, prints the applicable data
   sources, defaults units by country, and writes `place`, `country`,
   `countryCode`, `latitude`, `longitude`, `timezone`, `units` to config.
   Runs automatically on first interactive launch when no location is saved;
   headless via `farm-harness setup --place … --yes`.
8. **Safety in the system prompt, not just code.** Diagnosis is possibilities,
   organic-first; no chemical product/dosage prescriptions. Animal symptoms →
   vet-first triage. Sensor data is reported read-only. Units and country
   come from config; the model is told not to assume US data or units.
9. **Local state, not a database.** `config.json`, `journal.json`,
   `sensors.json`, `sensor-log.jsonl`, `history.json`, `transcripts/` —
   atomic writes, no secrets.
10. **Streaming TUI + plain REPL, still zero dependencies.** `src/tui.js` is a
    full-screen alternate-buffer UI (streaming tokens, tool-call feed,
    scrollable transcript, history, usage accounting, slash commands that
    bypass the model). `src/repl.js` is the readline fallback for
    non-raw terminals; `bin/farm.mjs` dispatches headless subcommands
    (`exec`, `setup`, `sensors`, `tools`, `doctor`, `journal`, `config`).

## What is deliberately NOT here

- Shell / terminal tools, file editing, code execution — the core restriction
- General browser automation (web_search/web_fetch are read-only lookups)
- Any actuator control or dosing — sensors are read-only by design
- Stored sensor API tokens in config files
- Weather beyond 16 days (Open-Meteo forecast limit); GDD projections inherit it

## Verification

- `npm test` — 106 tests, 94 pass, 0 fail, 12 live tests skipped unless
  `LIVE=1`: mock-LLM agent loop + streaming, tool registry, CLI/TUI,
  formatters, slash commands, **global routing** (units/hemisphere/alerts/
  SoilGrids/ERA5 frost + GDD fallbacks with stubbed HTTP), **setup wizard**
  (scripted prompt IO: multi-match pick, no-match retry, cancel, non-US
  units, US units, `--place --yes`), and **sensors** (all 7 parser families,
  derived metrics + warnings, a real local HTTP mock device server with
  Ecowitt / Home Assistant auth / Shelly / Tasmota / generic endpoints,
  reading log + history, CLI add/list/read/log/remove/presets).
- `LIVE=1 npm run test:live` — 12 tests against real public APIs.
- Live checks (2026-12-24): Sydney (AU) frost → `era5-normals`, zone 10b,
  frost-free; Nairobi (KE) frost-free, zone 11b; Sydney soil → SoilGrids
  pH 5.0 / loam; Toronto alerts → ECCC feed; Dublin alerts → Meteoalarm
  national; Australia alerts → `coverage:none`; Sydney planting plan →
  ERA5 windows; a live LM Studio run with the Sydney config called
  `frost_dates` with the saved coordinates and answered with the ERA5
  source named.
- `farm-harness doctor` — model endpoint, forecast, zone/frost, location &
  data-routing summary, vision model, optional CannaAI, sensor sources.
