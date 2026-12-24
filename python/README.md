# shadojus-air-sea

Zero-dependency Python (stdlib-only) port of [open-air-sea](https://github.com/Shadojus/open-air-sea): ADS-B aircraft, NOAA NDBC buoys, tide predictions and bundled airport and station catalogs. Same data, same results and the same CLI as the Node package.

## Installation

```bash
git clone https://github.com/Shadojus/open-air-sea && cd open-air-sea
pip install ./python
```

Requires Python 3.9+ with no third-party dependencies. The package is **not published on PyPI**; do not `pip install shadojus-air-sea` by name.

## Quick Start

```python
from shadojus_air_sea import (
    aircraft_near, buoys_near, get_buoy_observation, tide_stations_near, get_tide_predictions,
    ndbc_stations_near, airports_near, search_airports,
)

planes = aircraft_near(40.7, -74, radius_nm=50, live=True)
planes.is_live, planes.fallback, planes.live_error    # where the list came from; planes.report() for JSON

buoys_near(40.5, -69.5, radius_km=300, limit=5)       # seed buoys
get_buoy_observation("44008", live=True)              # waveHeightM, dominantPeriodSec, waterTempC, windSpeedKts, pressureHpa
tide_stations_near(40.7, -74)                         # seed tide stations
get_tide_predictions("8518750", live=True)            # next 48 h of highs and lows, datum MLLW
ndbc_stations_near(20, -157, radius_km=1500, dart_only=True)
airports_near(48.35, 11.78, radius_km=150, limit=5)
search_airports("heathrow", country="GB")
```

Without `live=True` nothing is measured: aircraft and buoy observations are illustrative samples and tides are a rough M2 estimate. Invalid input raises `ValueError`. **Not for navigation.**

## CLI

```bash
open-air-sea aircraft 40.7 -74 --radius-nm 50 --live
open-air-sea buoy 44008 --live
open-air-sea airport heathrow --country GB
open-air-sea --help
```

## Running Tests

From the repository root:

```bash
python -m unittest discover -s python/tests -t python
```
