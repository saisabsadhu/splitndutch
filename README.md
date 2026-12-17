# SplitnDutch

**Split the trip, not the friendship.**

A small, fast Splitwise-style app for trips. No sign-up: create a trip, share one link in the group chat, and everyone adds what they paid. At the end it shows the fewest payments to settle up, with a one-tap **Pay by UPI** button.

- Split equally (pick who's in) or by exact amounts
- Edit or delete any expense; record payments ("Mark as paid")
- Balances, suggested settle-up, CSV export
- History tab: who added, edited or deleted what, and when
- Works on any phone; add it to your home screen

## Why it's fast

- Zero npm dependencies. Plain Node.js 22 (built-in `node:sqlite` and `http`) and one vanilla JS page.
- Every static file is loaded once and served gzipped from memory with ETags.
- One API call returns a whole trip; each change returns the updated trip, so the page never makes a second round trip.
- Typical server time per request is 1 to 3 ms.

## Run it locally

```bash
npm start          # http://localhost:3000, data in ./data/splitndutch.db
npm test           # unit + API tests
```

Needs Node.js 22.13 or newer.

## Deploy free on Railway

Railway's Free plan ($0, $5 of usage a month, no card) easily covers a trip group.

1. Sign in at [railway.com](https://railway.com) with GitHub.
2. **New Project → Deploy from GitHub repo →** pick `splitndutch`. Railway reads `railway.json` and builds the `Dockerfile`.
3. Add a **Volume** to the service (on the project canvas: **+ Create → Volume**, or right-click the service) with mount path **`/data`**. Without a volume, trips are wiped on every redeploy.
4. **Settings → Networking → Generate Domain** to get a public `*.up.railway.app` link.

Every push to `main` redeploys automatically. On the Free plan the service sleeps after a few minutes with no traffic, so the first open after a quiet spell takes a second or two; after that it's instant.

### Logs

Every request is logged as one JSON line (`time, level, message, method, path, status, ms, reqId, trip`), and errors include a short stack. In Railway open the service → **Logs** and filter, for example `@level:error` or `@status:500`. Set `LOG_LEVEL=debug|info|warn|error` to change the volume (default `info`). Each trip also keeps its own human-readable History.

### Settings

| Variable | Default | |
|---|---|---|
| `PORT` | `3000` | set by Railway automatically |
| `DATA_DIR` | `./data` (`/data` in Docker) | Railway's volume path wins when a volume is attached |
| `LOG_LEVEL` | `info` | |

## Privacy

There are no accounts. Anyone with a trip's link can see and edit it, so share it only with the group. Links are 14 random characters and can't be guessed.

## Code

```
src/server.js   HTTP server, routes, logging, static files
src/db.js       SQLite schema and all reads/writes
src/money.js    paise maths: parsing, equal split, balances, settle-up
src/log.js      JSON logger
public/         index.html, app.js, style.css (no build step)
test/           node:test suites
```

The previous Next.js version is in the git history (commit `9c1db0a`).
