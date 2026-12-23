# @shadojus/open-air-sea

Zero-dependency **ADS-B aircraft transponders**, **NOAA NDBC wave buoys** and **harmonic tides** — as a Node library, REST API, CLI and MCP server. Python port in [`python/`](python), radar UI in [`docs/`](docs).

**Live Tool:** <https://open-air-sea.shadojus.com> (part of [shadojus.com/open](https://shadojus.com/open)).

- Seed: 62 real NDBC buoy stations, 42 CO-OPS tide stations, 16 sample ADS-B states (works offline).
- Live adapters (HTTPS, host allowlist, 15 s timeout, NDBC `Range: bytes=0-16384` + 20-row wave scanner, 2 MB cap, explicit `{ isLive, fallback, liveError }` seed fallback):

| Source | License |
|---|---|
| [ADSB.lol](https://api.adsb.lol) `/v2/point/{lat}/{lon}/{radiusNm}` | ODbL-1.0 |
| [NOAA NDBC Realtime2](https://www.ndbc.noaa.gov/data/realtime2/) | Public Domain |
| [NOAA CO-OPS](https://api.tidesandcurrents.noaa.gov/api/prod/datagetter) (`predictions`, MLLW, `hilo`, metric) | Public Domain |
| [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) 1:50m land and lakes (coastlines in `docs/land.json`) | Public Domain |

> Seed observations/aircraft are illustrative samples and seed tides use a single M2 harmonic approximation. Use `live: true` for real data. **Not for navigation.**

## Library

```js
import { aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions } from '@shadojus/open-air-sea';

await aircraftNear(40.7, -74, { radiusNm: 50, live: true });  // hex, flight, altBaroFt, groundSpeedKt, trackDeg, verticalRateFpm, squawk, category
buoysNear(40.5, -69.5, { radiusKm: 300, limit: 5 });
await getBuoyObservation('44008', { live: true });            // waveHeightM, dominantPeriodSec, waterTempC, windSpeedKts, pressureHpa
tideStationsNear(40.7, -74);
await getTidePredictions('8518750', { live: true });          // [{ time, type: 'H'|'L', heightM }]
```
All live functions accept `fetchImpl` for injection/testing. Types in `src/index.d.ts`.

## CLI / server / MCP

```sh
git clone https://github.com/Shadojus/open-air-sea && cd open-air-sea
node src/cli.mjs buoys 40.5 -69.5 --limit 3
node src/cli.mjs tide 8518750 --live
node src/server.mjs            # PORT, HOST, TRUST_PROXY=<number of reverse proxies>
node src/mcp.mjs               # MCP 2024-11-05 over stdio
```

> The package is **not published on npm or PyPI**. Run it from a clone of this repository; do not use `npx open-air-sea` or `pip install shadojus-air-sea`, since a package under those names would not come from this project.

REST: `/health`, `/openapi.json` (3.1.0), `/v1/aircraft/near?lat&lng&radiusNm&live`, `/v1/buoys/near`, `/v1/buoys/:id`, `/v1/tides/near`, `/v1/tides/:id`, `/v1/sources`. Responses carry `ETag` (`If-None-Match` → `304`); per-client rate limit with IPv6 clients bucketed by `/64` (`429` + `Retry-After`); URLs over 2048 characters → `414`.

MCP tools: `aircraft_near`, `buoys_near`, `buoy_observation`, `tide_stations_near`, `tide_predictions`.

## Security

- MCP server, CLI and library only read bundled data and call the three hosts above over HTTPS. They run no shell commands, take no file paths, write no files and need no keys.
- The REST server binds to `127.0.0.1` by default. Behind a reverse proxy set `TRUST_PROXY` to the number of proxies that append to `X-Forwarded-For`; leave it unset otherwise.
- Upstream text (e.g. aircraft callsigns) is untrusted: it is reduced to printable ASCII and length-capped. Escape it anyway when rendering HTML.
- Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```sh
npm test                      # node:test, no network
node tools/build-data.mjs     # data/air-sea.db via node:sqlite (Node >= 22.5)
node tools/gen-seed.mjs       # regenerate data/seed.json
node tools/gen-land.mjs <ne_50m_land.geojson> <ne_50m_lakes.geojson>  # regenerate docs/land.json
python -m unittest discover -s python/tests -t python
```

MIT © Shadojus. Data licenses per source above.
