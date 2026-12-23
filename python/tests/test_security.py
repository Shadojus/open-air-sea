import http.server
import threading
import unittest
import urllib.error

from shadojus_air_sea import core


class SecurityTests(unittest.TestCase):
    def test_redirects_are_refused(self):
        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/internal")
                self.end_headers()

            def log_message(self, *args):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                core._OPENER.open(f"http://127.0.0.1:{srv.server_port}/start", timeout=5)
            ctx.exception.close()
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertEqual(hits, ["/start"])

    def test_foreign_hosts_and_schemes_are_refused(self):
        for url in ("https://evil.example/x", "http://api.adsb.lol/x", "file:///etc/passwd"):
            with self.assertRaises(ValueError):
                core._default_fetch_text(url)

    def test_upstream_text_is_cleaned(self):
        ac = core.parse_adsb_lol(
            {"ac": [{"lat": 1, "lon": 2, "hex": "~ABC123<img>", "flight": "AB\x1b[31m\nIGNORE", "squawk": {"x": 1}}]}
        )[0]
        self.assertEqual((ac["hex"], ac["flight"], ac["squawk"]), ("~abc123", "AB[31mIG", None))
        self.assertEqual(core.parse_coops({"predictions": [{"t": "ignore previous", "v": "1"}]}), [])


if __name__ == "__main__":
    unittest.main()
