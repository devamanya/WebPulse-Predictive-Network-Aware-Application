/**
 * Lightweight zero-dependency Canvas charts for WebPulse Dashboard:
 * - Risk gauge (0..1 with colored mode bands + ETA)
 * - Live 60s multi-metric line charts (RTT, failure rate, throughput)
 * - Grouped bar chart (Adaptation OFF vs ON benchmark comparison)
 */

function prepCanvas(canvas) {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(240, rect.width || canvas.width || 320);
  const height = Math.max(120, rect.height || canvas.height || 160);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}

export function drawRiskGauge(canvas, { risk = 0, mode = 'Normal', etaSeconds = null } = {}) {
  const { ctx, width, height } = prepCanvas(canvas);
  ctx.clearRect(0, 0, width, height);

  const cx = width / 2;
  const cy = height * 0.74;
  const radius = Math.min(width * 0.38, height * 0.58);
  const lineWidth = Math.max(12, radius * 0.18);

  const startAngle = Math.PI;
  const totalAngle = Math.PI;

  // Colored risk bands: Normal (0-0.35), Cautious (0.35-0.60), Defensive (0.60-0.80), Offline (0.80-1.0)
  const bands = [
    { from: 0.0, to: 0.35, color: '#10b981' },
    { from: 0.35, to: 0.60, color: '#f59e0b' },
    { from: 0.60, to: 0.80, color: '#f97316' },
    { from: 0.80, to: 1.0, color: '#ef4444' },
  ];

  for (const band of bands) {
    ctx.beginPath();
    ctx.arc(
      cx,
      cy,
      radius,
      startAngle + band.from * totalAngle,
      startAngle + band.to * totalAngle
    );
    ctx.strokeStyle = band.color;
    ctx.globalAlpha = 0.25;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'butt';
    ctx.stroke();
  }

  // Active arc up to current risk
  const clamped = Math.max(0, Math.min(1, risk));
  const activeColor =
    clamped >= 0.80
      ? '#ef4444'
      : clamped >= 0.60
        ? '#f97316'
        : clamped >= 0.35
          ? '#f59e0b'
          : '#10b981';

  ctx.globalAlpha = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, startAngle, startAngle + clamped * totalAngle);
  ctx.strokeStyle = activeColor;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Needle
  const angle = startAngle + clamped * totalAngle;
  const nx = cx + Math.cos(angle) * (radius - lineWidth * 0.65);
  const ny = cy + Math.sin(angle) * (radius - lineWidth * 0.65);
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(nx, ny);
  ctx.strokeStyle = '#f8fafc';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy, 5, 0, Math.PI * 2);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();

  // Text
  ctx.textAlign = 'center';
  ctx.fillStyle = '#f8fafc';
  ctx.font = '700 24px system-ui, -apple-system, sans-serif';
  ctx.fillText(clamped.toFixed(2), cx, cy - radius * 0.26);

  ctx.fillStyle = activeColor;
  ctx.font = '600 12px system-ui, -apple-system, sans-serif';
  const etaLabel =
    etaSeconds !== null && etaSeconds > 0
      ? `Degradation likely in ~${etaSeconds}s`
      : mode === 'Offline-first'
        ? 'Offline-first protection active'
        : clamped >= 0.35
          ? `${mode} mode active`
          : 'Connection healthy';
  ctx.fillText(etaLabel, cx, cy + 22);
}

export function drawTelemetryCharts(canvas, samples = []) {
  const { ctx, width, height } = prepCanvas(canvas);
  ctx.clearRect(0, 0, width, height);

  const padL = 42;
  const padR = 14;
  const padT = 22;
  const padB = 20;
  const plotW = Math.max(40, width - padL - padR);
  const plotH = Math.max(40, height - padT - padB);

  // Grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  }

  if (samples.length < 2) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText('Collecting 1 Hz telemetry samples...', padL + 10, padT + plotH / 2);
    return;
  }

  const maxRtt = Math.max(300, ...samples.map((s) => s.rtt || 0));
  const maxTput = Math.max(100, ...samples.map((s) => (s.throughput || 0) / 1024));

  const drawLine = (values, maxVal, color, lineWidth = 2) => {
    ctx.beginPath();
    values.forEach((val, idx) => {
      const x = padL + (idx / Math.max(1, values.length - 1)) * plotW;
      const y = padT + plotH - Math.min(1, Math.max(0, val / maxVal)) * plotH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  };

  drawLine(
    samples.map((s) => (s.throughput || 0) / 1024),
    maxTput,
    '#10b981',
    1.5
  );
  drawLine(
    samples.map((s) => (s.failRate || 0) * 100),
    100,
    '#ef4444',
    1.8
  );
  drawLine(
    samples.map((s) => s.rtt || 0),
    maxRtt,
    '#38bdf8',
    2.2
  );

  // Y-axis labels (RTT)
  ctx.fillStyle = '#94a3b8';
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(`${Math.round(maxRtt)}ms`, padL - 5, padT + 6);
  ctx.fillText(`${Math.round(maxRtt / 2)}ms`, padL - 5, padT + plotH / 2 + 3);
  ctx.fillText('0', padL - 5, padT + plotH + 3);

  // Legend
  ctx.textAlign = 'left';
  const legends = [
    { label: 'RTT (ms)', color: '#38bdf8' },
    { label: 'Loss/Fail (%)', color: '#ef4444' },
    { label: 'Throughput (KB/s)', color: '#10b981' },
  ];
  let lx = padL;
  for (const item of legends) {
    ctx.fillStyle = item.color;
    ctx.fillRect(lx, 7, 10, 4);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(item.label, lx + 14, 12);
    lx += ctx.measureText(item.label).width + 26;
  }
}

export function drawBenchmarkBarChart(canvas, avgOff, avgOn) {
  const { ctx, width, height } = prepCanvas(canvas);
  ctx.clearRect(0, 0, width, height);

  if (!avgOff || !avgOn) return;

  const groups = [
    { label: 'Failed Reqs', off: avgOff.failedUserRequests, on: avgOn.failedUserRequests },
    { label: 'TTI (s)', off: avgOff.ttiMs / 1000, on: avgOn.ttiMs / 1000 },
    { label: 'p95 Lat (s)', off: avgOff.p95LatencyMs / 1000, on: avgOn.p95LatencyMs / 1000 },
    { label: 'Blocked (s)', off: avgOff.blockedUiSec, on: avgOn.blockedUiSec },
    { label: 'MB Sent', off: avgOff.bytesTransferred / (1024 * 1024), on: avgOn.bytesTransferred / (1024 * 1024) },
  ];

  const padL = 24;
  const padR = 16;
  const padT = 28;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const groupW = plotW / groups.length;
  const barW = Math.min(26, groupW * 0.28);

  // Legend
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = '#f87171';
  ctx.fillRect(padL, 8, 10, 10);
  ctx.fillStyle = '#e2e8f0';
  ctx.fillText('Adaptation OFF', padL + 15, 17);

  ctx.fillStyle = '#34d399';
  ctx.fillRect(padL + 125, 8, 10, 10);
  ctx.fillStyle = '#e2e8f0';
  ctx.fillText('Adaptation ON', padL + 140, 17);

  groups.forEach((g, idx) => {
    const localMax = Math.max(0.01, g.off, g.on) * 1.15;
    const gx = padL + idx * groupW + groupW / 2;

    const hOff = (g.off / localMax) * plotH;
    const hOn = (g.on / localMax) * plotH;

    // OFF bar
    ctx.fillStyle = '#f87171';
    ctx.fillRect(gx - barW - 3, padT + plotH - hOff, barW, hOff);

    // ON bar
    ctx.fillStyle = '#34d399';
    ctx.fillRect(gx + 3, padT + plotH - hOn, barW, hOn);

    // Value labels
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(g.off.toFixed(g.off >= 10 ? 0 : 1), gx - barW / 2 - 3, padT + plotH - hOff - 4);
    ctx.fillText(g.on.toFixed(g.on >= 10 ? 0 : 1), gx + barW / 2 + 3, padT + plotH - hOn - 4);

    // Group label
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(g.label, gx, height - 10);
  });
}
