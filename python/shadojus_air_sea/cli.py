"""Command-line interface for shadojus-air-sea."""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any, List, Optional, Tuple

from .core import (
    aircraft_near,
    buoys_near,
    get_buoy_observation,
    get_tide_predictions,
    tide_stations_near,
)


def _parse_coords(coords: List[str]) -> Tuple[float, float]:
    if len(coords) == 1 and "," in coords[0]:
        parts = [p.strip() for p in coords[0].split(",")]
        if len(parts) != 2 or not parts[0] or not parts[1]:
            raise ValueError("Expected <lat>,<lng> or <lat> <lng>")
        return float(parts[0]), float(parts[1])
    if len(coords) == 2:
        return float(coords[0]), float(coords[1])
    raise ValueError("Expected <lat> <lng> or <lat>,<lng>")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="open-air-sea",
        description="Query ADS-B aircraft, NOAA NDBC buoys, and harmonic tide stations.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_ac = sub.add_parser("aircraft", help="Find ADS-B aircraft near coordinates")
    p_ac.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
    p_ac.add_argument("--radius-nm", type=float, default=50.0, help="Search radius in NM")
    p_ac.add_argument("--live", action="store_true", default=False, help="Fetch live ADSB.lol data")
    p_ac.add_argument("--json", action="store_true", default=True, help="Output JSON (default)")

    p_buoys = sub.add_parser("buoys", help="Find NDBC buoys near coordinates")
    p_buoys.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
    p_buoys.add_argument("--radius-km", type=float, default=300.0, help="Search radius in km")
    p_buoys.add_argument("--limit", type=int, default=10, help="Maximum results")
    p_buoys.add_argument("--json", action="store_true", default=True, help="Output JSON (default)")

    p_buoy = sub.add_parser("buoy", help="Get observation for a single NDBC buoy")
    p_buoy.add_argument("station_id", help="NDBC station ID (e.g. 44008)")
    p_buoy.add_argument("--live", action="store_true", default=False, help="Fetch live NDBC realtime2")
    p_buoy.add_argument("--json", action="store_true", default=True, help="Output JSON (default)")

    p_tides = sub.add_parser("tides", help="Find NOAA CO-OPS tide stations near coordinates")
    p_tides.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
    p_tides.add_argument("--radius-km", type=float, default=300.0, help="Search radius in km")
    p_tides.add_argument("--limit", type=int, default=10, help="Maximum results")
    p_tides.add_argument("--json", action="store_true", default=True, help="Output JSON (default)")

    p_tide = sub.add_parser("tide", help="Get 48h high/low tide predictions for a station")
    p_tide.add_argument("station_id", help="CO-OPS station ID (e.g. 8518750)")
    p_tide.add_argument("--live", action="store_true", default=False, help="Fetch live NOAA CO-OPS")
    p_tide.add_argument("--json", action="store_true", default=True, help="Output JSON (default)")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    result: Any
    if args.command == "aircraft":
        lat, lng = _parse_coords(args.coords)
        result = aircraft_near(lat, lng, radius_nm=args.radius_nm, live=args.live)
    elif args.command == "buoys":
        lat, lng = _parse_coords(args.coords)
        result = buoys_near(lat, lng, radius_km=args.radius_km, limit=args.limit)
    elif args.command == "buoy":
        result = get_buoy_observation(args.station_id, live=args.live)
    elif args.command == "tides":
        lat, lng = _parse_coords(args.coords)
        result = tide_stations_near(lat, lng, radius_km=args.radius_km, limit=args.limit)
    elif args.command == "tide":
        result = get_tide_predictions(args.station_id, live=args.live)
    else:  # pragma: no cover
        parser.error(f"Unknown command: {args.command}")
        return 2

    sys.stdout.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
