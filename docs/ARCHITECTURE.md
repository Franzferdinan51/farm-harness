# Farm Harness — Architecture

## Goal

An AI harness for gardeners, homesteaders, and farmers: small, local-first,
and restricted to farm-relevant tools. The restriction is the feature —
no shell, no file editing, no code execution, no general browser agent.

## Design

```
User prompt
   │
   ▼
┌─────────────────────────┐
│ agent.js (loop)         │  model call ──▶ tool_calls?
│  system prompt (farm)   │        yes ──▶ execute farm tools ──▶ append results ──▶ loop
│  maxSteps budget (8)    │        no  ──▶ final answer
└─────────────────────────┘
   │                    │
   ▼                    ▼
client.js           tools.js registry (49 tools)
OpenAI-compatible   ├─ weather.js    Open-Meteo + NWS alerts + CropGraph
(default LM Studio) ├─ crops.js      CropGraph, bundled 48-crop fallback
                    ├─ cropgraph.js  rotation, succession, pests, beneficials,
                    │                garden plan, climate-normal GDD
                    ├─ nws.js        api.weather.gov forecasts + station obs
                    ├─ soil.js       SSURGO profile, modelled moisture, air quality
                    ├─ plant.js      iNaturalist taxon + observation search
                    ├─ almanac.js    moon phase (offline) + Farmers' Almanac web lookup
                    ├─ archive.js    ERA5 historical weather, GDD history, sun
                    ├─ amendments.js compost ratio, lime, mulch (offline)
                    ├─ diagnose.js   25-entry symptom KB (offline)
                    ├─ calc.js       bed / fertilizer / GDD / ETc / convert
                    ├─ homestead.js  hens + animal red-flag triage
                    ├─ web.js        web_fetch + Bing/Wikipedia search
                    └─ journal-store local JSON, atomic writes
```

## Key decisions

1. **Zero dependencies, plain ESM JavaScript.** Runs on Node ≥ 20 with no
   install step. No build, no transpiler, no framework. The agent loop
   needs only `fetch` and a chat endpoint.
2. **OpenAI-compatible client, LM Studio default.** Mirrors grok-local:
   `FARM_BASE_URL` defaults to `http://127.0.0.1:1234/v1`; model discovery
   prefers a *loaded* llm/vlm from LM Studio's `/api/v0/models`, skipping
   embedding models; falls back to `/v1/models`. Ollama, vLLM, OpenRouter,
   etc. work via the same env vars.
3. **Keyless public data sources.** Open-Meteo (forecast, ET₀, geocoding,
   soil moisture, air quality, ERA5 archive), NWS `api.weather.gov`
   (alerts, official forecasts, station observations), CropGraph (zone,
   frost dates, crop records, companions, planting plans, rotation,
   succession, pests, beneficials, garden plans, climate-normal GDD —
   5,006 crops), iNaturalist (taxon + observation search), and
   farmersalmanac.com via web search (no API exists — best-effort, and
   the harness says so). No API keys, no signup. Bing HTML search with
   Wikipedia API fallback (DuckDuckGo bot-blocks Node fetch with a 202
   challenge; verified empirically).
4. **Honest offline fallbacks.** If CropGraph is unreachable, crop tools
   use the bundled catalog and say so. Zone lookup degrades to a
   latitude-only estimate marked *low confidence*. Diagnosis and
   calculators never need the network.
5. **Safety in the system prompt, not just code.** Diagnosis returns
   possibilities with organic-first first aid; no chemical product/dosage
   prescriptions. Animal symptoms trigger vet-first triage.
6. **Local journal, not a database.** A single JSON file with atomic
   writes (write-temp-then-rename). Entries: planting / observation /
   task / harvest / note, keyed by plot and crop.
7. **Streaming TUI, still zero dependencies.** `src/tui.js` renders a
   full-screen alternate-buffer UI with raw ANSI codes — streaming
   tokens, a live tool-call feed, a scrollable transcript, input
   history, and slash commands (`/weather`, `/frost`, `/soil`, `/moon`,
   `/journal`, `/tools`, `/doctor`) that call tools directly without
   the model. The client streams SSE (`chatStream`); the agent loop uses
   it when available and falls back to non-streaming `chat()`. Bare
   `farm-harness` on a TTY launches the TUI; piped/non-TTY use keeps the
   readline REPL and the headless subcommands.

## What is deliberately NOT here

- Shell / terminal tools, file editing, code execution (the main
  difference from coding harnesses)
- MCP server, subagents, plan mode, themes, TUI framework — Pi-style
  minimalism: the CLI is `readline` + `console`
- Photo/vision diagnosis — symptom-text only in v1 (a vision pass on
  plant photos is the obvious next step, following CannaAI's pattern)
- Weather beyond 16 days (Open-Meteo forecast limit); GDD projection
  inherits that limit and says so

## Verification

- `npm test` — 21 unit tests, including a scripted mock-LLM server that
  proves the agent loop (tool definitions sent, tool call executed,
  result fed back, final answer returned), math tests for bed
  planning, fertilizer blending, GDD accumulation, unit conversion,
  moon phase, compost ratios, lime, mulch, and archive GDD accumulation.
- `npm run test:live` — 12 tests against the real public APIs, covering
  NWS forecasts/observations, SSURGO soil profiles, modelled soil
  moisture, air quality, CropGraph rotation/pests/beneficials/garden
  plan/climate-normal GDD, iNaturalist taxon lookup, ERA5 history, and
  Almanac lookup. All 12 pass.
- `farm-harness doctor` — end-to-end health check of the model
  endpoint and all live sources.
- Live LM Studio runs (2026-12-23): a weather/frost/planting question
  used 13 tool calls and returned a correct zone 6b frost-risk table;
  a tomato diagnosis question called `diagnose_plant` and returned
  two-cause, organic-first advice. The expansion tranche was verified
  with a live run: `geocode → moon_phase → nws_forecast` answered a
  moon-phase + NWS forecast question with sources and the
  lunar-planting caveat intact.
