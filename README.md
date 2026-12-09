# Seller Hub — Backend

Express + MongoDB API for the Oneroot Seller Hub. It reads purchase orders and GRNs from connected
Gmail inboxes, matches payments from buyer portals and payment advices, imports bank statements, and
serves the data to the [frontend](https://github.com/One-Root/Seller-Hub-Frontend).

## Stack

- Node.js **≥ 22** (uses the built-in `--env-file` / `--watch` flags)
- Express
- MongoDB (Atlas or self-hosted); falls back to JSON files under `data/` if `MONGODB_URI` is unset
- Google OAuth (Gmail read-only) for inbox sync

## Getting started

```bash
npm install
cp .env.example .env      # then fill in the values (see below)
npm run dev               # http://localhost:4000, restarts on file changes
```

`npm start` runs it without watch (for production).

## Environment

All configuration and secrets live in `.env` (never committed — see `.gitignore`). Start from
`.env.example`. The important keys:

| Key | What it is |
| --- | --- |
| `MONGODB_URI` | MongoDB connection string. If unset, data is stored in JSON files under `data/`. |
| `MONGODB_DB` | Database name (overrides the one in the URI). |
| `PORT` | API port (default 4000). |
| `FRONTEND_URL` | Where the frontend runs — the allowed CORS origin and OAuth return URL. |
| `API_URL` | This backend's public address (for the Google OAuth redirect URI). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth web client (authorised redirect: `{API_URL}/api/auth/google/callback`). |
| `SESSION_SECRET` | Signs the login cookie. |
| `ADMIN_EMAIL`, `ADMIN_NAME`, `ADMIN_PASSWORD` | Creates the first admin login on startup. |
| `GMAIL_DOMAIN` | Restricts which inboxes may be connected (default `oneroot.farm`). |
| `DATA_FROM` | Cutoff date (default `2026-10-01`); POs/GRNs before it are pruned once their payments are matched. |

Optional, per integration (only needed to enable that source):

| Key | For |
| --- | --- |
| `HYPERPURE_EMAIL` | Zomato Hyperpure seller portal (email-OTP login; OTP read from the connected inbox). |
| `SWIGGY_PORTAL_EMAIL`, `SWIGGY_PORTAL_PASSWORD` | Swiggy/Jupiter Kart vendor portal (read-only). |
| `JK_BROWSER_WS` | Playwright WebSocket endpoint of a remote browser service (e.g. Browserless). Set this when the host is too small to launch Chromium (a 512 MB instance OOMs); blank = launch Chromium locally. |
| `JK_PORTAL_SYNC` | Set to `off` to disable Jupiter Kart portal sync on this host (no auto/manual sync, no Chromium). Blank/anything else = enabled. |
| `HDFC_ADVICE_PASSWORD` | Opens Hyperpure's password-protected HDFC payment-advice PDFs. |
| `AXIS_STATEMENT_PASSWORD` | Opens password-protected Axis statement PDFs. |

## Scripts

Helper scripts live in `scripts/`. Run them from this folder with the env file, e.g.:

```bash
node --env-file=.env scripts/migrate-db.mjs dry     # compare source vs target DB (writes nothing)
node --env-file=.env scripts/migrate-db.mjs copy    # copy all collections to TARGET_DB (upsert, non-destructive)
```

## Layout

```
src/
  server.js            app entry (starts the API + background sync schedulers)
  lib/                 storage, reducers, Gmail/portal/bank parsing and matching
  routes/              HTTP endpoints
  middleware/          auth, audit, error handling
scripts/               one-off / maintenance scripts
```

Data is written only through the reducer actions in `src/lib/` (`db.apply(...)`), which keeps every
change auditable.
