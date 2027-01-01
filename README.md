# @shadojus/open-air-sea

Zero-dependency **ADS-B aircraft transponders**, **NOAA NDBC wave buoys**, **tide predictions** and bundled **airport and station catalogs** — as a Node library, REST API, CLI and MCP server. Python port in [`python/`](python), radar UI in [`docs/`](docs).

**Live Tool:** <https://open-air-sea.shadojus.com> (part of [shadojus.com/open](https://shadojus.com/open)).

## Data

| Source | Used for | License |
|---|---|---|
| [ADSB.lol](https://api.adsb.lol) `/v2/point/{lat}/{lon}/{radiusNm}` | live aircraft | ODbL-1.0 |
| [NOAA NDBC Realtime2](https://www.ndbc.noaa.gov/data/realtime2/) | live buoy observations | Public Domain |
| [NOAA CO-OPS](https://api.tidesandcurrents.noaa.gov/api/prod/datagetter) (`predictions`, MLLW, `hilo`, metric) | live tide predictions | Public Domain |
| [NOAA NDBC active stations](https://www.ndbc.noaa.gov/activestations.xml) | bundled catalog: 1,357 stations, 76 of them DART | Public Domain |
| [OurAirports](https://ourairports.com/data/) | bundled catalog: 6,164 airports in 237 countries | Public Domain |
| [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) 1:50m land and lakes | coastlines in `docs/land.json` | Public Domain |

Both bundled catalogs were fetched on 2026-11-29. The same list is machine-readable in [`data/SOURCES.json`](data/SOURCES.json) and at `/v1/sources`.

**Without `live`, nothing is measured.** The seed holds 62 real NDBC buoys and 42 real CO-OPS tide stations (ids and positions), but their observations and the 16 aircraft are illustrative samples, and seed tides are a rough single-constituent M2 estimate around mean sea level. Ask for `live: true` to get real data. Every live answer says what you got: `isLive` is true when it came from the upstream; `fallback` is true when live was requested, failed (`liveError`) and sample data was returned instead. **Not for navigation.**

Live adapters use HTTPS only, a fixed host allowlist (the three live hosts above), no redirects, a 15 s timeout and a 2 MB cap. NDBC is read with `Range: bytes=0-16384`, taking the newest non-missing value per field from the first 20 rows.

## Library

```js
import {
  aircraftNear, buoysNear, getBuoyObservation, tideStationsNear, getTidePredictions,
  ndbcStationsNear, airportsNear, searchAirports,
} from '@shadojus/open-air-sea';

const ac = await aircraftNear(40.7, -74, { radiusNm: 50, live: true });
// [{ hex, flight, lat, lng, altBaroFt, groundSpeedKt, trackDeg, verticalRateFpm, squawk, category, onGround, distanceNm, source }]
// plus ac.isLive, ac.fallback, ac.liveError — use aircraftReport(ac) for JSON output
buoysNear(40.5, -69.5, { radiusKm: 300, limit: 5 });          // seed buoys
await getBuoyObservation('44008', { live: true });            // waveHeightM, dominantPeriodSec, waterTempC, windSpeedKts, pressureHpa, observedAt
tideStationsNear(40.7, -74);                                  // seed tide stations
await getTidePredictions('8518750', { live: true });          // next 48 h: [{ time, type: 'H'|'L', heightM }], datum MLLW
ndbcStationsNear(20, -157, { radiusKm: 1500, dartOnly: true });   // bundled NDBC catalog
airportsNear(48.35, 11.78, { radiusKm: 150, limit: 5 });      // bundled OurAirports catalog
searchAirports('heathrow', { country: 'GB' });                // code, name, city or country
```

Invalid input throws `RangeError`. All live functions accept `fetchImpl` for injection/testing. Types in `src/index.d.ts`.

## CLI / server / MCP

```sh
git clone https://github.com/Shadojus/open-air-sea && cd open-air-sea
node src/cli.mjs aircraft 40.7 -74 --radius-nm 50 --live
node src/cli.mjs buoys 40.5 -69.5 --limit 3
node src/cli.mjs buoy 44008 --live
node src/cli.mjs tides 40.7,-74
node src/cli.mjs tide 8518750 --live
node src/cli.mjs stations 20 -157 --radius-km 1500 --dart
node src/cli.mjs airports 48.35 11.78 --limit 5
node src/cli.mjs airport heathrow --country GB
node src/cli.mjs serve --port 8787   # same as: node src/server.mjs  (PORT, HOST, TRUST_PROXY=<number of reverse proxies>)
node src/mcp.mjs                     # MCP 2024-11-05 over stdio; same as: node src/cli.mjs --mcp
```

The CLI prints JSON. It exits with 1 on invalid input or an unknown station and with 2 on wrong usage.

> The package is **not published on npm or PyPI**. Run it from a clone of this repository; do not use `npx open-air-sea` or `pip install shadojus-air-sea`, since a package under those names would not come from this project.

REST (GET, JSON, CORS open):

| Path | Parameters |
|---|---|
| `/health`, `/openapi.json` (3.1.0), `/v1/sources` | |
| `/v1/aircraft/near` | `lat`, `lng`, `radiusNm` (1–250, default 50), `live` |
| `/v1/buoys/near`, `/v1/tides/near` | `lat`, `lng`, `radiusKm` (default 300), `limit` (default 10) |
| `/v1/buoys/:id`, `/v1/tides/:id` | `live` |
| `/v1/stations/near` | `lat`, `lng`, `radiusKm` (default 500), `limit` (default 20), `dart` |
| `/v1/airports/near` | `lat`, `lng`, `radiusKm` (default 150), `limit` (default 20) |
| `/v1/airports/search` | `q`, `country`, `limit` (default 25) |

Responses carry `ETag` (`If-None-Match` → `304`). Errors are `{ "error": "…" }`: `400` invalid or missing parameter, `404` unknown path or station, `414` URL over 2048 characters, `429` + `Retry-After` per-client rate limit (IPv6 clients bucketed by `/64`), `503` + `Retry-After` too many parallel live lookups.

MCP tools: `aircraft_near`, `buoys_near`, `buoy_observation`, `tide_stations_near`, `tide_predictions`, `ndbc_stations_near`, `airports_near`, `airport_search`. `aircraft_near` returns `{ count, isLive, fallback, liveError, aircraft }`, like the REST API and the CLI. Unlike the library, REST and CLI, the MCP tools ask the upstream by default (an assistant asking for aircraft wants the real ones); pass `live: false` for the bundled samples.

## Security

- MCP server, CLI and library only read bundled data and call the three live hosts above over HTTPS. They run no shell commands, take no file paths, write no files and need no keys.
- The REST server binds to `127.0.0.1` by default. Behind a reverse proxy set `TRUST_PROXY` to the number of proxies that append to `X-Forwarded-For`; leave it unset otherwise.
- Upstream text (e.g. aircraft callsigns) is untrusted: it is reduced to printable ASCII and length-capped. Escape it anyway when rendering HTML.
- Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```sh
npm test                      # node:test, no network; also compares the Node and Python CLIs
python -m unittest discover -s python/tests -t python
node tools/gen-seed.mjs       # regenerate seed.json (data/, docs/ and python/ copies)
node tools/gen-world.mjs <airports.csv> <activestations.xml>   # regenerate the bundled catalogs from downloaded files
node tools/gen-land.mjs <ne_50m_land.geojson> <ne_50m_lakes.geojson>  # regenerate docs/land.json
node tools/build-data.mjs     # optional: data/air-sea.db via node:sqlite (Node >= 22.5)
```

The version lives in `package.json`; `python/pyproject.toml` and `python/shadojus_air_sea/core.py` must carry the same number (a test checks it).

MIT © Shadojus. Data licenses per source above.
