"""Core stdlib-only implementation for shadojus-air-sea."""

from __future__ import annotations

import gzip
import json
import math
import re
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

__version__ = "0.2.0"

EARTH_RADIUS_KM = 6371.0088
KM_PER_NM = 1.852
M2_PERIOD_HOURS = 12.4206
KNOTS_PER_MPS = 1.943844
TIDE_WINDOW_HOURS = 48
MAX_RESPONSE_BYTES = 2_000_000
MAX_LIMIT = 500
# Hosts the live adapters may call; the same list as the "host" entries in data/SOURCES.json.
ALLOWED_HOSTS = frozenset(
    {
        "api.adsb.lol",
        "www.ndbc.noaa.gov",
        "api.tidesandcurrents.noaa.gov",
    }
)

_TIMESTAMP_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00Z")
_NDBC_HEADER_RE = re.compile(r"^#\s*YY\s+MM\s+DD\b")


def _default_seed_candidates() -> Tuple[Path, ...]:
    here = Path(__file__).resolve().parent
    return (
        here / "seed.json",
        here / "data" / "seed.json",
        here.parent.parent / "data" / "seed.json",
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
    if lat is None or isinstance(lat, bool) or (isinstance(lat, str) and lat.strip() == ""):
        raise ValueError("lat must be a finite number in [-90, 90]")
    if lng is None or isinstance(lng, bool) or (isinstance(lng, str) and lng.strip() == ""):
        raise ValueError("lng must be a finite number in [-180, 180]")
    lat_f = float(lat)
    lng_f = float(lng)
    if not math.isfinite(lat_f) or lat_f < -90.0 or lat_f > 90.0:
        raise ValueError("lat must be a finite number in [-90, 90]")
    if not math.isfinite(lng_f) or lng_f < -180.0 or lng_f > 180.0:
        raise ValueError("lng must be a finite number in [-180, 180]")
    return lat_f, lng_f


def _validate_radius_km(radius_km: float) -> float:
    if radius_km is None or isinstance(radius_km, bool):
        raise ValueError("radius_km must be a finite number in [0, 20000]")
    radius_f = float(radius_km)
    if not math.isfinite(radius_f) or radius_f < 0 or radius_f > 20000:
        raise ValueError("radius_km must be a finite number in [0, 20000]")
    return radius_f


def _validate_limit(limit: Optional[int]) -> Optional[int]:
    if limit is None:
        return None
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1 or limit > MAX_LIMIT:
        raise ValueError(f"limit must be an integer in [1, {MAX_LIMIT}] or None")
    return limit


def _coord(value: float) -> str:
    """Plain decimal for URLs: ``str(1e-07)`` would put "1e-07" into the path."""
    text = f"{value:.5f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


class LiveList(list):
    """A list of results that also says where they came from.

    ``is_live``: the data came from the upstream. ``fallback``: live was requested, failed
    (``live_error``) and bundled sample data was returned instead.
    """

    is_live: bool = False
    fallback: bool = False
    live_error: Optional[str] = None

    def report(self) -> Dict[str, Any]:
        """Plain dict for JSON output, the same shape as the REST API and the Node CLI."""
        return {
            "count": len(self),
            "isLive": self.is_live,
            "fallback": self.fallback,
            "liveError": self.live_error,
            "aircraft": list(self),
        }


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


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects: following one would leave the host allowlist."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _default_fetch_text(
    url: str,
    timeout: float = 15.0,
    headers: Optional[Dict[str, str]] = None,
) -> str:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise ValueError("Only https URLs are allowed")
    if parsed.hostname not in ALLOWED_HOSTS:
        raise ValueError(f"Host not allowlisted: {parsed.hostname}")
    req_headers = {
        "User-Agent": f"shadojus-air-sea/{__version__} (+https://github.com/Shadojus/open-air-sea)",
        "Accept": "application/json, text/plain, */*",
    }
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    with _OPENER.open(req, timeout=timeout) as resp:
        status = getattr(resp, "status", 200)
        if status not in (200, 206):
            raise ValueError(f"Upstream HTTP {status}")
        raw = resp.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("Upstream response exceeds maximum allowed size")
        return raw.decode("utf-8", errors="replace")


def _default_fetch(url: str, timeout: float = 15.0) -> Any:
    return json.loads(_default_fetch_text(url, timeout=timeout))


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


def _clean_text(val: Any, max_len: int) -> str:
    """Untrusted upstream text: keep printable ASCII only and cap the length."""
    if isinstance(val, bool) or not isinstance(val, (str, int, float)):
        return ""
    return re.sub(r"[^\x20-\x7e]", "", str(val)).strip()[:max_len]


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

        item: Dict[str, Any] = {
            "hex": _clean_text(raw.get("hex"), 7).lower(),
            "flight": _clean_text(raw.get("flight"), 8),
            "lat": float(lat),
            "lng": float(lon),
            "altBaroFt": alt_ft,
            "groundSpeedKt": raw.get("gs") if _is_number(raw.get("gs")) else None,
            "trackDeg": raw.get("track") if _is_number(raw.get("track")) else None,
            "verticalRateFpm": raw.get("baro_rate") if _is_number(raw.get("baro_rate")) else None,
            "squawk": _clean_text(raw.get("squawk"), 4) or None,
            "category": _clean_text(raw.get("category"), 2) or None,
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
) -> LiveList:
    """Return aircraft within ``radius_nm`` nautical miles, sorted by ``distanceNm``.

    The returned list carries ``is_live``, ``fallback`` and ``live_error``.
    """
    lat_f, lng_f = _validate_lat_lng(lat, lng)
    if radius_nm is None or isinstance(radius_nm, bool):
        raise ValueError("radius_nm must be a finite number in [1, 250]")
    radius_f = float(radius_nm)
    if not math.isfinite(radius_f) or radius_f < 1 or radius_f > 250:
        raise ValueError("radius_nm must be a finite number in [1, 250]")

    results = LiveList()
    if live:
        url = f"https://api.adsb.lol/v2/point/{_coord(lat_f)}/{_coord(lng_f)}/{math.ceil(radius_f)}"
        try:
            payload = _invoke_fetch(fetch, url)
            for ac in parse_adsb_lol(payload, origin=(lat_f, lng_f)):
                if ac["distanceNm"] <= radius_f:
                    entry = dict(ac)
                    entry["source"] = "adsb-lol"
                    results.append(entry)
            results.sort(key=lambda a: a["distanceNm"])
            results.is_live = True
            return results
        except Exception as exc:
            results = LiveList()
            results.fallback = True
            results.live_error = _clean_text(str(exc), 200)

    seed = load_seed(data_path)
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
    radius_f = _validate_radius_km(radius_km)
    limit = _validate_limit(limit)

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
    """Parse up to the first 20 data rows (newest first) of an NDBC realtime2 table.

    Each field is the newest non-MM value. ``observedAt`` is the time of the newest row; a field
    that row reports as missing comes from an older row.
    """
    lines = [line for line in str(text).splitlines() if line.strip()]
    header_idx = -1
    for idx, line in enumerate(lines):
        if _NDBC_HEADER_RE.match(line):
            header_idx = idx
            break
    if header_idx < 0:
        raise ValueError("NDBC header line not found")

    cols = lines[header_idx].lstrip("#").strip().split()
    col_index = {name: i for i, name in enumerate(cols)}

    data_rows: List[List[str]] = []
    for line in lines[header_idx + 1 :]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = stripped.split()
        if len(parts) < 5:
            continue
        data_rows.append(parts)
        if len(data_rows) >= 20:
            break
    if not data_rows:
        raise ValueError("NDBC table contains no data rows")

    first = data_rows[0]
    observed_at: Optional[str]
    try:
        year = int(first[0])
        if year < 100:
            year += 2000
        observed_at = f"{year:04d}-{first[1]}-{first[2]}T{first[3]}:{first[4]}:00Z"
        if not _TIMESTAMP_RE.fullmatch(observed_at):
            observed_at = None
    except ValueError:
        observed_at = None

    def newest_col(name: str) -> Optional[float]:
        idx = col_index.get(name)
        if idx is None:
            return None
        for row in data_rows:
            if idx < len(row):
                val = _parse_ndbc_float(row[idx])
                if val is not None:
                    return val
        return None

    wspd = newest_col("WSPD")
    return {
        "observedAt": observed_at,
        "waveHeightM": newest_col("WVHT"),
        "dominantPeriodSec": newest_col("DPD"),
        "waterTempC": newest_col("WTMP"),
        "windSpeedKts": None if wspd is None else round(wspd * KNOTS_PER_MPS, 1),
        "pressureHpa": newest_col("PRES"),
    }


def parse_coops(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Parse NOAA CO-OPS hilo predictions JSON into normalized extremes."""
    if not isinstance(payload, dict):
        raise ValueError("CO-OPS payload must be a dict")
    if payload.get("error"):
        err = payload["error"]
        msg = err.get("message") if isinstance(err, dict) else str(err)
        raise ValueError(msg or "CO-OPS error")
    preds = payload.get("predictions")
    if not isinstance(preds, list):
        return []
    out: List[Dict[str, Any]] = []
    for p in preds:
        if not isinstance(p, dict):
            continue
        raw_v = p.get("v")
        if isinstance(raw_v, bool):
            continue
        try:
            height = round(float(raw_v), 3)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(height):
            continue
        time_str = str(p.get("t", "")).replace(" ", "T") + ":00Z"
        if not _TIMESTAMP_RE.fullmatch(time_str):
            continue
        out.append(
            {
                "time": time_str,
                "type": "H" if p.get("type") == "H" else "L",
                "heightM": height,
            }
        )
    return out


_STATION_ID_RE = re.compile(r"[A-Za-z0-9]{3,10}")
_NO_OBSERVATION = {
    "waveHeightM": None,
    "dominantPeriodSec": None,
    "waterTempC": None,
    "windSpeedKts": None,
    "pressureHpa": None,
}


def get_buoy_observation(
    station_id: str,
    live: bool = False,
    fetch: Optional[Callable[[str], Any]] = None,
    data_path: Optional[Union[str, Path]] = None,
    timeout: float = 15.0,
) -> Optional[Dict[str, Any]]:
    """Return latest observation for an NDBC buoy (live Range fetch with seed fallback)."""
    sid = str(station_id).strip()
    if not _STATION_ID_RE.fullmatch(sid):
        raise ValueError("invalid stationId")
    sid_up = sid.upper()
    seed = load_seed(data_path)
    st = next((b for b in seed.get("buoys", []) if str(b.get("id", "")).upper() == sid_up), None)
    # Stations outside the seed still get their name and position from the bundled NDBC catalog.
    meta = st if st is not None else _ndbc_station(sid_up)

    live_error: Optional[str] = None
    if live:
        url = f"https://www.ndbc.noaa.gov/data/realtime2/{sid_up}.txt"
        try:
            if fetch is None:
                text = _default_fetch_text(url, timeout=timeout, headers={"Range": "bytes=0-16384"})
            else:
                res = fetch(url)
                if isinstance(res, (bytes, bytearray)):
                    text = res.decode("utf-8", errors="replace")
                elif hasattr(res, "read") and callable(res.read):
                    raw = res.read()
                    text = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
                else:
                    text = str(res)
            obs = parse_ndbc(text)
            return {
                "id": sid_up,
                "name": meta.get("name") if meta else None,
                "lat": meta.get("lat") if meta else None,
                "lng": meta.get("lng") if meta else None,
                "source": "noaa-ndbc",
                "isLive": True,
                "fallback": False,
                "liveError": None,
                **obs,
            }
        except Exception as exc:
            live_error = _clean_text(str(exc), 200)

    if meta is None:
        return None
    return {
        "id": meta["id"],
        "name": meta["name"],
        "lat": meta["lat"],
        "lng": meta["lng"],
        # A station known only from the catalog has no sample observation: all fields stay None.
        "source": "seed" if st is not None else "ndbc-catalog",
        "isLive": False,
        "fallback": bool(live),
        "liveError": live_error,
        "observedAt": None,
        **((st or {}).get("observation") or _NO_OBSERVATION),
    }


def get_tide_predictions(
    station_id: str,
    live: bool = False,
    fetch: Optional[Callable[[str], Any]] = None,
    now: Optional[float] = None,
    data_path: Optional[Union[str, Path]] = None,
    timeout: float = 15.0,
) -> Optional[Dict[str, Any]]:
    """Return high/low tides from now to now + 48 h (live NOAA CO-OPS with harmonic M2 fallback)."""
    sid = str(station_id).strip()
    if not _STATION_ID_RE.fullmatch(sid):
        raise ValueError("invalid stationId")
    seed = load_seed(data_path)
    st = next((s for s in seed.get("tideStations", []) if str(s.get("id", "")) == sid), None)
    epoch_sec = float(now) if now is not None else datetime.now(timezone.utc).timestamp()

    live_error: Optional[str] = None
    if live:
        # CO-OPS starts at midnight UTC of begin_date: ask for 72 h and keep the same window as the
        # seed model (now … now + 48 h), instead of a list that starts in the past and ends early.
        start = datetime.fromtimestamp(epoch_sec, tz=timezone.utc)
        begin = start.strftime("%Y%m%d")
        lo = start.strftime("%Y-%m-%dT%H:%M:%SZ")
        hi = (start + timedelta(hours=TIDE_WINDOW_HOURS)).strftime("%Y-%m-%dT%H:%M:%SZ")
        url = (
            f"https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station={sid}"
            f"&product=predictions&datum=MLLW&interval=hilo&units=metric&time_zone=gmt"
            f"&format=json&begin_date={begin}&range=72"
        )
        try:
            payload = _default_fetch(url, timeout=timeout) if fetch is None else _invoke_fetch(fetch, url)
            # Same fixed-width UTC format on both sides, so plain string comparison is correct.
            predictions = [p for p in parse_coops(payload) if lo <= p["time"] <= hi]
            return {
                "id": sid,
                "name": st.get("name") if st else None,
                "source": "noaa-coops",
                "isLive": True,
                "fallback": False,
                "liveError": None,
                "datum": "MLLW",
                "predictions": predictions,
            }
        except Exception as exc:
            live_error = _clean_text(str(exc), 200)

    if st is None:
        return None
    return {
        "id": sid,
        "name": st["name"],
        "source": "seed",
        "isLive": False,
        "fallback": bool(live),
        "liveError": live_error,
        "datum": "MSL (harmonic M2 approximation)",
        "predictions": tide_extremes(st, epoch_sec, hours=TIDE_WINDOW_HOURS),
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


# ---------- bundled catalogs: OurAirports airports and NDBC active stations ----------

_AIRPORT_TYPES = {"L": "large_airport", "M": "medium_airport"}


@lru_cache(maxsize=4)
def _load_catalog(name: str) -> Dict[str, Any]:
    here = Path(__file__).resolve().parent
    for candidate in (here / name, here.parent.parent / "data" / name):
        if candidate.is_file():
            with gzip.open(candidate, "rt", encoding="utf-8") as fh:
                return json.load(fh)
    raise FileNotFoundError(f"Could not locate {name}")


def load_world_airports() -> Dict[str, Any]:
    """The bundled OurAirports catalog (public domain)."""
    return _load_catalog("airports-world.json.gz")


def load_world_buoys() -> Dict[str, Any]:
    """The bundled catalog of active NDBC stations (public domain)."""
    return _load_catalog("buoys-world.json.gz")


def _airport(row: Sequence[Any]) -> Dict[str, Any]:
    iata, icao, name, city, country, continent, lat, lng, elev_ft, type_code, scheduled = row
    return {
        "iata": iata,
        "icao": icao,
        "name": name,
        "city": city,
        "country": country,
        "continent": continent,
        "lat": lat,
        "lng": lng,
        "elevFt": elev_ft,
        "type": _AIRPORT_TYPES.get(type_code, "scheduled_airport"),
        "scheduled": bool(scheduled),
    }


def search_airports(query: str = "", country: str = "", limit: int = 25) -> List[Dict[str, Any]]:
    """Search airports by IATA/ICAO code, name, city or country code.

    Exact code matches come first, then names or cities that start with the query, then any
    other match; larger airports first.
    """
    for name, value in (("query", query), ("country", country)):
        if value is not None and not isinstance(value, str):
            raise ValueError(f"{name} must be a string")
    q = (query or "").strip().lower()
    cc = (country or "").strip().upper()
    limit = _validate_limit(limit)
    hits: List[Tuple[int, Sequence[Any]]] = []
    for row in load_world_airports()["airports"]:
        iata, icao, name, city, iso_country = row[0], row[1], row[2], row[3], row[4]
        if cc and cc != "ALL" and iso_country != cc:
            continue
        rank = 0
        if q:
            n, c = name.lower(), city.lower()
            if q in (iata.lower(), icao.lower()):
                rank = 0
            elif n.startswith(q) or c.startswith(q):
                rank = 1
            elif q in f"{iata} {icao} {n} {c} {iso_country}".lower():
                rank = 2
            else:
                continue
        hits.append((rank * 3 + {"L": 0, "M": 1}.get(row[9], 2), row))
    hits.sort(key=lambda h: h[0])  # stable: equal ranks keep the catalog order
    return [_airport(row) for _, row in hits[:limit]]


def airports_near(lat: float, lng: float, radius_km: float = 150, limit: int = 20) -> List[Dict[str, Any]]:
    """Return airports within ``radius_km`` km, sorted ascending by ``distanceKm``."""
    lat_f, lng_f = _validate_lat_lng(lat, lng)
    radius_f = _validate_radius_km(radius_km)
    limit = _validate_limit(limit)
    hits = []
    for row in load_world_airports()["airports"]:
        dist = haversine_km(lat_f, lng_f, row[6], row[7])
        if dist <= radius_f:
            entry = _airport(row)
            entry["distanceKm"] = round(dist, 1)
            hits.append(entry)
    hits.sort(key=lambda a: a["distanceKm"])
    return hits[:limit]


def _station(b: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": b["id"],
        "name": b["n"],
        "lat": b["lat"],
        "lng": b["lon"],
        "owner": b["o"],
        "program": b["p"],
        "type": b["t"],
        "met": bool(b["met"]),
        "currents": bool(b["cur"]),
        "waterQuality": bool(b["wq"]),
        "dart": bool(b["dart"]),
    }


@lru_cache(maxsize=1)
def _stations_by_id() -> Dict[str, Dict[str, Any]]:
    return {b["id"].upper(): b for b in load_world_buoys()["buoys"]}


def _ndbc_station(station_id: str) -> Optional[Dict[str, Any]]:
    b = _stations_by_id().get(station_id.upper())
    return _station(b) if b else None


def ndbc_stations_near(
    lat: float,
    lng: float,
    radius_km: float = 500,
    limit: int = 20,
    dart_only: bool = False,
) -> List[Dict[str, Any]]:
    """Active NDBC stations (buoys, fixed platforms, DART tsunameters …) near a point."""
    lat_f, lng_f = _validate_lat_lng(lat, lng)
    radius_f = _validate_radius_km(radius_km)
    limit = _validate_limit(limit)
    hits = []
    for b in load_world_buoys()["buoys"]:
        if dart_only and not b["dart"]:
            continue
        dist = haversine_km(lat_f, lng_f, b["lat"], b["lon"])
        if dist <= radius_f:
            entry = _station(b)
            entry["distanceKm"] = round(dist, 1)
            hits.append(entry)
    hits.sort(key=lambda s: s["distanceKm"])
    return hits[:limit]
