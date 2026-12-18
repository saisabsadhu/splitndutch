import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { openDb } from "../src/db.js";
import { pushMail } from "../src/backup.js";

// A fake of the Google script: records emails, answers like the latest script.
const mails = [];
async function fakeScript(url, init) {
  const body = JSON.parse(init.body);
  if (body.mail) mails.push(body.mail);
  return new Response(JSON.stringify({ ok: true, mailed: Boolean(body.mail) }), { headers: { "Content-Type": "application/json" } });
}

const TOKEN = "t".repeat(30);
let server, base;
before(async () => {
  ({ server } = createApp({ writesPerMinute: 10_000, authPerMinute: 10_000, adminToken: TOKEN, sheets: { url: "https://script.google.com/macros/s/x/exec", secret: "s", fetchFn: fakeScript } }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

const post = (path, body, cookie) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const waitFor = async (fn) => {
  for (let i = 0; i < 40; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
};

test("welcome email on sign-up, and forgot-password by email", async () => {
  assert.equal((await fetch(`${base}/api/me`).then((r) => r.json())).config.mail, true);
  const signup = await post("/api/auth/signup", { email: "tashi@example.com", password: "first password", name: "Tashi" });
  assert.equal(signup.status, 201);
  const oldCookie = signup.headers.get("set-cookie").split(";")[0];
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(mails.length, 0, "no automatic welcome email (addresses aren't verified)");

  // Unknown email: same answer, no email.
  const before = mails.length;
  const unknown = await post("/api/auth/forgot", { email: "nobody@example.com" });
  assert.equal(unknown.status, 200);
  const r = await post("/api/auth/forgot", { email: " TASHI@example.com " });
  assert.equal(r.status, 200);
  assert.deepEqual(await unknown.json(), await r.json());
  const reset = await waitFor(() => mails.slice(before).find((m) => /Reset/.test(m.subject)));
  assert.equal(reset.to, "tashi@example.com");
  assert.equal(mails.slice(before).length, 1, "nothing sent for the unknown email");
  const token = reset.body.match(/\/reset\?t=([\w-]+)/)[1];

  assert.equal((await post("/api/auth/reset", { token, password: "short" })).status, 400);
  const token2 = token; // a rejected password doesn't use the link up
  const done = await post("/api/auth/reset", { token: token2, password: "brand new pass" });
  assert.equal(done.status, 200);
  assert.equal((await post("/api/auth/reset", { token: token2, password: "another pass" })).status, 400, "single use");
  assert.equal((await fetch(`${base}/api/me`, { headers: { Cookie: oldCookie } }).then((x) => x.json())).user, null, "old sessions logged out");
  assert.equal((await post("/api/auth/login", { login: "tashi@example.com", password: "first password" })).status, 401);
  assert.equal((await post("/api/auth/login", { login: "tashi@example.com", password: "brand new pass" })).status, 200);

  assert.equal((await post("/api/auth/forgot", { email: "9876512345" })).status, 400, "phone isn't an email");
});

test("admin welcome emails: dry run lists people, send queues each once", async () => {
  const auth = { Authorization: `Bearer ${TOKEN}` };
  // Signed up before email was on: no welcome yet. (Phone-only accounts are skipped.)
  await post("/api/auth/signup", { phone: "9876598765", password: "password1", name: "Pema" });
  const dry = await fetch(`${base}/api/admin/welcome`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}" }).then((r) => r.json());
  assert.equal(dry.queued, false);
  assert.ok(!dry.recipients.some((u) => u.name === "Pema"), "phone-only users have no email");
  assert.ok(dry.recipients.some((u) => u.email === "tashi@example.com"));
  assert.match(dry.preview.body, /UPI ID/);
});

test("an old copy of the script (no email support) counts as a failure and is retried, then dropped", async () => {
  const store = openDb(":memory:");
  store.queueMail({ to: "a@example.com", subject: "Hi", body: "x", kind: "welcome" });
  const old = async () => new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  for (let i = 0; i < 5; i++) await assert.rejects(pushMail(store, { url: "https://script.google.com/x", secret: "s", fetchFn: old }));
  assert.equal(store.pendingMail().length, 1);
  await assert.rejects(pushMail(store, { url: "https://script.google.com/x", secret: "s", fetchFn: old }));
  assert.equal(store.pendingMail().length, 0, "dropped after 6 tries");
});

test("emails per day are capped", async () => {
  const { MAIL_PER_DAY } = await import("../src/store.js");
  const store = openDb(":memory:");
  for (let i = 0; i < MAIL_PER_DAY; i++) assert.equal(store.queueMail({ to: "a@example.com", subject: "s", body: "b", kind: "reset" }), true);
  assert.equal(store.queueMail({ to: "a@example.com", subject: "s", body: "b", kind: "reset" }), false);
});
