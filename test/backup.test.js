import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { pushBackups } from "../src/backup.js";

test("sheet backup sends changed trips once, retries failures, reports deletions", async () => {
  const store = openDb(":memory:");
  const user = store.user(store.createUser({ email: "a@example.com", name: "Asha", pass: "x" }));
  const id = store.createTrip(user, { name: "Goa", members: ["Ben"] });
  const s = store.state(id, user);
  store.addExpense(id, user, { description: "Villa", amount: 90000, paidBy: s.me, split: { mode: "equal", members: s.members.map((m) => m.id) } });

  const sent = [];
  let fail = true;
  const fetchFn = async (url, init) => {
    if (fail) return new Response("no", { status: 500 });
    sent.push(JSON.parse(init.body));
    return new Response(null, { status: 302 });
  };
  await assert.rejects(pushBackups(store, { url: "https://example.com/x", secret: "s", fetchFn }));
  assert.equal(store.pendingBackups().length, 1, "kept for retry");
  fail = false;
  assert.equal(await pushBackups(store, { url: "https://example.com/x", secret: "s", fetchFn }), 1);
  assert.equal(sent[0].secret, "s");
  assert.equal(sent[0].trip.name, "Goa");
  assert.deepEqual(sent[0].trip.members.map((m) => m.balance), ["450.00", "-450.00"]);
  assert.equal(sent[0].trip.entries[0].paidBy, "Asha 900.00");
  assert.equal(await pushBackups(store, { url: "https://example.com/x", secret: "s", fetchFn }), 0, "nothing new");

  store.deleteTrip(id, user);
  await pushBackups(store, { url: "https://example.com/x", secret: "s", fetchFn });
  assert.equal(sent.at(-1).deleted, id);
});

test("turning the backup on queues every existing trip once", () => {
  const store = openDb(":memory:");
  const user = store.user(store.createUser({ email: "b@example.com", name: "B", pass: "x" }));
  const a = store.createTrip(user, { name: "One" });
  const b = store.createTrip(user, { name: "Two" });
  for (const id of store.pendingBackups()) store.backupDone(id);
  assert.equal(store.seedBackupsOnce("https://example.com/x"), 2);
  assert.deepEqual(store.pendingBackups().sort(), [a, b].sort());
  assert.equal(store.seedBackupsOnce("https://example.com/x"), 0, "only once per target");
});

test("a wrong secret in the Sheet script counts as a failure, so it's logged and retried", async () => {
  const store = openDb(":memory:");
  const u = store.createUser({ email: "x@example.com", name: "X", pass: "p" });
  store.createTrip(store.user(u), { name: "T" });
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url.startsWith("https://script.google.com/")) return new Response(null, { status: 302, headers: { Location: "https://script.googleusercontent.com/macros/echo?x=1" } });
    return new Response(JSON.stringify({ ok: false, error: "bad secret" }), { headers: { "Content-Type": "application/json" } });
  };
  await assert.rejects(pushBackups(store, { url: "https://script.google.com/macros/s/abc/exec", secret: "s", fetchFn }), /backups failed/);
  assert.equal(calls[1], "https://script.googleusercontent.com/macros/echo?x=1");
  assert.equal(store.pendingBackups().length, 1, "still queued for retry");
});
