# Deploy TradeMind AI on Vercel

## Server-backed local mode

The included Node server adds server-side authentication and SQLite persistence
for local use. These APIs are not deployed to Vercel: serverless instances do not
share a durable local SQLite file. On Vercel, account and app state remain in
the browser, while market-data requests use the Vercel API functions below.

```bash
npm start
# open http://localhost:7777
```

The local server stores users, HTTP sessions and application state in
`data/trademind.sqlite`. Set `TRADEMIND_DB_PATH` to use another SQLite file.
Set `TRADEMIND_DATA_DIR` to change the default data directory.

When running locally, the browser UI synchronizes application state through
`/api/state`; account registration, login, logout and password changes use
`/api/auth/*`. The Vercel UI falls back to browser-local authentication if
those local-only routes are unavailable.

This folder is a **ready-to-deploy Vercel project**. The app is available at
both `index.html` and `trademind-ai.html`; the local Python bridge is replaced
by three Vercel serverless functions that request Yahoo Finance market data.
Quotes are timestamped, may be delayed or cached, and are not a streaming feed.

```
vercel-trademind/
├── index.html               the app (served at /)
├── trademind-ai.html        the app (same file, original filename URL)
├── api/
│   ├── health.mjs           GET /api/health      → bridge detection
│   ├── yahoo/[...path].mjs  GET /api/yahoo/*     → proxies Yahoo Finance (CORS-free, cached, paced)
│   └── news.mjs             GET /api/news        → Yahoo Finance RSS → JSON
├── local-server.mjs         run the same functions locally before deploying
└── README-DEPLOY.md         this file
```

Vercel serves static HTML at the root and functions in `api/`. There is no build
step or API secret required for the market-data functions.

---

## Deploy in 2 minutes

### Option A — Vercel CLI (fastest)

```bash
npm i -g vercel
cd vercel-trademind
vercel                 # first deploy: accept the defaults (link a new project)
vercel --prod          # put it on your production URL
```

### Option B — GitHub import (no CLI)

1. Push the contents of this folder to a GitHub repo (the folder root must be
   the repo root).
2. Go to `vercel.com` → **Add New → Project** → import that repo.
3. Framework preset: **Other** (it will just detect static + functions).
   Leave every setting as-is → **Deploy**.
4. Every future `git push` to the repo auto-deploys.

After it finishes, open the URL Vercel gives you (`https://<project>.vercel.app`),
register a browser-local account. When the Yahoo Finance API is available, the
dashboard should show timestamped quotes (for example NIFTY, S&P 500, RELIANCE,
and AAPL); the first AI scan runs automatically and News & Sentiment loads
headlines. The banner identifies the data as latest available, not streaming.
Accounts and app state are local to that browser and are not shared across
devices.

---

## Test locally first (optional but recommended)

```bash
node local-server.mjs          # or: node local-server.mjs 8080
# open http://localhost:7777  (same behaviour as the deployed site)
```

`local-server.mjs` mounts the **same handler files** in `api/` that Vercel
serves, so it is useful for checking the API integration locally. After any
deployment, verify the health endpoint, quote/history requests, headlines,
browser-local registration/login, password change, logout/login, paper-order
submit/cancel, and backtest behavior in the deployed browser. Also verify the
overview watchlist displays quote timestamps, opens stock details, and removes
symbols correctly.

## Requirements

- **Node.js 18+** (only for `local-server.mjs`; Vercel's runtime is always up to
  date). No `npm install` — no dependencies anywhere.

## Good to know

- **Why functions at all?** Yahoo Finance sends no CORS headers, so a browser
  page cannot fetch market data directly from any static host. The
  `api/yahoo` function is the server-side proxy (same role as the local Python
  bridge in the full project).
- **Caching:** the Yahoo proxy sets CDN cache headers per data type (quotes
  ~45 s, history up to 12 h, fundamentals 24 h) and keeps a per-instance memory
  cache — this keeps function invocations and Yahoo traffic low.
- **Yahoo's endpoints are unofficial** (free and keyless, but undocumented and
  rate-limited). Fine for personal/research use; heavy shared traffic could get
  throttled — verify licensing before any commercial redistribution.
- **Your data stays client-side:** accounts, watchlists, orders and positions
  live in each visitor's own browser localStorage — nothing is stored on
  Vercel.
- Paper trading fills at real market prices; live trading remains gated off.

Nothing here is investment advice.
