import http from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join, extname } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { openDb } from "./db.js";
import { HttpError } from "./store.js";
import { createApi, logRequest, parseBody, SECURITY_HEADERS } from "./api.js";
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
    if (name.startsWith("_")) continue; // Cloudflare config, not a page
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

export function createApp({ dbFile = ":memory:", writesPerMinute = 120 } = {}) {
  const store = openDb(dbFile);
  const files = loadStatic();
  const api = createApi(store, { writesPerMinute });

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
        try {
          resolve(parseBody(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });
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
      logRequest({ method: req.method, path: url.pathname, status: res.statusCode, ms: Math.round(ms * 10) / 10, ctx });
    });

    try {
      const path = url.pathname;
      if (path === "/healthz") {
        const ok = store.ping();
        return sendJson(req, res, ok ? 200 : 503, { ok, uptime: Math.round(process.uptime()) });
      }
      if (path.startsWith("/api/")) {
        const out = await api({ method: req.method, path, ip: ctx.ip, readBody: () => readBody(req), ctx });
        if (out.text === undefined) return sendJson(req, res, out.status, out.data);
        res.writeHead(out.status, out.headers);
        return res.end(out.text);
      }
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
