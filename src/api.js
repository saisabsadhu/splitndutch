// The HTTP API, shared by the Node server and the Cloudflare Worker.
import { HttpError } from "./store.js";
import { parseAmount } from "./money.js";
import { log } from "./log.js";

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/** Small per-IP limiter for writes, so one bad actor can't flood the free tier. */
function rateLimiter({ perMinute }) {
  const hits = new Map();
  let windowStart = Date.now();
  return (key) => {
    if (Date.now() - windowStart > 60_000) {
      hits.clear();
      windowStart = Date.now();
    }
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return n <= perMinute;
  };
}

/** Request body text -> object. */
export function parseBody(text) {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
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

/**
 * Returns handle({ method, path, ip, readBody, ctx }) -> { status, data } for JSON,
 * or { status, text, headers } for the CSV export. Throws HttpError.
 */
export function createApi(store, { writesPerMinute = 120 } = {}) {
  const allowWrite = rateLimiter({ perMinute: writesPerMinute });

  return async function handle({ method, path, ip, readBody, ctx }) {
    const [, root, tripId, resource, rid] = path.split("/").filter(Boolean);
    if (root !== "trips") throw new HttpError(404, "Not found");
    const isWrite = method !== "GET" && method !== "HEAD";
    if (isWrite && !allowWrite(ip)) throw new HttpError(429, "Too many changes, slow down a little");
    const body = isWrite ? await readBody() : {};
    if (typeof body.actor !== "string") body.actor = "";
    if (tripId) ctx.trip = tripId.slice(0, 6);

    if (!tripId && method === "POST") {
      const id = store.createTrip(body);
      ctx.trip = id.slice(0, 6);
      log.info("trip created", { trip: ctx.trip, members: Array.isArray(body.members) ? body.members.length : 0 });
      return { status: 201, data: { id } };
    }
    if (!tripId) throw new HttpError(404, "Not found");

    const done = (status = 200) => ({ status, data: store.state(tripId) });
    const id = rid ? Number(rid) : NaN;

    if (!resource) {
      if (method === "GET") return done();
      if (method === "PATCH") return store.renameTrip(tripId, body), done();
    }
    if (resource === "export.csv" && method === "GET") {
      const state = store.state(tripId);
      return {
        status: 200,
        text: csv(state),
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${state.trip.name.replace(/[^\w-]+/g, "_")}.csv"`,
          "Cache-Control": "no-store",
        },
      };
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
  };
}

/** One access-log line per request. */
export function logRequest({ method, path, status, ms, ctx }) {
  const fields = { reqId: ctx.id, method, path: path.replace(/^(\/(?:api\/trips|t)\/)[^/]+/, "$1:trip"), status, ms, trip: ctx.trip };
  if (status >= 500) log.error("request", fields);
  else if (status >= 400) log.warn("request", { ...fields, reason: ctx.reason });
  else log.info("request", fields);
}
