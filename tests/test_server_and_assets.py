"""Integration tests for WebPulse Python server, APIs, gzip handling, idempotency, and media tiers."""

import gzip
import json
import os
import sys
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "server")))
import server as wp_server  # noqa: E402


class WebPulseServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        wp_server.STATE.reset()
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), wp_server.WebPulseHandler)
        cls.port = cls.httpd.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _get(self, path: str, headers: dict | None = None):
        req = urllib.request.Request(self.base + path, headers=headers or {})
        with self.opener.open(req, timeout=5) as resp:
            return resp.status, dict(resp.headers), resp.read()

    def _post(self, path: str, body_bytes: bytes, headers: dict | None = None):
        req = urllib.request.Request(
            self.base + path,
            data=body_bytes,
            method="POST",
            headers=headers or {"Content-Type": "application/json"},
        )
        with self.opener.open(req, timeout=5) as resp:
            return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))

    def test_static_and_sw_headers(self) -> None:
        status, _, html = self._get("/")
        self.assertEqual(status, 200)
        self.assertIn(b"PulseLearn", html)

        status, hdrs, sw = self._get("/sw.js")
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("Service-Worker-Allowed"), "/")
        self.assertIn(b"CACHE_VERSION", sw)

    def test_ping_and_lessons_endpoints(self) -> None:
        status, _, raw = self._get("/api/ping")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw)["ok"])

        status, _, raw = self._get("/api/lessons?fields=id,title")
        self.assertEqual(status, 200)
        lessons = json.loads(raw)["lessons"]
        self.assertEqual(len(lessons), 5)
        self.assertEqual(set(lessons[0].keys()), {"id", "title"})

        status, _, raw = self._get("/api/lessons?q=outbox")
        self.assertEqual(status, 200)
        hits = json.loads(raw)["lessons"]
        self.assertTrue(any(l["id"] == "lesson-3" for l in hits))

        status, _, raw = self._get("/api/lessons/lesson-1")
        self.assertEqual(status, 200)
        detail = json.loads(raw)["lesson"]
        self.assertEqual(len(detail["quiz"]), 3)

    def test_media_tiers_and_range(self) -> None:
        sizes = {}
        for q in ("high", "med", "low"):
            status, _, data = self._get(f"/api/media/img-lesson-1?q={q}")
            self.assertEqual(status, 200)
            self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
            sizes[q] = len(data)
        self.assertGreater(sizes["high"], sizes["med"])
        self.assertGreater(sizes["med"], sizes["low"])

        status, _, vid_high = self._get("/api/media/vid-lesson-1?q=high")
        status_l, _, vid_low = self._get("/api/media/vid-lesson-1?q=low")
        self.assertEqual(status, 200)
        self.assertEqual(status_l, 200)
        self.assertIn(b"ftyp", vid_high[:32])
        self.assertGreater(len(vid_high), len(vid_low))

        status_r, hdrs_r, part = self._get(
            "/api/media/vid-lesson-1?q=low", headers={"Range": "bytes=0-255"}
        )
        self.assertEqual(status_r, 206)
        self.assertEqual(len(part), 256)
        self.assertTrue(hdrs_r.get("Content-Range", "").startswith("bytes 0-255/"))

    def test_quiz_idempotency_and_gzip_notes(self) -> None:
        payload = json.dumps({"answers": {"q1-1": 0, "q1-2": 1, "q1-3": 1}}).encode("utf-8")
        hdrs = {"Content-Type": "application/json", "X-Idempotency-Key": "quiz-k1"}
        _, _, res1 = self._post("/api/quiz/lesson-1/submit", payload, hdrs)
        self.assertEqual(res1["score"], 3)
        self.assertFalse(res1["duplicate"])

        _, _, res2 = self._post("/api/quiz/lesson-1/submit", payload, hdrs)
        self.assertTrue(res2["duplicate"])

        note_batch = {
            "items": [
                {"lessonId": "lesson-1", "text": "Compressed note body " * 30, "idempotencyKey": "n1"},
                {"lessonId": "lesson-1", "text": "Duplicate note body", "idempotencyKey": "n1"},
            ]
        }
        compressed = gzip.compress(json.dumps(note_batch).encode("utf-8"))
        _, _, note_resp = self._post(
            "/api/notes",
            compressed,
            {"Content-Type": "application/json", "Content-Encoding": "gzip"},
        )
        self.assertTrue(note_resp["wasCompressed"])
        self.assertEqual(note_resp["accepted"], 1)
        self.assertEqual(note_resp["duplicates"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
