"""Command-line interface for shadojus-air-sea (same commands and JSON output as the Node CLI)."""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Any, List, Optional, Tuple

from .core import (
    __version__,
    aircraft_near,
    airports_near,
    buoys_near,
    get_buoy_observation,
    get_tide_predictions,
    ndbc_stations_near,
    search_airports,
    tide_stations_near,
)


def _parse_coords(coords: List[str]) -> Tuple[float, float]:
    if len(coords) == 1 and "," in coords[0]:
        parts = [p.strip() for p in coords[0].split(",")]
        if len(parts) != 2 or not parts[0] or not parts[1]:
            raise ValueError("expected <lat>,<lng> or <lat> <lng>")
        return float(parts[0]), float(parts[1])
    if len(coords) == 2:
        return float(coords[0]), float(coords[1])
    raise ValueError("expected <lat> <lng> or <lat>,<lng>")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="open-air-sea",
        description="ADS-B aircraft, NOAA NDBC buoys, tides and airports. Output is JSON. "
        "Without --live, aircraft, buoy observations and tides are bundled samples.",
    )
    parser.add_argument("--version", action="version", version=__version__)
    sub = parser.add_subparsers(dest="command", required=True)

    def add(name: str, help_text: str) -> argparse.ArgumentParser:
        p = sub.add_parser(name, help=help_text)
        # Accepted for compatibility with the Node CLI; the output is always JSON.
        p.add_argument("--json", action="store_true", help=argparse.SUPPRESS)
        return p

    def add_near(name: str, help_text: str, radius_km: float, limit: int) -> argparse.ArgumentParser:
        p = add(name, help_text)
        p.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
        p.add_argument("--radius-km", type=float, default=radius_km, help=f"Search radius in km (default {radius_km:g})")
        p.add_argument("--limit", type=int, default=limit, help=f"Maximum results (default {limit})")
        return p

    p_ac = add("aircraft", "ADS-B aircraft near coordinates")
    p_ac.add_argument("coords", nargs="+", help="<lat> <lng> or <lat>,<lng>")
    p_ac.add_argument("--radius-nm", type=float, default=50.0, help="Search radius in NM (default 50)")
    p_ac.add_argument("--live", action="store_true", help="Fetch live ADSB.lol data")

    add_near("buoys", "Seed NDBC buoys near coordinates", 300.0, 10)

    p_buoy = add("buoy", "Observation for a single NDBC station")
    p_buoy.add_argument("station_id", help="NDBC station ID (e.g. 44008)")
    p_buoy.add_argument("--live", action="store_true", help="Fetch live NDBC realtime2")

    add_near("tides", "Seed NOAA CO-OPS tide stations near coordinates", 300.0, 10)

    p_tide = add("tide", "High/low tides for the next 48 hours")
    p_tide.add_argument("station_id", help="CO-OPS station ID (e.g. 8518750)")
    p_tide.add_argument("--live", action="store_true", help="Fetch live NOAA CO-OPS predictions")

    p_st = add_near("stations", "Active NDBC stations near coordinates (bundled catalog)", 500.0, 20)
    p_st.add_argument("--dart", action="store_true", help="Only DART tsunami stations")

    add_near("airports", "Airports near coordinates (bundled OurAirports catalog)", 150.0, 20)

    p_ap = add("airport", "Search airports by code, name, city or country")
    p_ap.add_argument("query", nargs="*", help="IATA/ICAO code, name or city")
    p_ap.add_argument("--country", default="", help="ISO 3166-1 alpha-2 code, e.g. US")
    p_ap.add_argument("--limit", type=int, default=25, help="Maximum results (default 25)")

    return parser


def _run(args: argparse.Namespace) -> Any:
    def known(result: Any) -> Any:
        if result is None:
            raise ValueError(f"unknown station: {args.station_id}")
        return result

    cmd = args.command
    if cmd == "buoy":
        return known(get_buoy_observation(args.station_id, live=args.live))
    if cmd == "tide":
        return known(get_tide_predictions(args.station_id, live=args.live))
    if cmd == "airport":
        if not args.query and not args.country:
            raise ValueError("airport needs a code, a name or --country")
        return search_airports(" ".join(args.query), country=args.country, limit=args.limit)

    lat, lng = _parse_coords(args.coords)
    if cmd == "aircraft":
        return aircraft_near(lat, lng, radius_nm=args.radius_nm, live=args.live).report()
    near = {"radius_km": args.radius_km, "limit": args.limit}
    if cmd == "buoys":
        return buoys_near(lat, lng, **near)
    if cmd == "tides":
        return tide_stations_near(lat, lng, **near)
    if cmd == "stations":
        return ndbc_stations_near(lat, lng, dart_only=args.dart, **near)
    return airports_near(lat, lng, **near)


_NEG_COORD_PAIR_RE = re.compile(r"^(-(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$")
_COORD_COMMANDS = frozenset({"aircraft", "buoys", "tides", "stations", "airports"})


def _normalize_argv(argv: Optional[List[str]]) -> List[str]:
    tokens = list(sys.argv[1:] if argv is None else argv)
    cmd = next((t for t in tokens if not t.startswith("-")), None)
    if cmd not in _COORD_COMMANDS:
        return tokens
    out: List[str] = []
    for tok in tokens:
        m = _NEG_COORD_PAIR_RE.match(tok.strip())
        if m:
            out.extend((m.group(1), m.group(2)))
        else:
            out.append(tok)
    return out


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(_normalize_argv(argv))
    try:
        result = _run(args)
    except ValueError as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
