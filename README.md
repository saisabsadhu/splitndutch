# SplitnDutch

**Split the trip, not the friendship.**

A fast, Splitwise-style web app for trips, built for India (₹, UPI) and free to run.

- **Accounts and private trips.** Sign up with a mobile number (or email) and password, or with Google. Profile pictures are shown on trips. A trip is visible only to its members; friends join with an invite link and pick their name. The creator can make a new link (the old one stops working) or delete the trip.
- **Any split.** For each expense pick who's in, who paid (one person or several, with amounts), and split equally, by exact amounts, by percentage or by shares. Totals are checked live and again on the server, and amounts can only be numbers.
- **Bill photos.** Attach up to 3 photos per expense; they're shrunk on the phone and stored in the app's database.
- **Settle up.** Fewest payments to clear everyone. "Settle up" opens Google Pay, PhonePe, Paytm, BHIM (or Android's own UPI app picker) with the receiver's UPI ID and amount filled in, then "Mark as paid" or "Paid in cash". Partial payments work too; the receiver can send a WhatsApp reminder.
- **History, auto-guessed categories, CSV export**, and an optional **Google Sheet backup** of every trip.
- **Installable.** Add it to your home screen; it opens like an app and shows the last data when offline.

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

### Deploys from GitHub

Cloudflare Workers Builds is connected to this repository, so every push to the connected branch is tested and deployed by Cloudflare itself (no laptop or API key needed). `npm run deploy` from a signed-in machine still works too.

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

## Google Sheet backup (optional)

1. Create a Google Sheet, open **Extensions → Apps Script**, paste [`sheets/backup.gs`](sheets/backup.gs) and save.
2. **Project Settings → Script properties**: add `SECRET` with a long random value.
3. **Deploy → New deployment → Web app**, execute as *Me*, access *Anyone*. Copy the URL.
4. Give the app the URL and secret:
   ```bash
   npx wrangler@4 secret put SHEETS_WEBHOOK_URL
   npx wrangler@4 secret put SHEETS_SECRET
   ```
   (On a Node host, set the same two environment variables.)

About 15 seconds after any change, the trip's tab is rewritten in full (people, balances, settle-up and every expense). A deleted trip's tab is renamed "Deleted …". The sheet is a copy: edits there are overwritten.

### Email (free, through the same script)

Once the Sheet backup is on, the app also sends email from the Google account that owns the script (Google allows about 100 a day for free): **Forgot password** links (valid 30 minutes, single use). After pasting a newer `backup.gs`, use **Deploy → Manage deployments → ✏️ → Version: New version → Deploy** so the URL stays the same, and allow the new "send email as you" permission. People who signed up with only a phone number can't reset by email; they can add an email in Account.

Owner tools (need the `ADMIN_TOKEN` secret as a Bearer token): `GET /api/admin/users` lists sign-ups; `POST /api/admin/welcome` shows who would get the welcome email, and `?send=1` queues it (welcome emails are never automatic, since addresses are not verified). At most 60 emails a day are queued.

## Works without internet

Every trip you belong to is saved on the phone, so trips, expenses and balances open with no signal. Expenses and payments added offline wait on the phone (shown as "Waiting for internet") and sync by themselves when the connection is back, as soon as the app is open. Each one carries its own id, so a retry on patchy data never adds it twice. Edits, deletes and bill photos still need internet.

## Notifications

When someone adds, edits or deletes an expense you're part of, or records a payment to or from you, you get a notification on the 🔔 bell. Phone notifications use standard Web Push (free, no third-party service): run `npm run vapid` once and save the two values as secrets `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`. Android works in Chrome; on iPhone, people first add the app to their Home Screen.

## "Continue with Google" (optional)

The button appears only once these two secrets are set. Creating them is free.

1. Open <https://console.cloud.google.com/>, create a project (any name).
2. **APIs & Services → OAuth consent screen**: External, app name "SplitnDutch", your email, then **Publish app** (only basic profile and email are asked for, so no review is needed).
3. **Credentials → Create credentials → OAuth client ID → Web application**. Add the authorised redirect URI `https://<your-app>/api/auth/google/callback` (for the live app: `https://splitndutch.splitndutch.workers.dev/api/auth/google/callback`).
4. Save the client ID and secret: `npx wrangler secret put GOOGLE_CLIENT_ID` and `npx wrangler secret put GOOGLE_CLIENT_SECRET` (or `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` env vars on Node).

Signing in with Google whose email matches an existing account links to it; because emails aren't verified at sign-up, that also turns off the old password and signs out old sessions (the user can set a new password from Account). A Google login is also the way back in for someone who forgot their password.

## Security

- Passwords are hashed with PBKDF2-SHA256 (100k rounds, random salt). Sessions are random tokens in an HttpOnly, SameSite=Lax cookie; only their hash is stored. Changing your password logs out your other devices.
- Every trip API call checks that you're a member; outsiders get the same "not found" as for a trip that doesn't exist.
- Writes must be JSON from the app's own origin, and are rate-limited per IP (sign-in attempts more strictly).
- CSV exports and the Sheet backup neutralise text that a spreadsheet would run as a formula.
- Phone numbers and emails aren't verified (SMS codes cost money). Password reset works by email (when the Sheet script is set up) or through Google login; there is no SMS reset (SMS costs money in India).

## Code

```
src/api.js      API routes, auth checks and request logging, shared by both servers
src/auth.js     password hashing, session tokens, cookies (Web Crypto)
src/backup.js   Google Sheet backup sender
sheets/         the Apps Script that writes the Sheet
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
