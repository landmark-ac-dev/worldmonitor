# Self-hosted feed verification

This PR does not deploy, start collectors, issue keys or establish live freshness.
Run these reads only after a separately authorized deployment and initial warmup.
Use your configured app port and existing operator key; never paste key values in reports.

```sh
export BASE=http://127.0.0.1:3000
# Existing operator key, if required by the route: WM_API_KEY (do not echo it).
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/list-security-advisories"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/unrest/v1/list-unrest-events"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/list-cross-source-signals"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/infrastructure/v1/list-internet-outages"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/list-gps-interference"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/wildfire/v1/list-fire-detections"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/forecast/v1/get-forecasts"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/prediction/v1/list-prediction-markets"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/conflict/v1/list-ucdp-events"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/military/v1/list-military-flights"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/search-gdelt-documents?query=military"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/maritime/v1/get-vessel-snapshot"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/list-telegram-feed"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/get-pizzint-status"
curl -sS -i -H "X-WorldMonitor-Key: $WM_API_KEY" "$BASE/api/intelligence/v1/get-risk-scores"
```

Healthy means HTTP 200, a real positive/recent producer timestamp (`fetchedAt`,
`evaluatedAt`, `generatedAt`, or per-item observation time), and useful records
when the upstream has records. Check `/api/health` seed-meta age too. An honest
fresh empty for a quiet event feed is valid; non-empty data cannot be guaranteed.
Zero timestamps, `error=seed-unavailable`, `X-Data-Status: unavailable`, stale flags
or missing seed-meta are not fresh-data proof even when HTTP is 200. The four
formerly failing seeded readers now return typed empties plus that unavailable
header and no-cache behavior; browser readers retain last-good data.

Specific checks:

- Advisories: non-empty advisories and at least 100 countries in `byCountry`.
- Unrest: GDELT media signals are explicitly unverified; never call them confirmed local events.
- GDELT: search returns documents, not `seed-unavailable`. Bulk materialization
  owns intel and unrest inputs; the retired `seed-gdelt-intel.mjs` stays off.
- Flights: recent positions/source `adsb.lol`; an empty provider response stays honest.
- AIS: `connected=true`, recent vessel observations, then theater vessel counts
  only for covered traffic. Requires explicit credentialed opt-in.
- Telegram: enabled status and recent configured-channel posts after opt-in.
- PizzINT: inspect per-venue observation age and `noLiveSignal`/source. The public
  relay loop already exists. Missing upstream popularity remains missing; no
  paid BestTime fallback or invented observation is introduced.
- CII: local warm calls compute scores from this install's seeds. `dynamicScore`
  is a 24-hour change, not the dynamic activity subtotal. Zero with unspecified
  trend is expected until an eligible 18–48-hour prior reading exists.

## Offline proof and scheduling

`node docker/tv-seed-runner.mjs --dry-run` prints schedules without network,
Redis, credentials or spawning seeders. Fixture suites exercise execution order,
per-child timeouts, shutdown, jitter/backoff, lane isolation and freshness readers.
The legacy aviation 10-minute and cyber 60-minute completion-relative schedules
are unchanged. New schedules add positive 0–10% jitter and up to 4x backoff after
failure; they are best effort, not real-time deadlines. First warmup can take
several minutes when providers fail. Each lane serializes its own children;
military/signals/CII remain independent of slower collectors.

Keyless base intervals: GDELT 15m, US/Australia advisories 45m, GPSJam 6h,
GDELT-only unrest 15m, prediction markets 30m, military 4m, military-CII 5m, cross-source 5m
after upstream attempts, local CII warm 8m. GPS uses its daily source date;
fresh fetch time does not make yesterday's observations current.

Kalshi stays disabled (`WM_TV_KALSHI_AUTHORIZED=0`) pending rights for dashboard
caching, including private use. Public/no-auth access alone grants no such
rights. Polymarket still runs. Source references checked December 3, 2026:
[Kalshi agreement](https://kalshi-public-docs.s3.amazonaws.com/Kalshi-Developer-Agreement.pdf),
[public market data](https://docs.kalshi.com/getting_started/quick_start_market_data),
[adsb.lol limits](https://www.adsb.lol/docs/open-data/api).

## Optional free-key feeds

UCDP runs hourly with `UCDP_ACCESS_TOKEN`; FIRMS runs every 30m with
`NASA_FIRMS_API_KEY`; Radar runs every 15m with a read-only
`CLOUDFLARE_API_TOKEN` (Account / Radar / Read). Missing/blank keys produce a
named skip before Redis/provider work. Each child receives only its source key.
FIRMS retains its worldwide coverage validation, regional 6-second pacing and
40-minute fetch budget in a dedicated lane. Do not interpret a partial run as a
fresh worldwide snapshot. The four lanes are bounded by a 2-GiB container limit.

Optional OpenSky credentials serve existing on-demand relay recovery only. The
global military seeder stays adsb.lol-first and does not spend metered OpenSky
credits even when those credentials exist. No free account/key is issued by this PR.

## Credentialed opt-ins (off by default)

- AIS: `WM_TV_AIS_ENABLED=1` plus `AISSTREAM_API_KEY` in relay only.
- Telegram: `WM_TV_TELEGRAM_ENABLED=1` plus all of
  `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION` in relay only.
- Forecasts: `WM_TV_FORECASTS_ENABLED=1` plus `OPENROUTER_API_KEY`, or complete
  `LLM_API_URL`, `LLM_API_KEY`, `LLM_MODEL` for an allowlisted local server.
  Runs hourly after cross-source inputs have been attempted. Free OpenRouter
  models only, all token/request/image price ceilings zero, no paid fallback,
  stage override or redirect escape. Free quota exhaustion preserves unavailable
  or last-good state. Generic endpoints must be local, not arbitrary paid APIs.

No LLM keys are forwarded to the app or relay, so setting a forecast key cannot
activate the relay's paid classifier. CII warm requests remain local. In this
Docker mode ACLED, Reddit/WSB, AviationStack, OREF and paid BestTime collection
stay off. Public PizzINT stays enabled, subject to real upstream observations.
These gates do not alter other hosted deployments that omit `WM_TV_SELFHOSTED`.

The military-CII aggregation runs before CII warming. AIS disabled means an
explicitly partial flights-only aggregate; AIS enabled requires a connected,
ready snapshot before combining maritime counts. Unavailable inputs preserve
last-good data without advancing its freshness. The local relay exclusively
publishes theater posture from recent cached flights plus real AIS candidates;
it does not poll adsb.lol or OpenSky in the background. This prevents duplicate
ADS-B calls, background OpenSky credits and flight-only overwrites of vessel counts.

Policy references: [OpenRouter free variants](https://openrouter.ai/docs/guides/routing/model-variants/free),
[price ceilings](https://openrouter.ai/docs/guides/routing/provider-selection).
