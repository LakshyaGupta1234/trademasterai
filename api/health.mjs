// TradeMind AI — Vercel serverless function: /api/health
// The app probes this at boot to detect the data bridge.
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.status(200).json({ ok: true, service: 'trademind-vercel', ts: Date.now() });
}
