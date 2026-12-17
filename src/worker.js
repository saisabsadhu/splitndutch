// Cloudflare entry point. Pages in public/ are served by Cloudflare directly;
// only /api/* and /healthz reach this code. All trips live in one SQLite-backed
// Durable Object, so storage is persistent and reads are always up to date.
import { DurableObject } from "cloudflare:workers";
import { SCHEMA, Store, HttpError } from "./store.js";
import { createApi, logRequest, parseBody, SECURITY_HEADERS } from "./api.js";
import { log, errorFields } from "./log.js";

const MAX_BODY = 64 * 1024;

/** Gives Store the same prepare/get/all/run shape it gets from node:sqlite. */
function adapt(storage) {
  const { sql } = storage;
  return {
    prepare: (text) => ({
      get: (...args) => sql.exec(text, ...args).toArray()[0],
      all: (...args) => sql.exec(text, ...args).toArray(),
      run: (...args) => {
        sql.exec(text, ...args).toArray();
        return { lastInsertRowid: sql.exec("SELECT last_insert_rowid() AS id").one().id };
      },
    }),
    transaction: (fn) => storage.transactionSync(fn),
  };
}

const json = (status, data) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS },
  });

async function readBody(request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY) throw new HttpError(413, "Request too large");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY) throw new HttpError(413, "Request too large");
  return parseBody(new TextDecoder().decode(bytes));
}

export class Trips extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
    this.store = new Store(adapt(ctx.storage));
    this.api = createApi(this.store);
  }

  async fetch(request) {
    const start = Date.now();
    const { method } = request;
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return json(200, { ok: this.store.ping() });

    const ctx = { id: request.headers.get("cf-ray") ?? crypto.randomUUID(), trip: undefined };
    let res;
    try {
      const ip = request.headers.get("cf-connecting-ip") ?? "local";
      const out = await this.api({ method, path, ip, readBody: () => readBody(request), ctx });
      res = out.text === undefined ? json(out.status, out.data) : new Response(out.text, { status: out.status, headers: out.headers });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      ctx.reason = err.message;
      if (status === 500) log.error("unhandled error", { reqId: ctx.id, ...errorFields(err) });
      res = json(status, { error: status === 500 ? "Something went wrong. Try again." : err.message });
    }
    res.headers.set("X-Request-Id", ctx.id);
    logRequest({ method, path, status: res.status, ms: Date.now() - start, ctx });
    return res;
  }
}

export default {
  async fetch(request, env) {
    try {
      return await env.TRIPS.get(env.TRIPS.idFromName("main")).fetch(request);
    } catch (err) {
      log.error("storage unavailable", errorFields(err));
      return json(503, { error: "The server is busy. Try again in a moment." });
    }
  },
};
