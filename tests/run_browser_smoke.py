"""Headless Chrome smoke test verifying:
1. Generated H.264 MP4 videos decode cleanly in Chromium <video> (videoWidth > 0, no error)
2. Prediction accuracy evaluator runs across all 5 simulator profiles
3. LocalCompute search + local quiz grading work offline
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "server")))
import server as wp_server  # noqa: E402

SMOKE_HTML = b"""<!DOCTYPE html>
<html>
<body>
<video id="vh" muted playsinline src="/api/media/vid-lesson-1?q=high"></video>
<video id="vl" muted playsinline src="/api/media/vid-lesson-1?q=low"></video>
<pre id="out">RUNNING</pre>
<script type="module">
import { evaluatePredictionAccuracyAllProfiles } from '/src/bench/benchmark.js';
import { LocalCompute } from '/src/core/executors/localCompute.js';
import { WebPulseStore } from '/src/core/store.js';

function checkVideo(el) {
  return new Promise((resolve) => {
    if (el.readyState >= 1 && el.videoWidth > 0) {
      return resolve({ ok: true, w: el.videoWidth, h: el.videoHeight, dur: el.duration });
    }
    const done = (ok, err) => resolve({ ok, w: el.videoWidth, h: el.videoHeight, err });
    el.addEventListener('loadedmetadata', () => done(true, null), { once: true });
    el.addEventListener('error', () => done(false, el.error?.code || 'err'), { once: true });
    setTimeout(() => done(el.videoWidth > 0, el.error?.code || 'timeout'), 2500);
  });
}

async function run() {
  const vh = await checkVideo(document.getElementById('vh'));
  const vl = await checkVideo(document.getElementById('vl'));
  const acc = evaluatePredictionAccuracyAllProfiles(42);

  const lessonsResp = await fetch('/api/lessons/lesson-1').then(r => r.json());
  const store = new WebPulseStore();
  const lc = new LocalCompute(store, { emit: () => {} });
  lc.indexLessons([lessonsResp.lesson]);
  const searchRes = lc.searchLocal('prefetch');
  const quizRes = await lc.gradeQuizLocal('lesson-1', { 'q1-1': 0, 'q1-2': 1, 'q1-3': 1 });

  document.getElementById('out').textContent = JSON.stringify({
    vh,
    vl,
    acc,
    localSearchHits: searchRes.lessons.length,
    localQuizScore: quizRes.score + '/' + quizRes.total,
  });
}
run().catch((e) => {
  document.getElementById('out').textContent = 'ERR:' + e.message;
});
</script>
</body>
</html>
"""


class SmokeHandler(wp_server.WebPulseHandler):
    def do_GET(self) -> None:
        if self.path == "/__smoke.html":
            self._send_bytes(200, SMOKE_HTML, "text/html; charset=utf-8", compress=False)
            return
        super().do_GET()


def main() -> int:
    chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
    if not os.path.isfile(chrome):
        print("Chrome not found, skipping browser smoke")
        return 0

    ThreadingHTTPServer.daemon_threads = True
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), SmokeHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()

    ud = os.path.join(os.path.dirname(__file__), ".chrome_smoke_tmp")
    os.makedirs(ud, exist_ok=True)
    try:
        res = subprocess.run(
            [
                chrome,
                "--headless=new",
                "--no-sandbox",
                "--disable-gpu",
                "--no-proxy-server",
                f"--user-data-dir={ud}",
                "--virtual-time-budget=3500",
                "--dump-dom",
                f"http://127.0.0.1:{port}/__smoke.html",
            ],
            capture_output=True,
            text=True,
            timeout=25,
        )
        m = re.search(r'<pre id="out">(.*?)</pre>', res.stdout, re.S)
        if not m:
            print("Failed to capture smoke output:", res.stdout[:600])
            return 1
        raw = m.group(1).strip()
        if raw.startswith("ERR:") or raw == "RUNNING":
            print("Smoke test incomplete/error:", raw)
            return 1
        data = json.loads(raw)
        print(json.dumps(data, indent=2))
        assert data["vh"]["ok"] and data["vh"]["w"] == 256, f"High video failed: {data['vh']}"
        assert data["vl"]["ok"] and data["vl"]["w"] == 128, f"Low video failed: {data['vl']}"
        assert data["localSearchHits"] >= 1
        assert data["localQuizScore"] == "3/3"
        return 0
    finally:
        httpd.shutdown()
        httpd.server_close()
        shutil.rmtree(ud, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
