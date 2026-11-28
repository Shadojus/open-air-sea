"""Offline unit tests for shadojus_air_sea (stdlib unittest, no live network)."""

from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

_PY_ROOT = str(Path(__file__).resolve().parents[1])
if _PY_ROOT not in sys.path:
    sys.path.insert(0, _PY_ROOT)

from shadojus_air_sea import (
    M2_PERIOD_HOURS,
    aircraft_near,
    buoys_near,
    haversine_km,
    load_seed,
    parse_ndbc,
    tide_extremes,
    tide_height,
    tide_stations_near,
)


SAMPLE_NDBC = """#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft
2026 11 28 11 00 240  7.5  9.2   1.8   9.1   6.4 250 1015.4  16.2  14.8  12.0   MM -0.3    MM
2026 11 28 10 00 235  6.0  8.0   1.5   8.5   6.0 245 1015.7  16.0  14.7  11.8   MM -0.1    MM
"""

SAMPLE_NDBC_MISSING = """#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP
#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC
26 11 28 12 30  MM   MM   MM    MM   8.0   MM   MM  1012.0  MM    MM
"""


class TestHaversine(unittest.TestCase):
    def test_zero_distance(self):
        self.assertAlmostEqual(haversine_km(37.7749, -122.4194, 37.7749, -122.4194), 0.0, places=6)

    def test_known_distance_sfo_to_lax(self):
        dist = haversine_km(37.6213, -122.3790, 33.9416, -118.4085)
        self.assertAlmostEqual(dist, 543.5, delta=3.0)

    def test_antipodal_equator(self):
        dist = haversine_km(0.0, 0.0, 0.0, 180.0)
        self.assertAlmostEqual(dist, math.pi * 6371.0088, delta=0.1)


class TestSeedQueries(unittest.TestCase):
    def test_load_repo_seed(self):
        seed = load_seed()
        self.assertIn("buoys", seed)
        self.assertIn("tideStations", seed)
        self.assertIn("aircraft", seed)
        self.assertGreater(len(seed["buoys"]), 0)
        self.assertGreater(len(seed["tideStations"]), 0)
        self.assertGreater(len(seed["aircraft"]), 0)

    def test_buoys_near_sorted_and_limited(self):
        seed = load_seed()
        first = seed["buoys"][0]
        results = buoys_near(first["lat"], first["lng"], radius_km=1500, limit=5)
        self.assertGreaterEqual(len(results), 1)
        self.assertLessEqual(len(results), 5)
        self.assertEqual(results[0]["id"], first["id"])
        self.assertEqual(results[0]["distanceKm"], 0.0)
        distances = [r["distanceKm"] for r in results]
        self.assertEqual(distances, sorted(distances))
        for r in results:
            self.assertLessEqual(r["distanceKm"], 1500)

    def test_tide_stations_near_sorted_and_limited(self):
        seed = load_seed()
        first = seed["tideStations"][0]
        results = tide_stations_near(first["lat"], first["lng"], radius_km=1500, limit=5)
        self.assertGreaterEqual(len(results), 1)
        self.assertLessEqual(len(results), 5)
        self.assertEqual(results[0]["id"], first["id"])
        self.assertEqual(results[0]["distanceKm"], 0.0)
        distances = [r["distanceKm"] for r in results]
        self.assertEqual(distances, sorted(distances))

    def test_data_path_override(self):
        fixture = {
            "buoys": [
                {
                    "id": "99001",
                    "name": "Test Buoy A",
                    "lat": 10.0,
                    "lng": 20.0,
                    "region": "Test",
                    "observation": {
                        "waveHeightM": 1.0,
                        "dominantPeriodSec": 7.0,
                        "waterTempC": 20.0,
                        "windSpeedKts": 10.0,
                        "pressureHpa": 1013.0,
                    },
                }
            ],
            "tideStations": [
                {
                    "id": "T001",
                    "name": "Test Tide",
                    "lat": 10.0,
                    "lng": 20.0,
                    "state": "TS",
                    "mslM": 0.5,
                    "rangeM": 2.0,
                    "m2PhaseDeg": 30.0,
                }
            ],
            "aircraft": [
                {
                    "hex": "abc123",
                    "flight": "TST100",
                    "lat": 10.0,
                    "lng": 20.0,
                    "altBaroFt": 12000,
                    "groundSpeedKt": 250,
                    "trackDeg": 180,
                    "verticalRateFpm": 0,
                    "squawk": "1200",
                    "category": "A3",
                }
            ],
        }
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "custom_seed.json"
            path.write_text(json.dumps(fixture), encoding="utf-8")

            buoys = buoys_near(10.0, 20.0, radius_km=50, data_path=path)
            self.assertEqual(len(buoys), 1)
            self.assertEqual(buoys[0]["id"], "99001")

            tides = tide_stations_near(10.0, 20.0, radius_km=50, data_path=path)
            self.assertEqual(len(tides), 1)
            self.assertEqual(tides[0]["id"], "T001")

            planes = aircraft_near(10.0, 20.0, radius_nm=50, data_path=path)
            self.assertEqual(len(planes), 1)
            self.assertEqual(planes[0]["hex"], "abc123")
            self.assertEqual(planes[0]["distanceNm"], 0.0)


class TestAircraftNear(unittest.TestCase):
    def test_live_mode_with_injected_fetch(self):
        seen_urls = []

        def fake_fetch(url: str):
            seen_urls.append(url)
            return {
                "ac": [
                    {
                        "hex": "A1B2C3",
                        "flight": "UAL123  ",
                        "lat": 37.80,
                        "lon": -122.40,
                        "alt_baro": 15000,
                        "gs": 320.5,
                        "track": 92.0,
                        "baro_rate": -500,
                        "squawk": "4210",
                        "category": "A3",
                    },
                    {
                        "hex": "D4E5F6",
                        "flight": "SWA456",
                        "lat": 37.62,
                        "lon": -122.38,
                        "alt_baro": "ground",
                        "gs": 12.0,
                        "track": 280.0,
                        "baro_rate": 0,
                        "squawk": "1200",
                        "category": "A3",
                    },
                    {
                        "hex": "000000",
                        "flight": "NOLOC",
                    },
                ]
            }

        res = aircraft_near(37.7749, -122.4194, radius_nm=50, live=True, fetch=fake_fetch)
        self.assertEqual(len(seen_urls), 1)
        self.assertEqual(seen_urls[0], "https://api.adsb.lol/v2/point/37.7749/-122.4194/50")
        self.assertEqual(len(res), 2)
        self.assertEqual(res[0]["hex"], "a1b2c3")
        self.assertEqual(res[0]["flight"], "UAL123")
        self.assertEqual(res[0]["altBaroFt"], 15000)
        self.assertEqual(res[0]["groundSpeedKt"], 320.5)
        self.assertEqual(res[0]["trackDeg"], 92.0)
        self.assertEqual(res[0]["verticalRateFpm"], -500)
        self.assertEqual(res[0]["squawk"], "4210")
        self.assertEqual(res[0]["category"], "A3")
        self.assertFalse(res[0]["onGround"])
        self.assertEqual(res[0]["source"], "adsb-lol")
        self.assertIn("distanceNm", res[0])

        self.assertEqual(res[1]["hex"], "d4e5f6")
        self.assertEqual(res[1]["altBaroFt"], 0)
        self.assertTrue(res[1]["onGround"])
        self.assertLessEqual(res[0]["distanceNm"], res[1]["distanceNm"])

    def test_live_failure_falls_back_to_seed(self):
        seed = load_seed()
        sample = seed["aircraft"][0]

        def failing_fetch(url: str):
            raise RuntimeError("network offline")

        res = aircraft_near(
            sample["lat"],
            sample["lng"],
            radius_nm=50,
            live=True,
            fetch=failing_fetch,
        )
        self.assertGreaterEqual(len(res), 1)
        self.assertEqual(res[0]["hex"], sample["hex"])
        self.assertEqual(res[0]["source"], "seed")
        self.assertEqual(res[0]["distanceNm"], 0.0)


class TestParseNdbc(unittest.TestCase):
    def test_parse_valid_table(self):
        obs = parse_ndbc(SAMPLE_NDBC)
        self.assertEqual(obs["observedAt"], "2026-11-28T11:00:00Z")
        self.assertAlmostEqual(obs["waveHeightM"], 1.8)
        self.assertAlmostEqual(obs["dominantPeriodSec"], 9.1)
        self.assertAlmostEqual(obs["waterTempC"], 14.8)
        self.assertAlmostEqual(obs["windSpeedKts"], round(7.5 * 1.943844, 1))
        self.assertAlmostEqual(obs["pressureHpa"], 1015.4)

    def test_parse_missing_values_and_two_digit_year(self):
        obs = parse_ndbc(SAMPLE_NDBC_MISSING)
        self.assertEqual(obs["observedAt"], "2026-11-28T12:30:00Z")
        self.assertIsNone(obs["waveHeightM"])
        self.assertAlmostEqual(obs["dominantPeriodSec"], 8.0)
        self.assertIsNone(obs["waterTempC"])
        self.assertIsNone(obs["windSpeedKts"])
        self.assertAlmostEqual(obs["pressureHpa"], 1012.0)

    def test_missing_header_raises(self):
        with self.assertRaises(ValueError):
            parse_ndbc("not an ndbc table\n1 2 3\n")


class TestHarmonicTides(unittest.TestCase):
    def setUp(self):
        self.station = {
            "id": "9414290",
            "name": "San Francisco",
            "lat": 37.806,
            "lng": -122.465,
            "state": "CA",
            "mslM": 0.95,
            "rangeM": 1.80,
            "m2PhaseDeg": 90.0,
        }

    def test_tide_height_formula(self):
        # At epoch = 0, cos(0 - 90 deg) = 0 -> height == mslM
        self.assertAlmostEqual(tide_height(self.station, 0), 0.95, places=6)
        # Quarter period later (phase = 0), cos(0) = 1 -> mslM + rangeM/2
        quarter_period_sec = (M2_PERIOD_HOURS / 4.0) * 3600.0
        self.assertAlmostEqual(tide_height(self.station, quarter_period_sec), 1.85, places=6)
        # Three quarters period later (phase = pi), cos(pi) = -1 -> mslM - rangeM/2
        three_quarter_sec = (3.0 * M2_PERIOD_HOURS / 4.0) * 3600.0
        self.assertAlmostEqual(tide_height(self.station, three_quarter_sec), 0.05, places=6)

    def test_tide_extremes_48h(self):
        start_epoch = 1700000000
        extremes = tide_extremes(self.station, start_epoch, hours=48)
        # 48 / (12.4206 / 2) ~= 7.73 -> 7 or 8 extremes
        self.assertIn(len(extremes), (7, 8))

        prev_ts = start_epoch - 1
        for i, ex in enumerate(extremes):
            self.assertIn(ex["type"], ("H", "L"))
            self.assertTrue(ex["time"].endswith("Z"))
            dt = datetime.strptime(ex["time"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            ts = dt.timestamp()
            self.assertGreaterEqual(ts, start_epoch - 1)
            self.assertLessEqual(ts, start_epoch + 48 * 3600 + 1)
            self.assertGreater(ts, prev_ts)
            prev_ts = ts

            expected_h = 1.85 if ex["type"] == "H" else 0.05
            self.assertAlmostEqual(ex["heightM"], expected_h, places=3)
            if i > 0:
                self.assertNotEqual(ex["type"], extremes[i - 1]["type"])


if __name__ == "__main__":
    unittest.main()
