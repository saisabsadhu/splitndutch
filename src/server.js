import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join, extname } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { openDb, HttpError } from "./db.js";
import { parseAmount } from "./money.js";
import { log, errorFields } from "./log.js";

const PUBLIC_DIR = new URL("../public/", import.meta.url).pathname;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};

/** Load every static file once, pre-gzipped, with an ETag. Nothing touches disk per request. */
function loadStatic() {
  const files = new Map();
  for (const name of readdirSync(PUBLIC_DIR)) {
    const body = readFileSync(join(PUBLIC_DIR, name));
    files.set("/" + name, {
      body,
      gz: gzipSync(body, { level: 9 }),
      type: TYPES[extname(name)] ?? "application/octet-stream",
      etag: '"' + createHash("sha1").update(body).digest("base64url").slice(0, 16) + '"',
    });
  }
  return files;
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/** Small per-IP limiter for writes, so one bad actor can't flood the free tier. */
function rateLimiter({ perMinute }) {
  const hits = new Map();
  setInterval(() => hits.clear(), 60_000).unref();
  return (key) => {
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return n <= perMinute;
  };
}

function toMinor(v) {
  return parseAmount(v) ?? NaN;
}

function normaliseExpense(body) {
  const out = { ...body, amount: toMinor(body.amount) };
  if (body.split?.mode === "exact") {
    const amounts = {};
    for (const [id, v] of Object.entries(body.split.amounts ?? {})) {
      if (v === "" || v == null || Number(String(v).replace(/,/g, "")) === 0) continue;
      const m = parseAmount(v);
      if (m == null) throw new HttpError(400, "One of the split amounts isn't a number");
      amounts[id] = m;
    }
    out.split = { mode: "exact", amounts };
  }
  return out;
}

export function createApp({ dbFile = ":memory:", writesPerMinute = 120 } = {}) {
  const store = openDb(dbFile);
  const files = loadStatic();
  const allowWrite = rateLimiter({ perMinute: writesPerMinute });

  function sendFile(req, res, file, cache) {
    const headers = { "Content-Type": file.type, ETag: file.etag, "Cache-Control": cache, Vary: "Accept-Encoding", ...SECURITY_HEADERS };
    if (req.headers["if-none-match"] === file.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (/\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) {
      res.writeHead(200, { ...headers, "Content-Encoding": "gzip", "Content-Length": file.gz.length });
      return res.end(req.method === "HEAD" ? undefined : file.gz);
    }
    res.writeHead(200, { ...headers, "Content-Length": file.body.length });
    res.end(req.method === "HEAD" ? undefined : file.body);
  }

  function sendJson(req, res, status, data) {
    let body = Buffer.from(JSON.stringify(data));
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS };
    if (body.length > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) {
      body = gzipSync(body);
      headers["Content-Encoding"] = "gzip";
    }
    headers["Content-Length"] = body.length;
    res.writeHead(status, headers);
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > 64 * 1024) {
          reject(new HttpError(413, "Request too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        if (!chunks.length) return resolve({});
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(parsed && typeof parsed === "object" ? parsed : {});
        } catch {
          reject(new HttpError(400, "Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  function csv(state) {
    const name = new Map(state.members.map((m) => [m.id, m.name]));
    const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const head = ["Date", "Type", "Description", "Amount", "Paid by", ...state.members.map((m) => m.name)];
    const rows = state.entries.map((e) => {
      const per = new Map(e.shares.map((s) => [s.memberId, s.amount]));
      return [e.date, e.kind, e.description, (e.amount / 100).toFixed(2), name.get(e.paidBy), ...state.members.map((m) => ((per.get(m.id) ?? 0) / 100).toFixed(2))];
    });
    return [head, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
  }

  async function api(req, res, parts, ctx) {
    // parts: ["api", "trips", tripId?, resource?, resourceId?]
    const [, root, tripId, resource, rid] = parts;
    if (root !== "trips") throw new HttpError(404, "Not found");
    const method = req.method;
    const isWrite = method !== "GET" && method !== "HEAD";
    if (isWrite && !allowWrite(ctx.ip)) throw new HttpError(429, "Too many changes, slow down a little");
    const body = isWrite ? await readBody(req) : {};
    const actor = typeof body.actor === "string" ? body.actor : decodeURIComponent(req.headers["x-actor"] ?? "");
    body.actor = actor;
    if (tripId) ctx.trip = tripId.slice(0, 6);

    if (!tripId && method === "POST") {
      const id = store.createTrip(body);
      ctx.trip = id.slice(0, 6);
      log.info("trip created", { trip: ctx.trip, members: Array.isArray(body.members) ? body.members.length : 0 });
      return sendJson(req, res, 201, { id });
    }
    if (!tripId) throw new HttpError(404, "Not found");

    const done = (status = 200) => sendJson(req, res, status, store.state(tripId));
    const id = rid ? Number(rid) : NaN;

    if (!resource) {
      if (method === "GET") return done();
      if (method === "PATCH") return store.renameTrip(tripId, body), done();
    }
    if (resource === "export.csv" && method === "GET") {
      const state = store.state(tripId);
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${state.trip.name.replace(/[^\w-]+/g, "_")}.csv"`,
        "Cache-Control": "no-store",
      });
      return res.end(csv(state));
    }
    if (resource === "members") {
      if (method === "POST" && !rid) return store.addMember(tripId, body), done(201);
      if (method === "PATCH" && rid) return store.updateMember(tripId, id, body), done();
      if (method === "DELETE" && rid) return store.removeMember(tripId, id, body), done();
    }
    if (resource === "expenses") {
      if (method === "POST" && !rid) return store.addExpense(tripId, normaliseExpense(body)), done(201);
      if (method === "PUT" && rid) return store.updateExpense(tripId, id, normaliseExpense(body)), done();
      if (method === "DELETE" && rid) return store.deleteEntry(tripId, id, body), done();
    }
    if (resource === "payments") {
      if (method === "POST" && !rid) return store.addPayment(tripId, { ...body, amount: toMinor(body.amount) }), done(201);
      if (method === "DELETE" && rid) return store.deleteEntry(tripId, id, body), done();
    }
    throw new HttpError(405, "Method not allowed");
  }

  async function handle(req, res) {
    const start = process.hrtime.bigint();
    const url = new URL(req.url, "http://x");
    const ctx = {
      id: (req.headers["x-request-id"] ?? randomUUID()).toString().slice(0, 64),
      ip: (req.headers["x-forwarded-for"] ?? "").toString().split(",")[0].trim() || req.socket.remoteAddress,
      trip: undefined,
    };
    res.setHeader("X-Request-Id", ctx.id);
    res.on("finish", () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      if (url.pathname === "/healthz") return; // keep health checks out of the logs
      const fields = { reqId: ctx.id, method: req.method, path: url.pathname.replace(/^(\/(?:api\/trips|t)\/)[^/]+/, "$1:trip"), status: res.statusCode, ms: Math.round(ms * 10) / 10, trip: ctx.trip };
      if (res.statusCode >= 500) log.error("request", fields);
      else if (res.statusCode >= 400) log.warn("request", { ...fields, reason: ctx.reason });
      else log.info("request", fields);
    });

    try {
      const path = url.pathname;
      if (path === "/healthz") {
        const ok = store.ping();
        return sendJson(req, res, ok ? 200 : 503, { ok, uptime: Math.round(process.uptime()) });
      }
      if (path.startsWith("/api/")) return await api(req, res, path.split("/").filter(Boolean), ctx);
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
      if (path === "/" || path.startsWith("/t/")) return sendFile(req, res, files.get("/index.html"), "no-cache");
      const file = files.get(path);
      if (file) return sendFile(req, res, file, "public, max-age=300, must-revalidate");
      throw new HttpError(404, "Not found");
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      ctx.reason = err.message;
      if (status === 500) log.error("unhandled error", { reqId: ctx.id, ...errorFields(err) });
      if (res.headersSent) return res.destroy();
      sendJson(req, res, status, { error: status === 500 ? "Something went wrong. Try again." : err.message });
    }
  }

  const server = http.createServer(handle);
  server.keepAliveTimeout = 65_000;
  return { server, store };
}

// Start when run directly: `node src/server.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT) || 3000;
  const dataDir = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || "./data";
  const dbFile = join(dataDir, "splitndutch.db");
  if (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    log.warn("no Railway volume attached: data will be lost on every redeploy. Add a volume mounted at /data.");
  }
  const { server } = createApp({ dbFile });
  server.listen(port, () => log.info("server started", { port, dbFile, node: process.version }));

  const shutdown = (signal) => {
    log.info("shutting down", { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("unhandledRejection", (err) => log.error("unhandled rejection", errorFields(err)));
  process.on("uncaughtException", (err) => {
    log.error("uncaught exception", errorFields(err));
    process.exit(1);
  });
}
