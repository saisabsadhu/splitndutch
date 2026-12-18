import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";
import { generateVapidKeys, vapidHeader, allowedEndpoint } from "../src/push.js";

const pushes = [];
let server, base, keys;
before(async () => {
  keys = await generateVapidKeys();
  const fetchFn = async (url, init) => {
    pushes.push({ url, auth: init.headers.Authorization });
    return new Response(null, { status: url.includes("gone") ? 410 : 201 });
  };
  ({ server } = createApp({ writesPerMinute: 10_000, authPerMinute: 10_000, push: { ...keys, subject: "https://example.com", fetchFn } }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

function client() {
  let cookie = "";
  return async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body && JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
}
let n = 0;
async function person(name) {
  const c = client();
  const r = await c("POST", "/api/auth/signup", { phone: `98765${String(Date.now()).slice(-4)}${n++}`.slice(0, 10), password: "password1", name });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return c;
}
const waitFor = async (fn) => {
  for (let i = 0; i < 40; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
};

test("people in an expense or payment get notified; others and the author don't", async () => {
  const asha = await person("Asha");
  const ben = await person("Ben");
  const cy = await person("Cy");
  const { id } = (await asha("POST", "/api/trips", { name: "Gangtok" })).data;
  const { invite } = (await asha("GET", `/api/trips/${id}`)).data.trip;
  for (const c of [ben, cy]) assert.equal((await c("POST", `/api/join/${invite}`, {})).status, 200);
  const s = (await asha("GET", `/api/trips/${id}`)).data;
  const [a, b, c] = ["Asha", "Ben", "Cy"].map((nm) => s.members.find((m) => m.name === nm).id);

  // Ben turns on phone notifications.
  assert.deepEqual((await ben("GET", "/api/me")).data.config.push, keys.publicKey);
  assert.equal((await ben("POST", "/api/push/subscribe", { endpoint: "https://evil.example.com/x" })).status, 400);
  assert.equal((await ben("POST", "/api/push/subscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/ben1" })).status, 200);

  // Asha adds dinner for Asha + Ben only.
  const r = await asha("POST", `/api/trips/${id}/expenses`, { description: "Momos", amount: "600", paidBy: a, split: { mode: "equal", members: [a, b] } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const benN = (await ben("GET", "/api/notifications")).data;
  assert.equal(benN.unread, 1);
  assert.equal(benN.items[0].text, "Asha added “Momos” ₹600 in Gangtok · your share ₹300");
  assert.equal(benN.items[0].trip_id, id);
  assert.equal((await cy("GET", "/api/notifications")).data.unread, 0, "Cy wasn't part of it");
  assert.equal((await asha("GET", "/api/notifications")).data.unread, 0, "the author isn't notified");
  await waitFor(() => pushes.some((p) => p.url.endsWith("/ben1")));
  assert.match(pushes[0].auth, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);

  // Edit: move it from Ben to Cy. Both hear about it.
  const entry = r.data.entries[0].id;
  await asha("PUT", `/api/trips/${id}/expenses/${entry}`, { description: "Momos", amount: "600", paidBy: a, split: { mode: "equal", members: [a, c] } });
  assert.match((await ben("GET", "/api/notifications")).data.items[0].text, /took you out of “Momos”/);
  assert.match((await cy("GET", "/api/notifications")).data.items[0].text, /edited “Momos” in Gangtok, now ₹600 · your share ₹300/);

  // Payment Cy -> Asha, recorded by Cy: Asha hears.
  await cy("POST", `/api/trips/${id}/payments`, { from: c, to: a, amount: "300" });
  assert.equal((await asha("GET", "/api/notifications")).data.items[0].text, "💸 Cy paid you ₹300 (Gangtok)");

  // Reading clears the badge.
  assert.equal((await ben("POST", "/api/notifications/read", {})).status, 200);
  assert.equal((await ben("GET", "/api/notifications")).data.unread, 0);

  // Delete tells whoever was in it.
  await asha("DELETE", `/api/trips/${id}/expenses/${entry}`);
  assert.match((await cy("GET", "/api/notifications")).data.items[0].text, /^Asha deleted “Momos” ₹600 in Gangtok$/);

  // A notification about someone else's trip is never visible to an outsider.
  const eve = await person("Eve");
  assert.equal((await eve("GET", "/api/notifications")).data.items.length, 0);
});

test("VAPID signature verifies with the public key; only real push services are allowed", async () => {
  const k = await generateVapidKeys();
  const header = await vapidHeader("https://fcm.googleapis.com/fcm/send/x", { ...k, subject: "https://example.com" });
  const [, jwt] = header.match(/t=([^,]+)/);
  const [h, p, sig] = jwt.split(".");
  const un = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (ch) => ch.charCodeAt(0));
  const pub = await crypto.subtle.importKey("raw", un(k.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, un(sig), new TextEncoder().encode(`${h}.${p}`)));
  assert.equal(JSON.parse(new TextDecoder().decode(un(p))).aud, "https://fcm.googleapis.com");
  assert.ok(allowedEndpoint("https://web.push.apple.com/abc"));
  assert.ok(allowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc"));
  assert.ok(!allowedEndpoint("http://fcm.googleapis.com/x"));
  assert.ok(!allowedEndpoint("https://fcm.googleapis.com.evil.com/x"));
});
