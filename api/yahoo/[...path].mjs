// TradeMind AI — Vercel serverless function: /api/yahoo/*
// Proxies Yahoo Finance for the app (browsers cannot call Yahoo directly — no CORS).
// In-memory TTL cache per warm instance + CDN caching via s-maxage + per-instance
// politeness pacing. Same behaviour as the local Python bridge (trademind-server.py).

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36';
const YAHOO = 'https://query1.finance.yahoo.com';
const PACE_MS = 60;          // min gap between upstream calls (per warm instance)
const MAX_CACHE = 600;
const UPSTREAM_TIMEOUT_MS = 15000;

// Same TTL policy as the local bridge
export function ttlFor(path) {
  const p = String(path).toLowerCase();
  if (p.includes('timeseries')) return 24 * 3600;
  if (/range=2y|range=1y|range=5y/.test(p)) return 12 * 3600;
  if (/range=1mo|range=5d|range=3mo|range=6mo/.test(p)) return 600;
  if (p.includes('spark') || p.includes('range=1d') || p.includes('interval=1m') || p.includes('interval=5m')) return 45;
  return 120;
}

const cache = new Map();     // per warm instance
function cacheGet(k) {
  const h = cache.get(k);
  if (h && Date.now() - h.at < ttlFor(k) * 1000) return h;
  if (h) cache.delete(k);
  return null;
}
function cachePut(k, status, body) {
  if (cache.has(k)) cache.delete(k);
  while (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(k, { at: Date.now(), status, body });
}

// serialize upstream calls per instance with pacing
let chain = Promise.resolve();
let lastAt = 0;
function paced(job) {
  const run = chain.then(async () => {
    const wait = lastAt + PACE_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    return job();
  });
  chain = run.then(() => {}, () => {});
  return run;
}

export default async function handler(req, res) {
  try {
    if (req.method && req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(405).json({ error: 'method not allowed' });
    }
    const u = new URL(req.url, 'https://local');
    const ypath = u.pathname.replace(/^\/api\/yahoo/, '') + u.search;  // '/v8/...?range=1d&...'
    if (!ypath || ypath === '/') {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).json({ error: 'missing yahoo path' });
    }

    const hit = cacheGet(ypath);
    if (hit) {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', `public, s-maxage=${ttlFor(ypath)}, stale-while-revalidate=60`);
      return res.status(hit.status).end(hit.body);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let r;
    try {
      r = await paced(() => fetch(YAHOO + ypath, {
        headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*' },
        signal: controller.signal,
      }));
    } finally {
      clearTimeout(timeout);
    }
    const body = await r.text();
    const status = r.status === 200 ? 200 : 502;
    if (r.status === 200) cachePut(ypath, status, body);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', `public, s-maxage=${ttlFor(ypath)}, stale-while-revalidate=60`);
    res.status(status).end(body);
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e && e.message ? e.message : e).slice(0, 200) });
  }
}
