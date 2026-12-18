// Cloudflare entry point. Pages in public/ are served by Cloudflare directly;
// only /api/* and /healthz reach this code. All data lives in one SQLite-backed
// Durable Object, so storage is persistent and reads are always up to date.
import { DurableObject } from "cloudflare:workers";
import { migrate, Store, HttpError } from "./store.js";
import { createApi, logRequest, parseBody, SECURITY_HEADERS, MAX_JSON, MAX_UPLOAD } from "./api.js";
import { pushBackups, pushMail, BACKUP_DELAY_MS } from "./backup.js";
import { pushNotifications } from "./push.js";
import { log, errorFields } from "./log.js";

/** Gives Store the same exec/prepare/transaction shape it gets from node:sqlite. */
function adapt(storage) {
  const { sql } = storage;
  const bind = (args) => args.map((v) => (v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v));
  return {
    exec: (text) => void sql.exec(text),
    prepare: (text) => ({
      get: (...args) => sql.exec(text, ...bind(args)).toArray()[0],
      all: (...args) => sql.exec(text, ...bind(args)).toArray(),
      run: (...args) => {
        sql.exec(text, ...bind(args)).toArray();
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

async function readLimited(request, max) {
  if (Number(request.headers.get("content-length")) > max) throw new HttpError(413, "Request too large");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > max) throw new HttpError(413, "Request too large");
  return new Uint8Array(bytes);
}

export class Trips extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    const db = adapt(ctx.storage);
    migrate(db);
    this.store = new Store(db);
    this.api = createApi(this.store, { google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }, adminToken: env.ADMIN_TOKEN ?? "", mailOn: Boolean(env.SHEETS_WEBHOOK_URL), pushKey: env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? env.VAPID_PUBLIC_KEY : "" });
    if (env.SHEETS_WEBHOOK_URL && this.store.seedBackupsOnce(env.SHEETS_WEBHOOK_URL)) {
      ctx.blockConcurrencyWhile(() => this.scheduleBackup());
    }
  }

  async fetch(request) {
    const start = Date.now();
    const { method } = request;
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/healthz") return json(200, { ok: this.store.ping() });

    const ctx = { id: request.headers.get("cf-ray") ?? crypto.randomUUID(), trip: undefined };
    let res;
    try {
      const out = await this.api({
        method,
        path,
        ip: request.headers.get("cf-connecting-ip") ?? "local",
        header: (name) => request.headers.get(name),
        readBody: async () => parseBody(new TextDecoder().decode(await readLimited(request, MAX_JSON))),
        readBytes: () => readLimited(request, MAX_UPLOAD),
        secure: url.protocol === "https:",
        query: url.searchParams,
        ctx,
      });
      if (out.body !== undefined) {
        res = new Response(out.body, { status: out.status, headers: { ...SECURITY_HEADERS, ...out.headers } });
      } else {
        res = json(out.status, out.data);
      }
      for (const c of out.cookies ?? []) res.headers.append("Set-Cookie", c);
      if (method !== "GET") await this.scheduleBackup();
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      ctx.reason = err.message;
      if (status === 500) log.error("unhandled error", { reqId: ctx.id, ...errorFields(err) });
      res = json(status, { error: status === 500 ? "Something went wrong. Try again." : err.message, ...(err.extra ?? {}) });
    }
    res.headers.set("X-Request-Id", ctx.id);
    logRequest({ method, path, status: res.status, ms: Date.now() - start, ctx });
    return res;
  }

  async scheduleBackup() {
    const sheet = Boolean(this.env.SHEETS_WEBHOOK_URL);
    // Emails and phone notifications go out within a second or two; Sheet updates are batched.
    const soon = (sheet && this.store.pendingMail().length > 0) || (this.pushOn() && this.store.pendingPushes().length > 0);
    if (!soon && !(sheet && this.store.pendingBackups().length)) return;
    const want = Date.now() + (soon ? 1_000 : BACKUP_DELAY_MS);
    const current = await this.ctx.storage.getAlarm();
    if (current == null || current > want) await this.ctx.storage.setAlarm(want);
  }

  pushOn() {
    return Boolean(this.env.VAPID_PUBLIC_KEY && this.env.VAPID_PRIVATE_KEY);
  }

  // Cloudflare retries a failed alarm automatically with backoff.
  async alarm() {
    const opts = { url: this.env.SHEETS_WEBHOOK_URL, secret: this.env.SHEETS_SECRET ?? "" };
    const push = { publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY, subject: "https://splitndutch.splitndutch.workers.dev" };
    const results = await Promise.allSettled([
      pushNotifications(this.store, push),
      ...(opts.url ? [pushMail(this.store, opts), pushBackups(this.store, opts)] : []),
    ]);
    // Backups that were queued while this ran still need a later alarm.
    await this.scheduleBackup();
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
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
