const request = require('supertest');
const express = require('express');
const http = require('http');

// --- Mock upstream server (must start before proxy.js is required) ---
const MOCK_PORT = 19876;
let mockUpstreamServer;

// Start mock upstream, set env vars, then require proxy.js
beforeAll((done) => {
  const app = express();
  app.use((req, res) => {
    res.status(200).json({ ok: true });
  });

  mockUpstreamServer = http.createServer(app);
  mockUpstreamServer.listen(MOCK_PORT, () => {
    // Set env vars BEFORE requiring proxy.js
    process.env.UPSTREAM_HOST = '127.0.0.1';
    process.env.UPSTREAM_PORT = String(MOCK_PORT);
    done();
  });
});

afterAll((done) => {
  mockUpstreamServer.close(done);
});

// Lazy-load proxy module after env vars are set
function getProxy() {
  return require('./proxy');
}

// ============================================================
// Unit tests: computeStats()
// ============================================================
describe('computeStats', () => {
  test('returns null for empty array', () => {
    const { computeStats } = getProxy();
    expect(computeStats([])).toBeNull();
  });

  test('handles single value', () => {
    const { computeStats } = getProxy();
    const stats = computeStats([42]);
    expect(stats.count).toBe(1);
    expect(stats.min).toBe(42);
    expect(stats.max).toBe(42);
    expect(stats.avg).toBe(42);
    expect(stats.median).toBe(42);
    expect(stats.p95).toBe(42);
  });

  test('computes correct stats for known dataset', () => {
    const { computeStats } = getProxy();
    const stats = computeStats([10, 20, 30, 40, 50]);
    expect(stats.count).toBe(5);
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(50);
    expect(stats.avg).toBe(30);
    expect(stats.median).toBe(30);
    expect(stats.p95).toBe(50);
  });

  test('computes correct p95 for larger dataset', () => {
    const { computeStats } = getProxy();
    // 20 values: 1..20
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    const stats = computeStats(values);
    expect(stats.count).toBe(20);
    expect(stats.min).toBe(1);
    expect(stats.max).toBe(20);
    expect(stats.avg).toBe(10.5);
    // p95 index = floor(20 * 0.95) = 19, value at index 19 = 20
    expect(stats.p95).toBe(20);
  });

  test('rounds to 2 decimal places', () => {
    const { computeStats } = getProxy();
    const stats = computeStats([1.555, 2.444]);
    expect(stats.avg).toBe(2); // (1.555 + 2.444) / 2 = 2.0 rounded
    expect(stats.min).toBe(1.56); // Math.round(1.555 * 100) / 100
    expect(stats.max).toBe(2.44);
  });

  test('handles unsorted input', () => {
    const { computeStats } = getProxy();
    const stats = computeStats([50, 10, 40, 20, 30]);
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(50);
    expect(stats.median).toBe(30);
  });
});

// ============================================================
// Unit tests: addMetric() / ring buffer
// ============================================================
describe('addMetric / ring buffer', () => {
  beforeEach(() => {
    getProxy().resetMetrics();
  });

  test('adds entries to metrics array', () => {
    const m = getProxy();
    m.addMetric({ id: 1, durationMs: 100 });
    m.addMetric({ id: 2, durationMs: 200 });
    expect(m.metrics).toHaveLength(2);
    expect(m.metrics[0].id).toBe(1);
    expect(m.metrics[1].id).toBe(2);
  });

  test('caps at MAX_ENTRIES (1000) by removing oldest', () => {
    const m = getProxy();
    for (let i = 0; i < 1005; i++) {
      m.addMetric({ id: i, durationMs: i });
    }
    expect(m.metrics).toHaveLength(1000);
    // Oldest should be id=5 (first 5 were shifted off)
    expect(m.metrics[0].id).toBe(5);
    expect(m.metrics[999].id).toBe(1004);
  });

  test('resetMetrics clears the array', () => {
    const m = getProxy();
    m.addMetric({ id: 1, durationMs: 10 });
    m.addMetric({ id: 2, durationMs: 20 });
    m.resetMetrics();
    expect(m.metrics).toHaveLength(0);
  });
});

// ============================================================
// Integration tests: Dashboard API
// ============================================================
describe('Dashboard API', () => {
  beforeEach(() => {
    getProxy().resetMetrics();
  });

  test('GET / returns HTML', async () => {
    const res = await request(getProxy().dashboardApp).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toContain('GTM');
  });

  test('GET /api/metrics returns empty state', async () => {
    const res = await request(getProxy().dashboardApp).get('/api/metrics');
    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([]);
    expect(res.body.stats.duration).toBeNull();
    expect(res.body.stats.endToEnd).toBeNull();
  });

  test('GET /api/metrics returns entries with stats after adding metrics', async () => {
    const m = getProxy();
    m.addMetric({ id: 1, durationMs: 100, endToEndMs: 150 });
    m.addMetric({ id: 2, durationMs: 200, endToEndMs: 250 });

    const res = await request(m.dashboardApp).get('/api/metrics');
    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(2);
    // Entries are reversed (most recent first)
    expect(res.body.entries[0].id).toBe(2);
    expect(res.body.entries[1].id).toBe(1);
    // Stats computed
    expect(res.body.stats.duration.count).toBe(2);
    expect(res.body.stats.duration.avg).toBe(150);
    expect(res.body.stats.endToEnd.count).toBe(2);
    expect(res.body.stats.endToEnd.avg).toBe(200);
  });

  test('GET /api/metrics excludes null endToEnd from stats', async () => {
    const m = getProxy();
    m.addMetric({ id: 1, durationMs: 100, endToEndMs: null });
    m.addMetric({ id: 2, durationMs: 200, endToEndMs: 300 });

    const res = await request(m.dashboardApp).get('/api/metrics');
    expect(res.body.stats.duration.count).toBe(2);
    expect(res.body.stats.endToEnd.count).toBe(1);
    expect(res.body.stats.endToEnd.avg).toBe(300);
  });

  test('POST /api/metrics/clear resets metrics', async () => {
    const m = getProxy();
    m.addMetric({ id: 1, durationMs: 100 });

    const clearRes = await request(m.dashboardApp).post('/api/metrics/clear');
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.ok).toBe(true);

    const metricsRes = await request(m.dashboardApp).get('/api/metrics');
    expect(metricsRes.body.entries).toEqual([]);
  });
});

// ============================================================
// Integration tests: Proxy timing middleware
// ============================================================
describe('Proxy timing middleware', () => {
  beforeEach(() => {
    getProxy().resetMetrics();
  });

  test('records metrics for proxied requests', async () => {
    const m = getProxy();
    const res = await request(m.proxyApp).get('/test-path');
    expect(res.status).toBe(200);

    expect(m.metrics).toHaveLength(1);
    const entry = m.metrics[0];
    expect(entry.method).toBe('GET');
    expect(entry.path).toBe('/test-path');
    expect(entry.statusCode).toBe(200);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.endToEndMs).toBeNull();
  });

  test('computes endToEndMs when _relay_ts is present', async () => {
    const m = getProxy();
    const clientTs = Date.now() - 50; // simulate 50ms ago
    const res = await request(m.proxyApp)
      .get(`/test-path?_relay_ts=${clientTs}`);
    expect(res.status).toBe(200);

    const entry = m.metrics[0];
    expect(entry.clientTimestamp).toBe(clientTs);
    expect(entry.endToEndMs).toBeGreaterThanOrEqual(50);
    expect(entry.endToEndMs).toBeLessThan(5000); // sanity check
  });

  test('endToEndMs is null when _relay_ts is absent', async () => {
    const m = getProxy();
    await request(m.proxyApp).get('/no-timestamp');

    const entry = m.metrics[0];
    expect(entry.endToEndMs).toBeNull();
    expect(entry.clientTimestamp).toBeNull();
  });

  test('assigns incrementing request IDs', async () => {
    const m = getProxy();
    await request(m.proxyApp).get('/req1');
    await request(m.proxyApp).get('/req2');

    expect(m.metrics[0].id).toBeLessThan(m.metrics[1].id);
  });
});
