import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";

// BASE_URL=http://localhost:8787 runs the same tests against `npm run dev:cf`.
const external = process.env.BASE_URL;
let server, base;
before(async () => {
  if (external) return void (base = external);
  ({ server } = createApp({ dbFile: ":memory:", writesPerMinute: 1000 }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

const req = async (method, path, body) => {
  const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, res };
};

test("full trip flow: create, add expenses, settle, delete, history", async () => {
  const created = await req("POST", "/api/trips", { name: "Goa", members: ["Asha", "Ben", "Chitra"], actor: "Asha" });
  assert.equal(created.status, 201);
  const id = created.data.id;
  assert.match(id, /^[A-Za-z0-9]{14}$/);

  let { data: s } = await req("GET", `/api/trips/${id}`);
  const [a, b, c] = s.members.map((m) => m.id);

  ({ data: s } = await req("POST", `/api/trips/${id}/expenses`, { description: "Villa", amount: "9,000", paidBy: a, split: { mode: "equal", members: [a, b, c] }, actor: "Asha" }));
  ({ data: s } = await req("POST", `/api/trips/${id}/expenses`, { description: "Scooters", amount: "1000.50", paidBy: b, split: { mode: "exact", amounts: { [b]: "500.50", [c]: "500" } } }));
  assert.equal(s.total, 900000 + 100050);
  const bal = Object.fromEntries(s.members.map((m) => [m.name, m.balance]));
  assert.deepEqual(bal, { Asha: 600000, Ben: -300000 + 50000, Chitra: -300000 - 50000 });
  assert.equal(s.settlements.reduce((t, p) => t + p.amount, 0), 600000);

  // Bad exact split is rejected with a clear message.
  const bad = await req("POST", `/api/trips/${id}/expenses`, { description: "x", amount: "100", paidBy: a, split: { mode: "exact", amounts: { [a]: "60" } } });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /adds up/);

  // Settle everything via the suggested plan.
  for (const p of s.settlements) ({ data: s } = await req("POST", `/api/trips/${id}/payments`, { from: p.from, to: p.to, amount: (p.amount / 100).toFixed(2) }));
  assert.ok(s.members.every((m) => m.balance === 0));
  assert.equal(s.settlements.length, 0);

  // Edit, then delete an expense.
  const villa = s.entries.find((e) => e.description === "Villa");
  ({ data: s } = await req("PUT", `/api/trips/${id}/expenses/${villa.id}`, { description: "Villa", amount: "9300", paidBy: a, split: { mode: "equal", members: [a, b, c] } }));
  assert.equal(s.members.find((m) => m.id === b).balance, -10000);
  ({ data: s } = await req("DELETE", `/api/trips/${id}/expenses/${villa.id}`, {}));
  assert.ok(!s.entries.some((e) => e.id === villa.id));

  // Members in use cannot be removed; new ones can, with UPI validation.
  assert.equal((await req("DELETE", `/api/trips/${id}/members/${b}`, {})).status, 409);
  assert.equal((await req("POST", `/api/trips/${id}/members`, { name: "Dev", upi: "not a upi" })).status, 400);
  ({ data: s } = await req("POST", `/api/trips/${id}/members`, { name: "Dev", upi: "dev@okaxis" }));
  assert.equal(s.members.at(-1).upi, "dev@okaxis");

  assert.ok(s.activity.length >= 8);
  assert.equal(s.activity.at(-1).actor, "Asha");

  const csv = await req("GET", `/api/trips/${id}/export.csv`);
  assert.match(csv.data, /^Date,Type,Description,Amount,Paid by,Asha,Ben,Chitra,Dev/);
});

test("unknown trip is a 404, bad JSON a 400, pages and health work", async () => {
  assert.equal((await req("GET", "/api/trips/nope")).status, 404);
  const r = await fetch(base + "/api/trips", { method: "POST", body: "{oops" });
  assert.equal(r.status, 400);
  const page = await fetch(base + "/t/anything", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /SplitnDutch/);
  const etag = page.headers.get("etag");
  assert.equal((await fetch(base + "/", { headers: { "If-None-Match": etag } })).status, 304);
  assert.deepEqual((await req("GET", "/healthz")).data.ok, true);
  // Cloudflare answers unknown pages with the app shell, so only check nothing leaks there.
  const leak = await req("GET", "/../package.json");
  if (external) assert.match(leak.data, /^<!doctype html>/);
  else assert.equal(leak.status, 404);
});
