"""WebPulse zero-dependency Python 3.13 HTTP & API server.

Mirrors the Express API in server/index.js with gzip response encoding,
gzip request-body decompression, field trimming, tiered media with Range
support, and idempotent quiz/note endpoints.
"""

from __future__ import annotations

import gzip
import json
import mimetypes
import os
import posixpath
import sys
import threading
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER_DIR = os.path.join(ROOT_DIR, "server")
CLIENT_DIR = os.path.join(ROOT_DIR, "client")
DATA_PATH = os.path.join(SERVER_DIR, "data", "lessons.json")
MEDIA_DIR = os.path.join(SERVER_DIR, "media")

with open(DATA_PATH, "r", encoding="utf-8") as f:
    LESSONS_DATA = json.load(f)["lessons"]

LESSONS_BY_ID = {lesson["id"]: lesson for lesson in LESSONS_DATA}


class ServerState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.processed_keys: dict[str, dict] = {}
            self.notes: dict[str, dict] = {}
            self.quiz_submissions: list[dict] = []
            self.analytics_events: list[dict] = []


STATE = ServerState()


def filter_fields(obj: dict, fields_param: str | None) -> dict:
    if not fields_param:
        return obj
    allowed = {f.strip() for f in fields_param.split(",") if f.strip()}
    if not allowed:
        return obj
    return {k: v for k, v in obj.items() if k in allowed}


class WebPulseHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle_one_request(self) -> None:
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            self.close_connection = True

    def log_message(self, format: str, *args) -> None:
        # Keep console clean unless WEBPULSE_VERBOSE=1 is set
        if os.environ.get("WEBPULSE_VERBOSE") == "1":
            super().log_message(format, *args)

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        cache_control: str = "no-cache",
        extra_headers: dict[str, str] | None = None,
        compress: bool = True,
    ) -> None:
        accept_enc = self.headers.get("Accept-Encoding", "")
        use_gzip = compress and ("gzip" in accept_enc.lower()) and len(data) >= 256
        body = gzip.compress(data, compresslevel=5) if use_gzip else data

        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("Access-Control-Allow-Origin", "*")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(
        self,
        status: int,
        payload: dict | list,
        cache_control: str = "no-cache",
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8", cache_control, extra_headers)

    def _read_json_body(self) -> tuple[dict | list, int, bool]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b""
        encoding = (self.headers.get("Content-Encoding") or "").lower()
        was_compressed = "gzip" in encoding
        if was_compressed and raw:
            raw = gzip.decompress(raw)
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
        return parsed, length, was_compressed

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Content-Encoding, X-Idempotency-Key")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/favicon.ico":
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if path == "/api/ping":
            self._send_json(200, {"ok": True, "ts": int(time.time() * 1000)}, cache_control="no-store")
            return

        if path == "/api/lessons":
            fields = qs.get("fields", [None])[0]
            q = (qs.get("q", [""])[0] or "").strip().lower()
            items = []
            for lesson in LESSONS_DATA:
                if q:
                    haystack = " ".join(
                        [
                            lesson["title"],
                            lesson["summary"],
                            lesson["category"],
                            " ".join(lesson.get("tags", [])),
                            " ".join(s["heading"] + " " + s["body"] for s in lesson.get("sections", [])),
                        ]
                    ).lower()
                    if q not in haystack:
                        continue
                # By default return feed-appropriate summary unless full fields requested
                item = {
                    "id": lesson["id"],
                    "title": lesson["title"],
                    "category": lesson["category"],
                    "durationMinutes": lesson["durationMinutes"],
                    "level": lesson["level"],
                    "summary": lesson["summary"],
                    "tags": lesson["tags"],
                    "heroImageId": lesson["heroImageId"],
                    "videoId": lesson["videoId"],
                }
                items.append(filter_fields(item, fields))
            self._send_json(
                200,
                {"lessons": items, "total": len(items), "source": "server"},
                cache_control="public, max-age=60",
            )
            return

        if path.startswith("/api/lessons/"):
            lesson_id = path[len("/api/lessons/"):].strip("/")
            lesson = LESSONS_BY_ID.get(lesson_id)
            if not lesson:
                self._send_json(404, {"error": "Lesson not found"})
                return
            fields = qs.get("fields", [None])[0]
            data = filter_fields(lesson, fields)
            self._send_json(200, {"lesson": data, "source": "server"}, cache_control="public, max-age=120")
            return

        if path.startswith("/api/media/"):
            media_id = path[len("/api/media/"):].strip("/")
            quality = (qs.get("q", ["high"])[0] or "high").lower()
            if quality not in {"high", "med", "low"}:
                quality = "high"

            if media_id.startswith("img-"):
                ext = "png"
                ctype = "image/png"
            elif media_id.startswith("vid-"):
                ext = "mp4"
                ctype = "video/mp4"
                if quality == "med":
                    quality = "low"
            else:
                self._send_json(404, {"error": "Unknown media id"})
                return

            file_path = os.path.join(MEDIA_DIR, f"{media_id}-{quality}.{ext}")
            if not os.path.isfile(file_path):
                self._send_json(404, {"error": "Media asset not found"})
                return

            with open(file_path, "rb") as f:
                raw = f.read()

            total_len = len(raw)
            range_header = self.headers.get("Range")
            if range_header and range_header.startswith("bytes="):
                spec = range_header[len("bytes="):].split(",")[0].strip()
                start_str, _, end_str = spec.partition("-")
                start = int(start_str) if start_str else 0
                end = int(end_str) if end_str else total_len - 1
                end = min(end, total_len - 1)
                if start > end or start >= total_len:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total_len}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                chunk = raw[start : end + 1]
                self.send_response(206)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(chunk)))
                self.send_header("Content-Range", f"bytes {start}-{end}/{total_len}")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Cache-Control", "public, max-age=3600")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(chunk)
                return

            self._send_bytes(
                200,
                raw,
                ctype,
                cache_control="public, max-age=3600",
                extra_headers={"Accept-Ranges": "bytes"},
                compress=False,
            )
            return

        if path == "/api/state":
            with STATE.lock:
                self._send_json(
                    200,
                    {
                        "notes": STATE.notes,
                        "quizSubmissions": STATE.quiz_submissions,
                        "analyticsCount": len(STATE.analytics_events),
                        "processedKeys": len(STATE.processed_keys),
                    },
                    cache_control="no-store",
                )
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body, bytes_received, was_compressed = self._read_json_body()
        except Exception as exc:
            self._send_json(400, {"error": f"Invalid body: {exc}"})
            return

        if path.startswith("/api/quiz/") and path.endswith("/submit"):
            parts = path.strip("/").split("/")
            if len(parts) != 4:
                self._send_json(404, {"error": "Invalid quiz endpoint"})
                return
            lesson_id = parts[2]
            lesson = LESSONS_BY_ID.get(lesson_id)
            if not lesson:
                self._send_json(404, {"error": "Lesson not found"})
                return

            idem_key = self.headers.get("X-Idempotency-Key") or (
                body.get("idempotencyKey") if isinstance(body, dict) else None
            )
            with STATE.lock:
                if idem_key and idem_key in STATE.processed_keys:
                    cached = dict(STATE.processed_keys[idem_key])
                    cached["duplicate"] = True
                    self._send_json(200, cached, cache_control="no-store")
                    return

                answers = body.get("answers", {}) if isinstance(body, dict) else {}
                results = []
                score = 0
                for q in lesson["quiz"]:
                    chosen = answers.get(q["id"])
                    correct = chosen == q["correctIndex"]
                    if correct:
                        score += 1
                    results.append(
                        {
                            "questionId": q["id"],
                            "chosen": chosen,
                            "correctIndex": q["correctIndex"],
                            "correct": correct,
                            "explanation": q["explanation"],
                        }
                    )

                resp = {
                    "lessonId": lesson_id,
                    "score": score,
                    "total": len(lesson["quiz"]),
                    "results": results,
                    "gradedBy": "server",
                    "reconciled": True,
                    "duplicate": False,
                    "bytesReceived": bytes_received,
                    "wasCompressed": was_compressed,
                    "ts": int(time.time() * 1000),
                }
                STATE.quiz_submissions.append(resp)
                if idem_key:
                    STATE.processed_keys[idem_key] = resp
            self._send_json(200, resp, cache_control="no-store")
            return

        if path == "/api/notes":
            items = body.get("items") if isinstance(body, dict) and isinstance(body.get("items"), list) else [body]
            header_key = self.headers.get("X-Idempotency-Key")
            accepted = 0
            duplicates = 0
            with STATE.lock:
                for idx, item in enumerate(items):
                    if not isinstance(item, dict):
                        continue
                    key = item.get("idempotencyKey") or item.get("id") or (f"{header_key}:{idx}" if header_key else None)
                    if key and key in STATE.processed_keys:
                        duplicates += 1
                        continue
                    lesson_id = item.get("lessonId", "general")
                    STATE.notes[lesson_id] = {
                        "lessonId": lesson_id,
                        "text": item.get("text", ""),
                        "updatedAt": item.get("updatedAt", int(time.time() * 1000)),
                        "savedAt": int(time.time() * 1000),
                    }
                    if key:
                        STATE.processed_keys[key] = {"ok": True}
                    accepted += 1
            self._send_json(
                200,
                {
                    "ok": True,
                    "accepted": accepted,
                    "duplicates": duplicates,
                    "bytesReceived": bytes_received,
                    "wasCompressed": was_compressed,
                },
                cache_control="no-store",
            )
            return

        if path == "/api/analytics":
            events = body.get("events") if isinstance(body, dict) and isinstance(body.get("events"), list) else [body]
            with STATE.lock:
                STATE.analytics_events.extend(events)
            self._send_json(
                200,
                {
                    "ok": True,
                    "recorded": len(events),
                    "bytesReceived": bytes_received,
                    "wasCompressed": was_compressed,
                },
                cache_control="no-store",
            )
            return

        if path == "/api/reset":
            STATE.reset()
            self._send_json(200, {"ok": True}, cache_control="no-store")
            return

        self._send_json(404, {"error": "Endpoint not found"})

    def _serve_static(self, req_path: str) -> None:
        clean = posixpath.normpath(req_path.split("?", 1)[0])
        if clean in ("/", ""):
            rel = "index.html"
        elif clean == "/sw.js":
            rel = os.path.join("public", "sw.js")
        else:
            rel = clean.lstrip("/")

        if rel.startswith(".."):
            self._send_json(403, {"error": "Forbidden"})
            return

        file_path = os.path.abspath(os.path.join(CLIENT_DIR, rel))
        if not file_path.startswith(os.path.abspath(CLIENT_DIR)) or not os.path.isfile(file_path):
            self._send_json(404, {"error": f"Not found: {req_path}"})
            return

        ctype, _ = mimetypes.guess_type(file_path)
        if file_path.endswith(".js") or file_path.endswith(".mjs"):
            ctype = "application/javascript; charset=utf-8"
        elif file_path.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        elif file_path.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        elif file_path.endswith(".json"):
            ctype = "application/json; charset=utf-8"
        elif not ctype:
            ctype = "application/octet-stream"

        with open(file_path, "rb") as f:
            raw = f.read()

        is_sw = clean == "/sw.js"
        cache_ctrl = "no-cache" if (is_sw or file_path.endswith(".html")) else "public, max-age=300"
        extra = {"Service-Worker-Allowed": "/"} if is_sw else None
        self._send_bytes(200, raw, ctype, cache_control=cache_ctrl, extra_headers=extra)


def run_server(port: int = 8787) -> None:
    ThreadingHTTPServer.daemon_threads = True
    server = ThreadingHTTPServer(("127.0.0.1", port), WebPulseHandler)
    print(f"WebPulse Python server listening on http://127.0.0.1:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    p = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", "8787"))
    run_server(p)
