"""Core stdlib-only implementation for shadojus-air-sea."""

from __future__ import annotations

import json
import math
import re
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

EARTH_RADIUS_KM = 6371.0088
KM_PER_NM = 1.852
M2_PERIOD_HOURS = 12.4206
KNOTS_PER_MPS = 1.943844
MAX_RESPONSE_BYTES = 2_000_000
ALLOWED_HOSTS = frozenset(
    {
        "api.adsb.lol",
        "www.ndbc.noaa.gov",
        "api.tidesandcurrents.noaa.gov",
    }
)

_NDBC_HEADER_RE = re.compile(r"^#\s*YY\s+MM\s+DD\b")


def _default_seed_candidates() -> Tuple[Path, ...]:
    here = Path(__file__).resolve().parent
    return (
        here.parent.parent / "data" / "seed.json",
        here / "data" / "seed.json",
        here / "seed.json",
        here.parent / "data" / "seed.json",
    )


@lru_cache(maxsize=8)
def _load_seed_cached(resolved_path: str) -> Dict[str, Any]:
    with open(resolved_path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def load_seed(data_path: Optional[Union[str, Path]] = None) -> Dict[str, Any]:
    """Load the seed snapshot JSON from an explicit path or default locations."""
    if data_path is not None:
        p = Path(data_path).resolve()
        if not p.is_file():
            raise FileNotFoundError(f"Seed file not found: {p}")
        return _load_seed_cached(str(p))

    for candidate in _default_seed_candidates():
        if candidate.is_file():
            return _load_seed_cached(str(candidate))

    searched = ", ".join(str(c) for c in _default_seed_candidates())
    raise FileNotFoundError(f"Could not locate seed.json (searched: {searched})")


def _validate_lat_lng(lat: float, lng: float) -> Tuple[float, float]:
    lat_f = float(lat)
    lng_f = float(lng)
    if not math.isfinite(lat_f) or lat_f < -90.0 or lat_f > 90.0:
        raise ValueError("lat must be a finite number in [-90, 90]")
    if not math.isfinite(lng_f) or lng_f < -180.0 or lng_f > 180.0:
        raise ValueError("lng must be a finite number in [-180, 180]")
    return lat_f, lng_f


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Great-circle distance in kilometers between two WGS84 coordinates."""
    rad = math.pi / 180.0
    d_lat = (lat2 - lat1) * rad
    d_lng = (lng2 - lng1) * rad
    a = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(lat1 * rad) * math.cos(lat2 * rad) * math.sin(d_lng / 2.0) ** 2
    )
    return EARTH_RADIUS_KM * 2.0 * math.asin(min(1.0, math.sqrt(a)))


def _default_fetch(url: str, timeout: float = 8.0) -> Any:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise ValueError("Only https URLs are allowed")
    if parsed.hostname not in ALLOWED_HOSTS:
        raise ValueError(f"Host not allowlisted: {parsed.hostname}")
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "shadojus-air-sea/0.1 (+https://github.com/shadojus/open-air-sea)",
            "Accept": "application/json, text/plain, */*",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("Upstream response exceeds maximum allowed size")
        return json.loads(raw.decode("utf-8"))


def _invoke_fetch(fetch: Optional[Callable[[str], Any]], url: str) -> Any:
    if fetch is None:
        return _default_fetch(url)
    result = fetch(url)
    if isinstance(result, (bytes, bytearray)):
        return json.loads(result.decode("utf-8"))
    if isinstance(result, str):
        return json.loads(result)
    if hasattr(result, "json") and callable(result.json):
        return result.json()
    if hasattr(result, "read") and callable(result.read):
        data = result.read()
        if isinstance(data, (bytes, bytearray)):
            data = data.decode("utf-8")
        return json.loads(data)
    return result


def _is_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def parse_adsb_lol(
    payload: Dict[str, Any],
    origin: Optional[Tuple[float, float]] = None,
) -> List[Dict[str, Any]]:
    """Normalize an ADSB.lol v2 response payload into aircraft dicts."""
    if not isinstance(payload, dict):
        raise ValueError("ADSB.lol payload must be a dict")
    ac_list = payload.get("ac")
    if not isinstance(ac_list, list):
        return []

    out: List[Dict[str, Any]] = []
    for raw in ac_list:
        if not isinstance(raw, dict):
            continue
        lat = raw.get("lat")
        lon = raw.get("lon")
        if not (_is_number(lat) and _is_number(lon)):
            continue
        alt_raw = raw.get("alt_baro")
        on_ground = isinstance(alt_raw, str) and alt_raw.strip().lower() == "ground"
        if on_ground:
            alt_ft: Optional[Union[int, float]] = 0
        elif _is_number(alt_raw):
            alt_ft = alt_raw
        else:
            alt_ft = None

        flight_raw = raw.get("flight")
        flight = flight_raw.strip() if isinstance(flight_raw, str) else ""

        item: Dict[str, Any] = {
            "hex": str(raw.get("hex", "")).lower(),
            "flight": flight,
            "lat": float(lat),
            "lng": float(lon),
            "altBaroFt": alt_ft,
            "groundSpeedKt": raw.get("gs") if _is_number(raw.get("gs")) else None,
            "trackDeg": raw.get("track") if _is_number(raw.get("track")) else None,
            "verticalRateFpm": raw.get("baro_rate") if _is_number(raw.get("baro_rate")) else None,
            "squawk": raw.get("squawk"),
            "category": raw.get("category"),
            "onGround": on_ground,
        }
        if origin is not None:
            dist_nm = haversine_km(origin[0], origin[1], float(lat), float(lon)) / KM_PER_NM
            item["distanceNm"] = round(dist_nm, 1)
        out.append(item)
    return out


def aircraft_near(
    lat: float,
    lng: float,
    radius_nm: float = 50,
    live: bool = False,
    fetch: Optional[Callable[[str], Any]] = None,
    data_path: Optional[Union[str, Path]] = None,
) -> List[Dict[str, Any]]:
    """Return aircraft within ``radius_nm`` nautical miles, sorted by ``distanceNm``."""
    lat_f, lng_f = _validate_lat_lng(lat, lng)
    radius_f = float(radius_nm)
    if not math.isfinite(radius_f) or radius_f <= 0 or radius_f > 250:
        raise ValueError("radius_nm must be a finite number in (0, 250]")

    if live:
        url = f"https://api.adsb.lol/v2/point/{lat_f}/{lng_f}/{round(radius_f)}"
        try:
            payload = _invoke_fetch(fetch, url)
            parsed = parse_adsb_lol(payload, origin=(lat_f, lng_f))
            results = []
            for ac in parsed:
                if ac["distanceNm"] <= radius_f:
                    entry = dict(ac)
                    entry["source"] = "adsb-lol"
                    results.append(entry)
            results.sort(key=lambda a: a["distanceNm"])
            return results
        except Exception:
            pass

    seed = load_seed(data_path)
    results = []
    for ac in seed.get("aircraft", []):
        dist_nm = round(haversine_km(lat_f, lng_f, ac["lat"], ac["lng"]) / KM_PER_NM, 1)
        if dist_nm <= radius_f:
            entry = dict(ac)
            entry["onGround"] = entry.get("altBaroFt") == 0
            entry["distanceNm"] = dist_nm
            entry["source"] = "seed"
            results.append(entry)
    results.sort(key=lambda a: a["distanceNm"])
    return results


def _nearest_stations(
    stations: Sequence[Dict[str, Any]],
    lat: float,
    lng: float,
    radius_km: float,
    limit: Optional[int],
) -> List[Dict[str, Any]]:
    lat_f, lng_f = _validate_lat_lng(lat, lng)
    radius_f = float(radius_km)
    if not math.isfinite(radius_f) or radius_f < 0 or radius_f > 20000:
        raise ValueError("radius_km must be a finite number in [0, 20000]")
    if limit is not None:
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
            raise ValueError("limit must be a positive integer or None")

    results: List[Dict[str, Any]] = []
    for st in stations:
        dist_km = round(haversine_km(lat_f, lng_f, st["lat"], st["lng"]), 1)
        if dist_km <= radius_f:
            entry = dict(st)
            entry["distanceKm"] = dist_km
            results.append(entry)
    results.sort(key=lambda s: s["distanceKm"])
    if limit is not None:
        return results[:limit]
    return results


def buoys_near(
    lat: float,
    lng: float,
    radius_km: float = 300,
    limit: int = 10,
    data_path: Optional[Union[str, Path]] = None,
) -> List[Dict[str, Any]]:
    """Return NDBC buoys within ``radius_km`` km, sorted ascending by ``distanceKm``."""
    seed = load_seed(data_path)
    return _nearest_stations(seed.get("buoys", []), lat, lng, radius_km, limit)


def tide_stations_near(
    lat: float,
    lng: float,
    radius_km: float = 300,
    limit: int = 10,
    data_path: Optional[Union[str, Path]] = None,
) -> List[Dict[str, Any]]:
    """Return tide stations within ``radius_km`` km, sorted ascending by ``distanceKm``."""
    seed = load_seed(data_path)
    return _nearest_stations(seed.get("tideStations", []), lat, lng, radius_km, limit)


def _parse_ndbc_float(token: Optional[str]) -> Optional[float]:
    if token is None or token == "" or token == "MM":
        return None
    try:
        val = float(token)
    except ValueError:
        return None
    return val if math.isfinite(val) else None


def parse_ndbc(text: str) -> Dict[str, Any]:
    """Parse the first (latest) data row of an NDBC realtime2 whitespace table."""
    lines = [line for line in str(text).splitlines() if line.strip()]
    header_idx = -1
    for idx, line in enumerate(lines):
        if _NDBC_HEADER_RE.match(line):
            header_idx = idx
            break
    if header_idx < 0:
        raise ValueError("NDBC header line not found")

    cols = lines[header_idx].lstrip("#").strip().split()
    data_row: Optional[str] = None
    for line in lines[header_idx + 1 :]:
        if not line.lstrip().startswith("#"):
            data_row = line
            break
    if data_row is None:
        raise ValueError("NDBC table contains no data rows")

    values = data_row.strip().split()
    col_index = {name: i for i, name in enumerate(cols)}

    def get_col(name: str) -> Optional[float]:
        idx = col_index.get(name)
        if idx is None or idx >= len(values):
            return None
        return _parse_ndbc_float(values[idx])

    observed_at: Optional[str] = None
    if len(values) >= 5:
        try:
            year = int(values[0])
            if year < 100:
                year += 2000
            observed_at = f"{year:04d}-{values[1]}-{values[2]}T{values[3]}:{values[4]}:00Z"
        except ValueError:
            observed_at = None

    wspd = get_col("WSPD")
    return {
        "observedAt": observed_at,
        "waveHeightM": get_col("WVHT"),
        "dominantPeriodSec": get_col("DPD"),
        "waterTempC": get_col("WTMP"),
        "windSpeedKts": None if wspd is None else round(wspd * KNOTS_PER_MPS, 1),
        "pressureHpa": get_col("PRES"),
    }


def tide_height(station: Dict[str, Any], epoch_seconds: float) -> float:
    """Compute M2 harmonic tide height in meters at ``epoch_seconds``."""
    epoch_h = float(epoch_seconds) / 3600.0
    msl = float(station["mslM"])
    tide_range = float(station["rangeM"])
    phase_rad = float(station["m2PhaseDeg"]) * math.pi / 180.0
    return msl + (tide_range / 2.0) * math.cos(
        2.0 * math.pi * epoch_h / M2_PERIOD_HOURS - phase_rad
    )


def tide_extremes(
    station: Dict[str, Any],
    start_epoch: float,
    hours: float = 48,
) -> List[Dict[str, Any]]:
    """Return high ('H') and low ('L') M2 harmonic tide extremes over ``hours``."""
    msl = float(station["mslM"])
    tide_range = float(station["rangeM"])
    phase_rad = float(station["m2PhaseDeg"]) * math.pi / 180.0

    t0 = float(start_epoch) / 3600.0
    t1 = t0 + float(hours)
    k_min = math.ceil(((2.0 * math.pi * t0) / M2_PERIOD_HOURS - phase_rad) / math.pi)

    extremes: List[Dict[str, Any]] = []
    k = k_min
    while True:
        t_h = ((phase_rad + k * math.pi) * M2_PERIOD_HOURS) / (2.0 * math.pi)
        if t_h > t1:
            break
        is_high = (k % 2) == 0
        dt = datetime.fromtimestamp(t_h * 3600.0, tz=timezone.utc)
        height = round(msl + (1.0 if is_high else -1.0) * (tide_range / 2.0), 3)
        extremes.append(
            {
                "time": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "type": "H" if is_high else "L",
                "heightM": height,
            }
        )
        k += 1
    return extremes
