import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";

const TOKEN = "a".repeat(20) + "-owner-token-1234";
let server, base;
before(async () => {
  ({ server } = createApp({ writesPerMinute: 10_000, authPerMinute: 10_000, adminToken: TOKEN }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test("admin user list needs the owner token, and hides placeholder emails", async () => {
  const res = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone: "9876501234", password: "password1", name: "Pema" }),
  });
  assert.equal(res.status, 201);
  assert.equal((await fetch(`${base}/api/admin/users`)).status, 404);
  assert.equal((await fetch(`${base}/api/admin/users`, { headers: { Authorization: "Bearer wrong" } })).status, 404);
  // A signed-in user without the token gets nothing either.
  const cookie = res.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(`${base}/api/admin/users`, { headers: { Cookie: cookie } })).status, 404);

  const ok = await fetch(`${base}/api/admin/users`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.status, 200);
  const { users } = await ok.json();
  assert.equal(users.length, 1);
  assert.equal(users[0].name, "Pema");
  assert.equal(users[0].phone, "+919876501234");
  assert.equal(users[0].email, null);
  assert.equal(users[0].has_upi, false);
  assert.equal(users[0].trips, 0);
});

test("admin list is off when no token is configured", async () => {
  const { server: s2 } = createApp({ adminToken: "" });
  await new Promise((r) => s2.listen(0, r));
  const r = await fetch(`http://127.0.0.1:${s2.address().port}/api/admin/users`, { headers: { Authorization: "Bearer " } });
  assert.equal(r.status, 404);
  s2.close();
});

test("admin can rename a user everywhere", async () => {
  const signup = await fetch(`${base}/api/auth/signup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: "9876505555", password: "password1", name: "Rahul" }) });
  const cookie = signup.headers.get("set-cookie").split(";")[0];
  const { user } = await signup.json();
  const trip = await fetch(`${base}/api/trips`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ name: "Goa" }) }).then((r) => r.json());
  const r = await fetch(`${base}/api/admin/users/${user.id}`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ name: "Rohit" }) });
  assert.equal(r.status, 200);
  assert.equal((await fetch(`${base}/api/me`, { headers: { Cookie: cookie } }).then((x) => x.json())).user.name, "Rohit");
  const st = await fetch(`${base}/api/trips/${trip.id}`, { headers: { Cookie: cookie } }).then((x) => x.json());
  assert.ok(st.members.some((m) => m.name === "Rohit") && !st.members.some((m) => m.name === "Rahul"));
  assert.equal((await fetch(`${base}/api/admin/users/${user.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404);
});
