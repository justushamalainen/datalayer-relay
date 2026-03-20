const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const fs = require('fs');
const path = require('path');

const PROXY_PORT = parseInt(process.env.PROXY_PORT || '8080', 10);
const DASHBOARD_PORT = parseInt(process.env.DASHBOARD_PORT || '9090', 10);
const UPSTREAM_HOST = process.env.UPSTREAM_HOST || 'gtm-live';
const UPSTREAM_PORT = process.env.UPSTREAM_PORT || '8080';
const MAX_ENTRIES = 1000;

// --- Metrics storage (ring buffer) ---
const metrics = [];
let requestCounter = 0;

function addMetric(entry) {
  metrics.push(entry);
  if (metrics.length > MAX_ENTRIES) metrics.shift();
}

function computeStats(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const p95Idx = Math.floor(sorted.length * 0.95);
  return {
    count: sorted.length,
    min: Math.round(sorted[0] * 100) / 100,
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
    avg: Math.round((sum / sorted.length) * 100) / 100,
    median: Math.round(sorted[Math.floor(sorted.length / 2)] * 100) / 100,
    p95: Math.round(sorted[Math.min(p95Idx, sorted.length - 1)] * 100) / 100
  };
}

// --- Proxy app (port 8080) ---
const proxyApp = express();

proxyApp.use((req, res, next) => {
  const startTime = Date.now();
  const id = ++requestCounter;

  // Try to extract client timestamp from query params
  const clientTs = req.query._relay_ts ? parseInt(req.query._relay_ts, 10) : null;

  // Capture response finish
  const originalEnd = res.end;
  res.end = function (...args) {
    const durationMs = Date.now() - startTime;
    const endToEndMs = clientTs ? (Date.now() - clientTs) : null;

    addMetric({
      id,
      timestamp: new Date(startTime).toISOString(),
      method: req.method,
      path: req.path,
      query: req.query,
      statusCode: res.statusCode,
      durationMs,
      clientTimestamp: clientTs,
      endToEndMs
    });

    console.log(
      `[metrics] #${id} ${req.method} ${req.path} → ${res.statusCode} | duration=${durationMs}ms` +
      (endToEndMs !== null ? ` | e2e=${endToEndMs}ms` : '')
    );

    originalEnd.apply(res, args);
  };

  next();
});

// Forward everything to upstream GTM
proxyApp.use(
  createProxyMiddleware({
    target: `http://${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
    changeOrigin: true,
    onError: (err, req, res) => {
      console.error(`[proxy] Error forwarding to upstream: ${err.message}`);
      if (!res.headersSent) {
        res.status(502).send('Proxy error');
      }
    }
  })
);

// --- Dashboard app (port 9090) ---
const dashboardApp = express();

dashboardApp.get('/', (req, res) => {
  const html = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');
  res.setHeader('Content-Type', 'text/html');
  res.send(html);
});

dashboardApp.get('/api/metrics', (req, res) => {
  const durations = metrics.map(m => m.durationMs);
  const e2eDurations = metrics.filter(m => m.endToEndMs !== null).map(m => m.endToEndMs);

  res.json({
    entries: metrics.slice().reverse(),
    stats: {
      duration: computeStats(durations),
      endToEnd: computeStats(e2eDurations)
    }
  });
});

dashboardApp.post('/api/metrics/clear', (req, res) => {
  metrics.length = 0;
  requestCounter = 0;
  res.json({ ok: true });
});

function resetMetrics() {
  metrics.length = 0;
  requestCounter = 0;
}

// --- Start both servers (only when run directly) ---
if (require.main === module) {
  proxyApp.listen(PROXY_PORT, () => {
    console.log(`[metrics-proxy] Proxy listening on :${PROXY_PORT} → ${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
  });

  dashboardApp.listen(DASHBOARD_PORT, () => {
    console.log(`[metrics-proxy] Dashboard listening on :${DASHBOARD_PORT}`);
  });
}

module.exports = {
  proxyApp,
  dashboardApp,
  addMetric,
  computeStats,
  metrics,
  resetMetrics
};
