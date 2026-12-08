# WebPulse — The app that sees the bad network coming

WebPulse is a predictive network-aware web runtime paired with **PulseLearn**, an adaptive lesson platform. Instead of reacting after timeouts and spinners frustrate the user, WebPulse monitors connection telemetry at 1 Hz, predicts short-term degradation 5–30 seconds ahead, and proactively restructures resource loading, media quality, payload compression, request scheduling, sync intervals, and computation location.

## Architecture

```mermaid
flowchart LR
    App["6. PulseLearn Host App"] --> Net["netClient.fetch()"]
    Net --> Sched["5. Priority Scheduler & Compressor"]
    Sched --> Sim["1. Seeded Network Simulator (Page + SW)"]
    Sim --> Tel["2. 1 Hz Telemetry Collector"]
    Tel --> Pred["3. Transparent Predictor (Risk + ETA + Hysteresis)"]
    Pred --> Pol["4. Policy Engine (Normal / Cautious / Defensive / Offline-first)"]
    Pol --> Exec["5. Executors: Prefetch, Media Tiers, Sync Outbox, Local Compute"]
    Exec --> Obs["7. Observatory Dashboard, Timeline & Benchmark Harness"]
```

## Quick Start

### Option A: Zero-dependency Python 3.13 server (runs immediately)

```bash
python webpulse/server/server.py 8787
```

Then open `http://127.0.0.1:8787` in Chrome/Edge (Service Workers work on `127.0.0.1` and `localhost` over HTTP, or any origin over HTTPS).

### Option B: Node + Express server

```bash
cd webpulse/server
npm install
npm start
```

## Feature Mapping (Spec Section 2)

| Brief Requirement | Implementation in WebPulse |
|---|---|
| Network monitoring | `client/src/core/telemetry.js` (RTT, jitter, fail rate, throughput, Network Information API) |
| Connectivity prediction | `client/src/core/predictor.js` (EWMA, 10-sample linear-regression slope, risk score, ETA, hysteresis) |
| Proactive resource management | `client/src/core/executors/prefetch.js` + `client/public/sw.js` (Cache API) |
| Adaptive synchronization | `client/src/core/executors/sync.js` (IndexedDB outbox, adaptive intervals 5s/10s/20s/paused, batching) |
| Offline capability | `client/src/core/store.js` + `client/public/sw.js` (Offline-first mode, cached app shell & lessons) |
| Measurable improvement | `client/src/bench/benchmark.js` (Seeded OFF vs ON comparison + 5-profile prediction accuracy) |
| Media quality, compression, computation location | `media.js` (3 image tiers, 2 video tiers + poster), `compress.js` (`CompressionStream('gzip')`), `localCompute.js` (local quiz grading & search) |
