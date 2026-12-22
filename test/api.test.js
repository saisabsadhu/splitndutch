import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";

// BASE_URL=http://localhost:8787 runs the same tests against `npm run dev:cf`.
const external = process.env.BASE_URL;
let server, base;
before(async () => {
  if (external) return void (base = external);
  ({ server } = createApp({ dbFile: ":memory:", writesPerMinute: 10_000, authPerMinute: 10_000 }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

/** A tiny browser: keeps its own session cookie. */
function client() {
  let cookie = "";
  const call = async (method, path, body, headers = {}) => {
    const isBytes = body instanceof Uint8Array;
    const res = await fetch(base + path, {
      method,
      headers: { ...(body && !isBytes ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? (isBytes ? body : JSON.stringify(body)) : undefined,
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0].endsWith("=") ? "" : set.split(";")[0];
    const type = res.headers.get("content-type") ?? "";
    const data = type.includes("json") ? await res.json() : type.startsWith("image/") ? new Uint8Array(await res.arrayBuffer()) : await res.text();
    return { status: res.status, data, res };
  };
  return { call, get cookie() { return cookie; } };
}

let n = 0;
async function signup(name) {
  const c = client();
  const email = `${name.toLowerCase()}${Date.now()}${n++}@example.com`;
  const r = await c.call("POST", "/api/auth/signup", { email, password: "correct horse", name });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  c.email = email;
  return c;
}

test("accounts: sign up, log in, wrong password, log out", async () => {
  const anon = client();
  assert.deepEqual((await anon.call("GET", "/api/me")).data, { user: null, trips: [], config: { google: false, mail: false, push: null } });
  assert.equal((await anon.call("POST", "/api/trips", { name: "x" })).status, 401);

  const asha = await signup("Asha");
  const dup = await client().call("POST", "/api/auth/signup", { email: asha.email.toUpperCase(), password: "whatever123", name: "A" });
  assert.equal(dup.status, 409);
  assert.equal((await client().call("POST", "/api/auth/signup", { email: "nope", password: "whatever123", name: "A" })).status, 400);
  assert.equal((await client().call("POST", "/api/auth/signup", { email: "short@example.com", password: "1234567", name: "A" })).status, 400);

  const again = client();
  assert.equal((await again.call("POST", "/api/auth/login", { email: asha.email, password: "wrong pass" })).status, 401);
  const ok = await again.call("POST", "/api/auth/login", { email: ` ${asha.email.toUpperCase()} `, password: "correct horse" });
  assert.equal(ok.status, 200);
  assert.equal((await again.call("GET", "/api/me")).data.user.name, "Asha");
  await again.call("POST", "/api/auth/logout", {});
  assert.equal((await again.call("GET", "/api/me")).data.user, null);
  assert.equal((await asha.call("GET", "/api/me")).data.user.name, "Asha", "other sessions stay logged in");

  // Password change keeps this session, logs others out.
  const other = client();
  await other.call("POST", "/api/auth/login", { email: asha.email, password: "correct horse" });
  assert.equal((await asha.call("POST", "/api/me/password", { current: "nope", next: "new password 1" })).status, 400);
  assert.equal((await asha.call("POST", "/api/me/password", { current: "correct horse", next: "new password 1" })).status, 200);
  assert.equal((await other.call("GET", "/api/me")).data.user, null);
  assert.equal((await asha.call("GET", "/api/me")).data.user.name, "Asha");
});

test("trips are private; invite links let friends join and claim their name", async () => {
  const asha = await signup("Asha");
  const ben = await signup("Ben");
  const eve = await signup("Eve");
  const { data } = await asha.call("POST", "/api/trips", { name: "Goa", members: ["Ben", "Chitra", "asha", ""] });
  const id = data.id;
  let s = (await asha.call("GET", `/api/trips/${id}`)).data;
  assert.deepEqual(s.members.map((m) => m.name), ["Asha", "Ben", "Chitra"]);
  assert.equal(s.trip.isOwner, true);

  // Strangers can't see it, even with the trip id.
  assert.equal((await eve.call("GET", `/api/trips/${id}`)).status, 404);
  assert.equal((await eve.call("POST", `/api/trips/${id}/expenses`, { description: "x", amount: "1", paidBy: s.me, split: { mode: "equal", members: [s.me] } })).status, 404);
  assert.equal((await eve.call("GET", `/api/join/${id}`)).status, 404, "trip id is not an invite code");

  // Ben joins with the invite and claims the "Ben" spot.
  const info = (await ben.call("GET", `/api/join/${s.trip.invite}`)).data;
  assert.deepEqual(info.spots.map((x) => x.name), ["Ben", "Chitra"]);
  const benSpot = info.spots[0].id;
  assert.equal((await ben.call("POST", `/api/join/${s.trip.invite}`, { memberId: benSpot })).status, 200);
  assert.equal((await ben.call("GET", `/api/trips/${id}`)).data.me, benSpot);
  // Eve can't take Ben's spot, but can join as herself.
  assert.equal((await eve.call("POST", `/api/join/${s.trip.invite}`, { memberId: benSpot })).status, 409);
  await eve.call("POST", `/api/join/${s.trip.invite}`, {});
  s = (await eve.call("GET", `/api/trips/${id}`)).data;
  assert.equal(s.members.length, 4);
  assert.equal(s.trip.isOwner, false);
  assert.equal((await eve.call("DELETE", `/api/trips/${id}`)).status, 403);

  // A new invite link kills the old one.
  const oldCode = s.trip.invite;
  s = (await asha.call("POST", `/api/trips/${id}/invite`, {})).data;
  assert.notEqual(s.trip.invite, oldCode);
  assert.equal((await (await signup("Zed")).call("GET", `/api/join/${oldCode}`)).status, 404);

  // Dashboard lists it.
  const mine = (await ben.call("GET", "/api/me")).data.trips;
  assert.equal(mine[0].id, id);

  // Owner deletes; nobody can see it after.
  assert.equal((await asha.call("DELETE", `/api/trips/${id}`)).status, 200);
  assert.equal((await ben.call("GET", `/api/trips/${id}`)).status, 404);
});

test("expenses: who's in, multiple payers, equal/exact/percent/shares, edge cases", async () => {
  const asha = await signup("Asha");
  const { data } = await asha.call("POST", "/api/trips", { name: "Spiti", members: ["Ben", "Chitra", "Dev"] });
  const id = data.id;
  let s = (await asha.call("GET", `/api/trips/${id}`)).data;
  const [a, b, c, d] = s.members.map((m) => m.id);
  const post = (body) => asha.call("POST", `/api/trips/${id}/expenses`, body);

  // Equal split among only some people; leftover paise go to the first.
  s = (await post({ description: "Dinner", amount: "100", paidBy: a, category: "food", split: { mode: "equal", members: [a, b, c] } })).data;
  assert.deepEqual(s.entries[0].shares.map((x) => x.amount), [3334, 3333, 3333]);
  assert.equal(s.members.find((m) => m.id === d).balance, 0, "Dev wasn't part of it");

  // Two people paid; split by shares (Asha 2, Ben 1, Chitra 1).
  s = (await post({ description: "Cab", amount: "1,200", payers: [{ memberId: a, amount: "700" }, { memberId: b, amount: "500" }], split: { mode: "shares", values: { [a]: "2", [b]: "1", [c]: "1", [d]: "0" } } })).data;
  const cab = s.entries.find((e) => e.description === "Cab");
  assert.deepEqual(cab.payers.map((p) => p.amount), [70000, 50000]);
  assert.deepEqual(cab.shares.map((x) => [x.memberId, x.amount]), [[a, 60000], [b, 30000], [c, 30000]]);

  // Percent split must add to 100.
  const badPct = await post({ description: "Hotel", amount: "999", paidBy: c, split: { mode: "percent", values: { [a]: "50", [b]: "40" } } });
  assert.equal(badPct.status, 400);
  assert.match(badPct.data.error, /90%/);
  s = (await post({ description: "Hotel", amount: "999", paidBy: c, split: { mode: "percent", values: { [a]: "33.33", [b]: "33.33", [c]: "33.34" } } })).data;
  const hotel = s.entries.find((e) => e.description === "Hotel");
  assert.equal(hotel.shares.reduce((t, x) => t + x.amount, 0), 99900);

  // Exact split must match the total.
  const badExact = await post({ description: "Tickets", amount: "300", paidBy: d, split: { mode: "exact", values: { [a]: "100", [b]: "100" } } });
  assert.match(badExact.data.error, /100.00 is still unassigned/);
  s = (await post({ description: "Tickets", amount: "300", paidBy: d, split: { mode: "exact", values: { [a]: "100", [b]: "100", [d]: "100.00" } } })).data;

  // Payers must add up; letters and negatives are rejected everywhere.
  assert.match((await post({ description: "x", amount: "100", payers: [{ memberId: a, amount: "60" }], split: { mode: "equal", members: [a] } })).data.error, /Payers add up/);
  for (const amount of ["abc", "-5", "0", "1e3", "12.345", "", "99999999999"]) {
    assert.equal((await post({ description: "x", amount, paidBy: a, split: { mode: "equal", members: [a] } })).status, 400, amount);
  }
  assert.equal((await post({ description: "x", amount: "10", paidBy: a, split: { mode: "shares", values: { [a]: "two" } } })).status, 400);
  assert.equal((await post({ description: "x", amount: "10", paidBy: a, split: { mode: "equal", members: [] } })).status, 400);
  assert.equal((await post({ description: "x", amount: "10", paidBy: 999999, split: { mode: "equal", members: [a] } })).status, 400);
  assert.equal((await post({ description: "   ", amount: "10", paidBy: a, split: { mode: "equal", members: [a] } })).status, 400);

  // Balances always sum to zero, and settle-up clears them.
  const total = (st) => st.members.reduce((t, m) => t + m.balance, 0);
  assert.equal(total(s), 0);
  for (const p of s.settlements) s = (await asha.call("POST", `/api/trips/${id}/payments`, { from: p.from, to: p.to, amount: (p.amount / 100).toFixed(2) })).data;
  assert.ok(s.members.every((m) => m.balance === 0));
  assert.equal((await asha.call("POST", `/api/trips/${id}/payments`, { from: a, to: a, amount: "5" })).status, 400);

  // Edit keeps the split mode and weights for the form.
  s = (await asha.call("PUT", `/api/trips/${id}/expenses/${cab.id}`, { description: "Cab", amount: "1300", paidBy: b, split: { mode: "shares", values: { [a]: "1.5", [b]: "1" } } })).data;
  const cab2 = s.entries.find((e) => e.id === cab.id);
  assert.equal(cab2.splitMode, "shares");
  assert.deepEqual(cab2.shares.map((x) => x.weight), [150, 100]);
  assert.deepEqual(cab2.shares.map((x) => x.amount), [78000, 52000]);

  // People in an expense can't be removed; delete the expense first.
  assert.equal((await asha.call("DELETE", `/api/trips/${id}/members/${d}`)).status, 409);
  assert.equal((await asha.call("DELETE", `/api/trips/${id}/members/${a}`)).status, 400, "can't remove yourself");

  // CSV export, with formula injection neutralised.
  await post({ description: "=HYPERLINK(1)", amount: "1", paidBy: a, split: { mode: "equal", members: [a] } });
  const csv = await asha.call("GET", `/api/trips/${id}/export.csv`);
  assert.match(csv.data, /Date,Type,Description,Category,Amount,Paid by,Split,Asha,Ben,Chitra,Dev,Note/);
  assert.match(csv.data, /'=HYPERLINK/);

  assert.ok(s.activity.some((x) => x.actor === "Asha"));
});

test("bill photos: upload, view, size and type limits, private", async () => {
  const asha = await signup("Asha");
  const eve = await signup("Eve");
  const { data } = await asha.call("POST", "/api/trips", { name: "Bills", members: [] });
  let s = (await asha.call("POST", `/api/trips/${data.id}/expenses`, { description: "Lunch", amount: "50", paidBy: (await asha.call("GET", `/api/trips/${data.id}`)).data.me, split: { mode: "equal", members: [] } })).data;
  assert.equal(s.error !== undefined, true, "needs someone in the split");
  const me = (await asha.call("GET", `/api/trips/${data.id}`)).data.me;
  s = (await asha.call("POST", `/api/trips/${data.id}/expenses`, { description: "Lunch", amount: "50", paidBy: me, split: { mode: "equal", members: [me] } })).data;
  const eid = s.entries[0].id;
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const up = await asha.call("POST", `/api/trips/${data.id}/expenses/${eid}/receipts`, jpeg, { "Content-Type": "image/jpeg" });
  assert.equal(up.status, 201);
  const rid = up.data.entries[0].receipts[0];
  const got = await asha.call("GET", `/api/trips/${data.id}/receipts/${rid}`);
  assert.deepEqual([...got.data], [...jpeg]);
  assert.equal((await eve.call("GET", `/api/trips/${data.id}/receipts/${rid}`)).status, 404);
  assert.equal((await asha.call("POST", `/api/trips/${data.id}/expenses/${eid}/receipts`, jpeg, { "Content-Type": "text/html" })).status, 415);
  const big = new Uint8Array(1_700_000);
  assert.equal((await asha.call("POST", `/api/trips/${data.id}/expenses/${eid}/receipts`, big, { "Content-Type": "image/jpeg" })).status, 413);
  s = (await asha.call("DELETE", `/api/trips/${data.id}/receipts/${rid}`)).data;
  assert.deepEqual(s.entries[0].receipts, []);
});

test("security basics: cross-site posts blocked, bad JSON, pages, health", async () => {
  const asha = await signup("Asha");
  const cross = await asha.call("POST", "/api/trips", { name: "x" }, { Origin: "https://evil.example" });
  assert.equal(cross.status, 403);
  const form = await fetch(base + "/api/trips", { method: "POST", headers: { Cookie: asha.cookie, "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{oops" });
  assert.equal(r.status, 400);
  for (const p of ["/", "/login", "/t/anything", "/join/abc"]) {
    const page = await fetch(base + p);
    assert.equal(page.status, 200, p);
    assert.match(await page.text(), /SplitnDutch/);
  }
  assert.equal((await (await fetch(base + "/healthz")).json()).ok, true);
  const login = await fetch(base + "/api/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `c${Date.now()}@example.com`, password: "abcdefgh", name: "C" }) });
  const cookie = login.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
});

test("phone sign-up: Indian numbers in any format, login with phone or email", async () => {
  const c = client();
  const phone = `9${String(Date.now()).slice(-9)}`;
  const r = await c.call("POST", "/api/auth/signup", { phone: `+91 ${phone.slice(0, 5)}-${phone.slice(5)}`, password: "prayer flags", name: "Karma" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.user.phone, `+91${phone}`);
  assert.equal(r.data.user.email, null);
  assert.equal((await client().call("POST", "/api/auth/signup", { phone: `0${phone}`, password: "prayer flags", name: "K2" })).status, 409);
  assert.equal((await client().call("POST", "/api/auth/signup", { phone: "12345", password: "prayer flags", name: "K3" })).status, 400);
  assert.equal((await client().call("POST", "/api/auth/signup", { password: "prayer flags", name: "K4" })).status, 400);
  assert.equal((await client().call("POST", "/api/auth/login", { login: phone, password: "prayer flags" })).status, 200);
  assert.equal((await client().call("POST", "/api/auth/login", { login: phone, password: "wrong one" })).status, 401);
  assert.equal((await client().call("POST", "/api/auth/login", { login: "not a phone", password: "prayer flags" })).status, 401);

  // Add an email later; both then work. Can't remove the last way to log in.
  const email = `karma${Date.now()}@example.com`;
  assert.equal((await c.call("PATCH", "/api/me", { email })).data.user.email, email);
  assert.equal((await client().call("POST", "/api/auth/login", { login: email.toUpperCase(), password: "prayer flags" })).status, 200);
  assert.equal((await c.call("PATCH", "/api/me", { phone: "" })).data.user.phone, null);
  assert.equal((await c.call("PATCH", "/api/me", { phone: "+44 7700 900123" })).data.user.phone, "+447700900123");
});

test("settle up is direct by default; simplify debts is an opt-in trip setting", async () => {
  const asha = await signup("Asha");
  const { id } = (await asha.call("POST", "/api/trips", { name: "Pelling", members: ["Ben", "Cy"] })).data;
  const s0 = (await asha.call("GET", `/api/trips/${id}`)).data;
  const [a, b, c] = ["Asha", "Ben", "Cy"].map((nm) => s0.members.find((m) => m.name === nm).id);
  // Ben owes Asha 100, Cy owes Ben 100: shown as two debts, not "Cy pays Asha".
  await asha.call("POST", `/api/trips/${id}/expenses`, { description: "Cab", amount: "100", paidBy: a, split: { mode: "exact", values: { [b]: "100" } } });
  const s = (await asha.call("POST", `/api/trips/${id}/expenses`, { description: "Tea", amount: "100", paidBy: b, split: { mode: "exact", values: { [c]: "100" } } })).data;
  assert.deepEqual(s.settlements, [
    { from: b, to: a, amount: 10000 },
    { from: c, to: b, amount: 10000 },
  ]);
  assert.equal(s.trip.simplify, false);
  const on = (await asha.call("PATCH", `/api/trips/${id}`, { simplify: true })).data;
  assert.equal(on.trip.simplify, true);
  assert.deepEqual(on.settlements, [{ from: c, to: a, amount: 10000 }]);
  const off = (await asha.call("PATCH", `/api/trips/${id}`, { simplify: false })).data;
  assert.equal(off.settlements.length, 2);
});

test("an entry sent twice from an offline phone is only added once", async () => {
  const asha = await signup("Asha");
  const { id } = (await asha.call("POST", "/api/trips", { name: "Lachung", members: ["Ben"] })).data;
  const s0 = (await asha.call("GET", `/api/trips/${id}`)).data;
  const [a, b] = ["Asha", "Ben"].map((nm) => s0.members.find((m) => m.name === nm).id);
  const exp = { description: "Yak cheese", amount: "200", paidBy: a, split: { mode: "equal", members: [a, b] }, clientId: "offline-1234-abcd" };
  await asha.call("POST", `/api/trips/${id}/expenses`, exp);
  const again = (await asha.call("POST", `/api/trips/${id}/expenses`, exp)).data;
  assert.equal(again.entries.filter((e) => e.description === "Yak cheese").length, 1);
  const pay = { from: b, to: a, amount: "100", clientId: "offline-pay-5678" };
  await asha.call("POST", `/api/trips/${id}/payments`, pay);
  const s = (await asha.call("POST", `/api/trips/${id}/payments`, pay)).data;
  assert.equal(s.entries.filter((e) => e.kind === "payment").length, 1);
  assert.deepEqual(s.settlements, []);
});
