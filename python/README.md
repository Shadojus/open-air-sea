# shadojus-air-sea

Zero-dependency Python (stdlib-only) toolkit for ADS-B aircraft queries, NOAA NDBC buoy parsing, and M2 harmonic tide predictions.

## Installation

```bash
pip install ./python
```

Requires Python 3.9+ with no third-party dependencies.

## Quick Start

```python
from shadojus_air_sea import (
    aircraft_near,
    buoys_near,
    haversine_km,
    parse_ndbc,
    tide_extremes,
    tide_height,
    tide_stations_near,
)

# Great-circle distance
dist = haversine_km(37.7749, -122.4194, 34.0522, -118.2437)

# Offline seed queries (pass data_path=... to override seed.json location)
planes = aircraft_near(37.7749, -122.4194, radius_nm=100)
buoys = buoys_near(34.7, -72.73, radius_km=300, limit=5)
stations = tide_stations_near(37.8, -122.46, radius_km=300, limit=5)

# Harmonic M2 tide model
height_m = tide_height(stations[0], 1700000000)
extremes = tide_extremes(stations[0], 1700000000, hours=48)
```

## Running Tests

From the repository root:

```bash
python -m unittest discover -s python/tests -t python
```
