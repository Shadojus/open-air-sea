"""Zero-dependency ADS-B aircraft, NDBC buoy, and harmonic tide toolkit."""

from .core import (
    EARTH_RADIUS_KM,
    KM_PER_NM,
    M2_PERIOD_HOURS,
    aircraft_near,
    buoys_near,
    get_buoy_observation,
    get_tide_predictions,
    haversine_km,
    load_seed,
    parse_adsb_lol,
    parse_coops,
    parse_ndbc,
    tide_extremes,
    tide_height,
    tide_stations_near,
)

__all__ = [
    "EARTH_RADIUS_KM",
    "KM_PER_NM",
    "M2_PERIOD_HOURS",
    "aircraft_near",
    "buoys_near",
    "get_buoy_observation",
    "get_tide_predictions",
    "haversine_km",
    "load_seed",
    "parse_adsb_lol",
    "parse_coops",
    "parse_ndbc",
    "tide_extremes",
    "tide_height",
    "tide_stations_near",
]

__version__ = "0.1.0"
