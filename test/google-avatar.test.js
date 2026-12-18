import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.js";

// A fake Google: the token endpoint returns an ID token for whoever `nextProfile` says.
let nextProfile;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
async function fakeFetch(url) {
  if (String(url).startsWith("https://oauth2.googleapis.com/token")) {
    const claims = { aud: "cid", iss: "https://accounts.google.com", exp: Date.now() / 1000 + 600, email_verified: true, ...nextProfile };
    return new Response(JSON.stringify({ id_token: jwt(claims) }), { headers: { "Content-Type": "application/json" } });
  }
  if (String(url).startsWith("https://lh3.googleusercontent.com/")) return new Response(PNG, { headers: { "Content-Type": "image/png" } });
  return new Response("no", { status: 404 });
}

let server, base;
before(async () => {
  ({ server } = createApp({ writesPerMinute: 10_000, authPerMinute: 10_000, google: { clientId: "cid", clientSecret: "secret" }, fetchFn: fakeFetch }));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

const first = (res) => Object.fromEntries(res.headers.getSetCookie().map((c) => c.split(";")[0].split(/=(.*)/s).slice(0, 2)));

/** Runs the whole "Continue with Google" round trip; returns the session cookie and where we landed. */
async function googleLogin(profile, next = "/t/abc") {
  nextProfile = profile;
  const start = await fetch(`${base}/api/auth/google?next=${encodeURIComponent(next)}`, { redirect: "manual" });
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get("location"));
  assert.equal(to.host, "accounts.google.com");
  assert.equal(to.searchParams.get("redirect_uri"), `${base}/api/auth/google/callback`);
  const state = to.searchParams.get("state");
  const oauth = first(start).snd_oauth;
  const back = await fetch(`${base}/api/auth/google/callback?code=abc&state=${state}`, { redirect: "manual", headers: { Cookie: `snd_oauth=${oauth}` } });
  return { status: back.status, location: back.headers.get("location"), session: first(back).snd_session };
}
const me = (session) => fetch(`${base}/api/me`, { headers: { Cookie: `snd_session=${session}` } }).then((r) => r.json());

test("google sign-in: new user, picture, next page, bad state", async () => {
  assert.deepEqual((await fetch(`${base}/api/me`).then((r) => r.json())).config, { google: true, mail: false, push: null });
  const r = await googleLogin({ sub: "g1", email: "Tashi@Gmail.com", name: "Tashi", picture: "https://lh3.googleusercontent.com/a/x=s96-c" });
  assert.equal(r.status, 302);
  assert.equal(r.location, "/t/abc");
  const { user } = await me(r.session);
  assert.equal(user.email, "tashi@gmail.com");
  assert.equal(user.name, "Tashi");
  assert.ok(user.avatar_v > 0, "Google photo saved");
  assert.equal(user.no_password, true);
  const pic = await fetch(`${base}/api/avatars/${user.id}?v=${user.avatar_v}`, { headers: { Cookie: `snd_session=${r.session}` } });
  assert.equal(pic.status, 200);
  assert.deepEqual(new Uint8Array(await pic.arrayBuffer()), PNG);

  // A Google-only account can set a first password without a current one.
  const set = await fetch(`${base}/api/me/password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `snd_session=${r.session}` },
    body: JSON.stringify({ next: "momo and thukpa" }),
  });
  assert.equal(set.status, 200);
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "tashi@gmail.com", password: "momo and thukpa" }) });
  assert.equal(login.status, 200);

  // Same Google account again: same user, not a new one.
  const again = await googleLogin({ sub: "g1", email: "tashi@gmail.com", name: "T" });
  assert.equal((await me(again.session)).user.id, user.id);

  // Forged or missing state goes back to login with an error, no session.
  const forged = await fetch(`${base}/api/auth/google/callback?code=abc&state=evil`, { redirect: "manual", headers: { Cookie: "snd_oauth=good./" } });
  assert.equal(forged.status, 302);
  assert.match(forged.headers.get("location"), /^\/login\?error=/);
  assert.equal(first(forged).snd_session, undefined);

  // An off-site `next` is ignored.
  const offsite = await googleLogin({ sub: "g2", email: "pema@gmail.com", name: "Pema" }, "//evil.example");
  assert.equal(offsite.location, "/");
});

test("google sign-in takes over an unverified password account with the same email", async () => {
  const signup = await fetch(`${base}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "dorjee@gmail.com", password: "squatter pass", name: "Dorjee" }),
  });
  const oldSession = first(signup).snd_session;
  const r = await googleLogin({ sub: "g3", email: "dorjee@gmail.com", name: "Dorjee" });
  assert.equal((await me(r.session)).user.email, "dorjee@gmail.com");
  assert.equal((await me(oldSession)).user, null, "old sessions signed out");
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "dorjee@gmail.com", password: "squatter pass" }) });
  assert.equal(login.status, 401, "old password no longer works");
});

test("profile pictures: upload, who can see them, remove", async () => {
  const a = await googleLogin({ sub: "g10", email: "a@gmail.com", name: "A" });
  const b = await googleLogin({ sub: "g11", email: "b@gmail.com", name: "B" });
  const hdr = (s, extra = {}) => ({ Cookie: `snd_session=${s}`, ...extra });
  const up = await fetch(`${base}/api/me/avatar`, { method: "POST", headers: hdr(a.session, { "Content-Type": "image/png" }), body: PNG });
  assert.equal(up.status, 200);
  const aUser = (await up.json()).user;
  assert.ok(aUser.avatar_v > 0);
  assert.equal((await fetch(`${base}/api/me/avatar`, { method: "POST", headers: hdr(a.session, { "Content-Type": "text/plain" }), body: "hi" })).status, 415);
  assert.equal((await fetch(`${base}/api/me/avatar`, { method: "POST", headers: hdr(a.session, { "Content-Type": "image/png" }), body: new Uint8Array(400_000) })).status, 413);

  // B doesn't share a trip with A yet, so can't see the picture.
  assert.equal((await fetch(`${base}/api/avatars/${aUser.id}`, { headers: hdr(b.session) })).status, 404);
  assert.equal((await fetch(`${base}/api/avatars/${aUser.id}`)).status, 401);

  const trip = await fetch(`${base}/api/trips`, { method: "POST", headers: hdr(a.session, { "Content-Type": "application/json" }), body: JSON.stringify({ name: "Gangtok" }) }).then((r) => r.json());
  const tid = trip.id;
  const { invite } = (await fetch(`${base}/api/trips/${tid}`, { headers: hdr(a.session) }).then((r) => r.json())).trip;
  const join = await fetch(`${base}/api/join/${invite}`, { method: "POST", headers: hdr(b.session, { "Content-Type": "application/json" }), body: JSON.stringify({ name: "B" }) });
  assert.equal(join.status, 200, await join.clone().text());
  assert.equal((await fetch(`${base}/api/avatars/${aUser.id}`, { headers: hdr(b.session) })).status, 200);
  const state = await fetch(`${base}/api/trips/${tid}`, { headers: hdr(b.session) }).then((r) => r.json());
  const memberA = state.members.find((m) => m.name === "A");
  assert.equal(memberA.avatar, `/api/avatars/${aUser.id}?v=${aUser.avatar_v}`);
  assert.equal(state.members.find((m) => m.name === "B").avatar, null);

  const del = await fetch(`${base}/api/me/avatar`, { method: "DELETE", headers: hdr(a.session) });
  assert.equal((await del.json()).user.avatar_v, 0);
  assert.equal((await fetch(`${base}/api/avatars/${aUser.id}`, { headers: hdr(b.session) })).status, 404);
});
