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

## Deploy free on Cloudflare

The live app runs on Cloudflare's Workers Free plan: pages are served from Cloudflare's network, and trips are stored in a SQLite-backed Durable Object, so data survives redeploys and the app never has a slow cold start.

```bash
npx wrangler@4 login     # once; check the account with: npx wrangler@4 whoami
npm run deploy           # prints the public *.workers.dev link
```

`npm run dev:cf` runs the same thing locally on port 8787, and `BASE_URL=http://localhost:8787 npm test` tests it. Free limits are 100,000 requests a day and 5 GB of storage. Pushing to `main` does not deploy; run `npm run deploy`.

### Logs

Every API request is logged as one JSON line (`time, level, message, method, path, status, ms, reqId, trip`), and errors include a short stack. See them in the Cloudflare dashboard under **Workers & Pages → splitndutch → Observability**, or live with `npx wrangler@4 tail`. Each trip also keeps its own human-readable History.

## Or run it on any Node host

`Dockerfile` and `railway.json` still work for Railway, a VPS or similar. Mount a persistent volume at **`/data`**, or trips are wiped on every redeploy.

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
src/api.js      API routes and request logging, shared by both servers
src/store.js    SQLite schema and all reads/writes, shared by both servers
src/worker.js   Cloudflare entry point
src/server.js   Node entry point: HTTP server and static files
src/db.js       opens the SQLite file on Node
src/money.js    paise maths: parsing, equal split, balances, settle-up
src/log.js      JSON logger
public/         index.html, app.js, style.css (no build step)
test/           node:test suites
```

The previous Next.js version is in the git history (commit `9c1db0a`).
