import io
import json
import re
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import shadojus_air_sea as oas
from shadojus_air_sea import core
from shadojus_air_sea.cli import main as cli_main

ROOT = Path(__file__).resolve().parents[2]


def run_cli(*args):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        rc = cli_main(list(args))
    return rc, out.getvalue(), err.getvalue()


class CatalogTests(unittest.TestCase):
    def test_airports(self):
        self.assertEqual(oas.airports_near(48.35, 11.78, limit=1)[0]["iata"], "MUC")
        self.assertEqual(oas.search_airports("lhr", limit=1)[0]["icao"], "EGLL")
        self.assertEqual(oas.search_airports("munich")[0]["iata"], "MUC")
        self.assertTrue(all(a["country"] == "DE" for a in oas.search_airports(country="de", limit=500)))

    def test_ndbc_stations(self):
        dart = oas.ndbc_stations_near(20, -157, radius_km=2000, dart_only=True)
        self.assertTrue(dart and all(s["dart"] for s in dart))
        self.assertEqual(dart, sorted(dart, key=lambda s: s["distanceKm"]))

    def test_validation(self):
        for call in (
            lambda: oas.airports_near(None, 0),
            lambda: oas.airports_near(0, 0, radius_km=float("nan")),
            lambda: oas.airports_near(0, 0, limit=0),
            lambda: oas.ndbc_stations_near(91, 0),
            lambda: oas.ndbc_stations_near(0, 0, limit=501),
            lambda: oas.search_airports("x", limit="many"),
            lambda: oas.aircraft_near(0, 0, radius_nm=0.5),
        ):
            with self.assertRaises(ValueError):
                call()

    def test_station_outside_the_seed_uses_the_catalog(self):
        seed_ids = {b["id"] for b in oas.load_seed()["buoys"]}
        sid = next(b["id"] for b in oas.load_world_buoys()["buoys"] if b["id"] not in seed_ids)
        offline = oas.get_buoy_observation(sid)
        self.assertEqual((offline["source"], offline["waveHeightM"]), ("ndbc-catalog", None))
        live = oas.get_buoy_observation(sid, live=True, fetch=lambda _u: "#YY  MM DD hh mm WVHT\n2026 11 28 11 50 2.1\n")
        self.assertEqual((live["source"], live["name"], live["waveHeightM"]), ("noaa-ndbc", offline["name"], 2.1))
        self.assertIsNone(oas.get_buoy_observation("ZZZZZ"))


class LiveTests(unittest.TestCase):
    def test_aircraft_url_radius_and_flags(self):
        seen = []

        def fetch(url):
            seen.append(url)
            return {"ac": [{"hex": "aaaaaa", "lat": 0.1, "lon": 0}, {"hex": "bbbbbb", "lat": 3, "lon": 0}]}

        planes = oas.aircraft_near(1e-7, -1e-7, radius_nm=20.4, live=True, fetch=fetch)
        self.assertEqual(seen, ["https://api.adsb.lol/v2/point/0/0/21"])
        self.assertEqual([p["hex"] for p in planes], ["aaaaaa"])
        self.assertEqual((planes.is_live, planes.fallback, planes.live_error), (True, False, None))
        self.assertEqual(planes.report()["count"], 1)

        def boom(_url):
            raise RuntimeError("offline")

        failed = oas.aircraft_near(40.9, -73.2, live=True, fetch=boom)
        self.assertEqual((failed.is_live, failed.fallback, failed.live_error), (False, True, "offline"))
        self.assertTrue(failed and all(p["source"] == "seed" for p in failed))

    def test_live_tides_cover_now_to_now_plus_48h(self):
        seen = []

        def fetch(url):
            seen.append(url)
            times = ["2026-11-28 03:12", "2026-11-28 21:00", "2026-11-30 19:59", "2026-11-30 20:01"]
            return {"predictions": [{"t": t, "v": "1.0", "type": "H"} for t in times]}

        now = 1795896000  # 2026-11-28T20:00:00Z
        live = oas.get_tide_predictions("8518750", live=True, fetch=fetch, now=now)
        self.assertTrue(seen[0].endswith("begin_date=20261128&range=72"))
        self.assertEqual([p["time"] for p in live["predictions"]], ["2026-11-28T21:00:00Z", "2026-11-30T19:59:00Z"])


class ConsistencyTests(unittest.TestCase):
    def test_version_matches_the_node_package(self):
        pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        self.assertEqual(oas.__version__, pkg["version"])
        self.assertIn(f'version = "{pkg["version"]}"', (ROOT / "python" / "pyproject.toml").read_text(encoding="utf-8"))

    def test_allowed_hosts_match_sources_json(self):
        sources = json.loads((ROOT / "data" / "SOURCES.json").read_text(encoding="utf-8"))["sources"]
        self.assertEqual(set(core.ALLOWED_HOSTS), {s["host"] for s in sources if "host" in s})

    def test_bundled_files_are_listed_as_package_data(self):
        pyproject = (ROOT / "python" / "pyproject.toml").read_text(encoding="utf-8")
        listed = set(re.findall(r'"([\w.-]+\.(?:json|gz))"', pyproject))
        shipped = {p.name for p in (ROOT / "python" / "shadojus_air_sea").iterdir() if p.suffix in (".json", ".gz")}
        self.assertEqual(listed, shipped)


class CliTests(unittest.TestCase):
    def test_new_commands_and_exit_codes(self):
        rc, out, _ = run_cli("aircraft", "40.9,-73.2", "--radius-nm", "100")
        self.assertEqual(rc, 0)
        report = json.loads(out)
        self.assertEqual((report["isLive"], report["fallback"], report["count"]), (False, False, len(report["aircraft"])))
        self.assertEqual(json.loads(run_cli("airport", "lhr", "--limit", "1")[1])[0]["icao"], "EGLL")
        self.assertEqual(json.loads(run_cli("airports", "48.35", "11.78", "--limit", "1", "--json")[1])[0]["iata"], "MUC")
        self.assertTrue(all(s["dart"] for s in json.loads(run_cli("stations", "20", "-157", "--dart")[1])))
        rc, out, err = run_cli("buoy", "ZZZZZ")
        self.assertEqual((rc, out), (1, ""))
        self.assertIn("unknown station", err)
        self.assertEqual(run_cli("buoys", "95", "0")[0], 1)
        self.assertEqual(run_cli("airport")[0], 1)

    def test_southern_hemisphere_comma_coords_and_coops_booleans(self):
        rc, out, err = run_cli("airports", "-33.86,151.21", "--limit", "1")
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)[0]["iata"], "SYD")
        preds = core.parse_coops({
            "predictions": [
                {"t": "2026-11-28 06:00", "v": "", "type": "H"},
                {"t": "2026-11-28 12:00", "v": True, "type": "H"},
                {"t": "2026-11-28 18:00", "v": "1.25", "type": "H"},
            ]
        })
        self.assertEqual(preds, [{"time": "2026-11-28T18:00:00Z", "type": "H", "heightM": 1.25}])


if __name__ == "__main__":
    unittest.main()
