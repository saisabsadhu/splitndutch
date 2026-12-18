// The HTTP API, shared by the Node server and the Cloudflare Worker.
import { HttpError, cleanEmail, cleanPhone, RECEIPT_TYPES } from "./store.js";
import { parseAmount, parseWeight } from "./money.js";
import { hashPassword, verifyPassword, randomToken, sha256, parseCookies, sessionCookie, clearCookie, SESSION_COOKIE, SESSION_DAYS } from "./auth.js";
import { log, errorFields } from "./log.js";
import { authUrl, exchangeCode, fetchPicture, OAUTH_COOKIE } from "./google.js";
import { allowedEndpoint } from "./push.js";

export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(self), geolocation=(), microphone=()",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

const GOOGLE_ONLY = "google-only";

const welcomeMail = (name, origin) => ({
  subject: "Welcome to SplitnDutch 🏔️",
  body: `Hi ${name},

Thanks for joining SplitnDutch! Add your trip, invite friends with one link, and settle up by UPI at the end.

One quick thing: add your UPI ID so friends can pay you back in one tap. Their UPI app opens with your ID and the amount already filled in.
Add it here: ${origin}/account

Happy travels,
SplitnDutch
${origin}`,
});

/** Compares secrets without leaking how much matched (hashes first, so lengths don't matter). */
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}
export const MAX_JSON = 64 * 1024;
export const MAX_UPLOAD = 1_600_000;

/** Fixed-window limiter per key, so one bad actor can't flood the free tier. */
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
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

const isBlank = (v) => v === "" || v == null || /^[\s0.,₹]*$/.test(String(v)) && !/[1-9]/.test(String(v));

function money(v, label) {
  const m = parseAmount(v);
  if (m == null) throw new HttpError(400, `${label} must be a number above 0, like 450 or 99.50`);
  return m;
}

/** Turns the rupee strings the page sends into integer paise / hundredths. */
function normaliseExpense(body) {
  const out = { ...body, amount: money(body.amount, "Amount") };
  if (Array.isArray(body.payers)) {
    out.payers = body.payers
      .filter((p) => !isBlank(p?.amount))
      .map((p) => ({ memberId: p.memberId, amount: money(p.amount, "Each paid amount") }));
  }
  const mode = body.split?.mode;
  if (mode === "exact" || mode === "percent" || mode === "shares") {
    const values = {};
    for (const [id, v] of Object.entries(body.split.values ?? {})) {
      if (isBlank(v)) continue;
      const n = mode === "exact" ? parseAmount(v) : parseWeight(v);
      if (n == null) throw new HttpError(400, mode === "exact" ? "Split amounts must be numbers, like 250 or 99.50" : mode === "percent" ? "Percentages must be numbers, like 25 or 12.5" : "Shares must be numbers, like 1 or 2");
      values[id] = n;
    }
    out.split = { mode, values };
  }
  return out;
}

function csv(state) {
  const name = new Map(state.members.map((m) => [m.id, m.name]));
  const esc = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // keep spreadsheet apps from running formulas
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const r = (m) => (m / 100).toFixed(2);
  const head = ["Date", "Type", "Description", "Category", "Amount", "Paid by", "Split", ...state.members.map((m) => m.name), "Note"];
  const rows = state.entries.map((e) => {
    const per = new Map(e.shares.map((s) => [s.memberId, s.amount]));
    const paid = e.payers.map((p) => (e.payers.length > 1 ? `${name.get(p.memberId)} ${r(p.amount)}` : name.get(p.memberId))).join("; ");
    return [e.date, e.kind, e.description, e.category, r(e.amount), paid, e.splitMode, ...state.members.map((m) => r(per.get(m.id) ?? 0)), e.note ?? ""];
  });
  return [head, ...rows].map((row) => row.map(esc).join(",")).join("\n") + "\n";
}

/**
 * Returns handle(req) -> response, where
 *   req = { method, path, ip, header(name), readBody(), readBytes(), secure, ctx }
 *   response = { status, data, cookies? } for JSON, or { status, body, headers } for files.
 * Throws HttpError for anything the user should see.
 */
export function createApi(store, { writesPerMinute = 120, authPerMinute = 20, google = {}, fetchFn = fetch, adminToken = "", mailOn = false, pushKey = "" } = {}) {
  const googleOn = Boolean(google.clientId && google.clientSecret);
  const allowWrite = rateLimiter({ perMinute: writesPerMinute });
  const allowAuth = rateLimiter({ perMinute: authPerMinute });

  async function currentSession(header) {
    const token = parseCookies(header("cookie"))[SESSION_COOKIE];
    if (!token) return { user: null, hash: null };
    const hash = await sha256(token);
    return { user: store.sessionUser(hash), hash };
  }

  async function startSession(userId, secure) {
    const token = randomToken();
    store.createSession(userId, await sha256(token), SESSION_DAYS);
    return sessionCookie(token, { secure });
  }

  return async function handle({ method, path, ip, header, readBody, readBytes, secure, ctx, query = new URLSearchParams() }) {
    const parts = path.split("/").filter(Boolean).slice(1); // drop "api"
    const [root, a, b, c, d] = parts;
    const isWrite = method !== "GET" && method !== "HEAD";

    if (isWrite) {
      // Cookies + SameSite=Lax already block most cross-site posts; also insist on our own origin.
      const origin = header("origin");
      if (origin && new URL(origin).host !== header("host")) throw new HttpError(403, "Cross-site request blocked");
      const type = header("content-type") ?? "";
      const upload = (b === "expenses" && d === "receipts") || (root === "me" && a === "avatar");
      if (!upload && method !== "DELETE" && !type.startsWith("application/json")) throw new HttpError(415, "Send JSON");
      if (!allowWrite(ip)) throw new HttpError(429, "Too many changes, slow down a little");
    }

    // ----- accounts -----
    const origin = `${secure ? "https" : "http"}://${header("host")}`;
    const redirect = (to, cookies = []) => ({ status: 302, body: "", headers: { Location: to, "Cache-Control": "no-store" }, cookies });

    // ----- Google sign-in -----
    // ----- owner-only: list of sign-ups. Needs the ADMIN_TOKEN secret as a Bearer token. -----
    if (root === "admin") {
      if (!allowAuth(ip)) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
      const given = (header("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!adminToken || adminToken.length < 24 || !(await sameSecret(given, adminToken))) throw new HttpError(404, "Not found");
      // Queues the welcome email for everyone with an email who hasn't had it. ?send=1 to really queue; otherwise a dry run.
      if (a === "welcome" && method === "POST") {
        const list = store.unwelcomed();
        if (query.get("send") === "1") {
          if (!mailOn) throw new HttpError(409, "Email isn't set up");
          for (const u of list) {
            if (store.queueMail({ to: u.email, kind: "welcome", ...welcomeMail(u.name, origin) })) store.markWelcomed(u.id);
          }
          log.info("admin queued welcome emails", { count: list.length });
        }
        return { status: 200, data: { queued: query.get("send") === "1", recipients: list.map((u) => ({ name: u.name, email: u.email })), preview: welcomeMail("<name>", origin) } };
      }
      // Owner fix-ups: rename someone (their account and their name on every trip).
      if (a === "users" && b && method === "PATCH") {
        const target = store.user(Number(b));
        if (!target) throw new HttpError(404, "No such user");
        const body = await readBody();
        const updated = store.updateProfile(target.id, { name: body.name });
        log.info("admin renamed user", { userId: target.id });
        return { status: 200, data: { user: updated } };
      }
      if (a === "users" && method === "GET") {
        log.info("admin listed users", { ip });
        return { status: 200, data: { users: store.adminUsers() } };
      }
      throw new HttpError(404, "Not found");
    }

    if (root === "auth" && a === "google" && method === "GET") {
      if (!googleOn) throw new HttpError(404, "Google sign-in isn't set up");
      const oauthCookie = (v, age) => `${OAUTH_COOKIE}=${v}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
      if (!b) {
        if (!allowAuth(ip)) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
        const state = randomToken(18);
        const next = String(query.get("next") ?? "/");
        const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/";
        return redirect(authUrl({ clientId: google.clientId, origin, state }), [oauthCookie(`${state}.${encodeURIComponent(safeNext)}`, 600)]);
      }
      if (b === "callback") {
        const saved = parseCookies(header("cookie"))[OAUTH_COOKIE] ?? "";
        const dot = saved.indexOf(".");
        const state = saved.slice(0, dot);
        const next = decodeURIComponent(saved.slice(dot + 1) || "/");
        const fail = (msg) => redirect(`/login?error=${encodeURIComponent(msg)}`, [oauthCookie("", 0)]);
        if (query.get("error")) return fail("Google sign-in was cancelled");
        if (!state || dot < 1 || query.get("state") !== state) return fail("Google sign-in expired. Please try again.");
        try {
          const profile = await exchangeCode({ code: String(query.get("code") ?? ""), clientId: google.clientId, clientSecret: google.clientSecret, origin, fetchFn });
          const { id, created } = store.googleUser({ ...profile, pass: GOOGLE_ONLY });
          if (profile.picture && !store.user(id).avatar_v) {
            const pic = await fetchPicture(profile.picture, fetchFn);
            if (pic) store.setAvatar(id, pic);
          }
          log.info(created ? "user signed up with google" : "user logged in with google", { userId: id });
          return redirect(next.startsWith("/") && !next.startsWith("//") ? next : "/", [oauthCookie("", 0), await startSession(id, secure)]);
        } catch (err) {
          log.warn("google sign-in failed", errorFields(err));
          return fail(err.message);
        }
      }
    }

    if (root === "auth") {
      if (!isWrite) throw new HttpError(405, "Method not allowed");
      if (!allowAuth(ip)) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
      const body = await readBody();
      if (a === "signup") {
        const phone = cleanPhone(body.phone);
        const email = body.email ? cleanEmail(body.email) : null;
        if (!phone && !email) throw new HttpError(400, "Enter your mobile number");
        const password = String(body.password ?? "");
        if (password.length < 8) throw new HttpError(400, "Use a password with at least 8 characters");
        if (password.length > 200) throw new HttpError(400, "That password is too long");
        const id = store.createUser({ email, phone, name: body.name, pass: await hashPassword(password) });
        log.info("user signed up", { userId: id });
        // No automatic welcome email: addresses aren't verified, and mail goes out from the owner's Gmail.
        // The in-app card does the welcoming; the owner can send welcome emails from /api/admin/welcome.
        return { status: 201, data: { user: store.user(id) }, cookies: [await startSession(id, secure)] };
      }
      if (a === "login") {
        // One box takes either a mobile number or an email.
        const id = String(body.login ?? body.email ?? body.phone ?? "").trim().toLowerCase();
        let row = null;
        if (id.includes("@")) row = store.userByEmail(id);
        else if (id) {
          try {
            row = store.userByPhone(cleanPhone(id));
          } catch {
            row = null;
          }
        }
        const ok = await verifyPassword(String(body.password ?? ""), row?.pass ?? "pbkdf2$1$AAAA$AAAA");
        if (!row || !ok) {
          log.warn("login failed", { ip });
          throw new HttpError(401, "That number or email and password don't match. Check them and try again.");
        }
        return { status: 200, data: { user: store.user(row.id) }, cookies: [await startSession(row.id, secure)] };
      }
      if (a === "forgot") {
        // Same answer whether or not the account exists, so this can't be used to find accounts.
        const answer = { status: 200, data: { ok: true, message: "If that email has an account, a reset link is on its way. Check your inbox (and spam) in a minute." } };
        if (!mailOn) throw new HttpError(503, "Password reset by email isn't switched on yet. Ask the trip creator for help.");
        const email = String(body.email ?? "").trim().toLowerCase();
        if (!email.includes("@")) throw new HttpError(400, "Enter the email on your account. Accounts made with only a phone number can't reset by email; add an email in Account first.");
        const row = store.userByEmail(email);
        if (!row) return answer;
        const token = randomToken(24);
        if (!store.createReset(row.id, await sha256(token))) return answer;
        store.queueMail({
          to: email,
          kind: "reset",
          subject: "Reset your SplitnDutch password",
          body: `Hi ${row.name},

Someone (hopefully you) asked to reset your SplitnDutch password. Open this link within 30 minutes to choose a new one:

${origin}/reset?t=${token}

If you didn't ask for this, ignore this email; your password stays the same.

SplitnDutch`,
        });
        log.info("password reset requested", { userId: row.id });
        return answer;
      }
      if (a === "reset") {
        const password = String(body.password ?? "");
        if (password.length < 8 || password.length > 200) throw new HttpError(400, "Use a password with at least 8 characters");
        const userId = store.takeReset(await sha256(String(body.token ?? "")));
        if (!userId) throw new HttpError(400, "This reset link has expired or was already used. Ask for a new one.");
        store.setPassword(userId, await hashPassword(password), null); // logs out every device
        log.info("password reset", { userId });
        return { status: 200, data: { user: store.user(userId) }, cookies: [await startSession(userId, secure)] };
      }
      if (a === "logout") {
        const { hash } = await currentSession(header);
        if (hash) store.deleteSession(hash);
        return { status: 200, data: { ok: true }, cookies: [clearCookie({ secure })] };
      }
      throw new HttpError(404, "Not found");
    }

    const { user, hash } = await currentSession(header);
    if (root === "me" && !a && method === "GET") {
      return { status: 200, data: { user, trips: user ? store.myTrips(user) : [], config: { google: googleOn, mail: mailOn, push: pushKey || null } } };
    }
    if (!user) throw new HttpError(401, "Please log in");
    ctx.user = user.id;

    if (root === "me") {
      if (!a && method === "PATCH") {
        const body = await readBody();
        return { status: 200, data: { user: store.updateProfile(user.id, body) } };
      }
      if (a === "avatar" && method === "POST") {
        const mime = (header("content-type") ?? "").split(";")[0].trim();
        return { status: 200, data: { user: store.setAvatar(user.id, { mime, data: await readBytes() }) } };
      }
      if (a === "avatar" && method === "DELETE") return { status: 200, data: { user: store.clearAvatar(user.id) } };
      if (a === "password" && method === "POST") {
        const body = await readBody();
        const stored = store.passHash(user.id);
        const googleOnly = stored === GOOGLE_ONLY; // signed up with Google: may set a first password
        if (!googleOnly && !(await verifyPassword(String(body.current ?? ""), stored))) throw new HttpError(400, "Current password is wrong");
        const next = String(body.next ?? "");
        if (next.length < 8 || next.length > 200) throw new HttpError(400, "Use a new password with at least 8 characters");
        store.setPassword(user.id, await hashPassword(next), hash);
        return { status: 200, data: { ok: true } };
      }
      throw new HttpError(404, "Not found");
    }

    if (root === "notifications") {
      if (!a && method === "GET") return { status: 200, data: store.notifications(user) };
      if (a === "read" && method === "POST") {
        store.markNotificationsRead(user);
        return { status: 200, data: { ok: true } };
      }
      throw new HttpError(404, "Not found");
    }

    if (root === "push" && method === "POST") {
      const body = await readBody();
      const endpoint = String(body.endpoint ?? "");
      if (!allowedEndpoint(endpoint) || endpoint.length > 1000) throw new HttpError(400, "This browser's notification service isn't supported");
      if (a === "subscribe") {
        if (!pushKey) throw new HttpError(503, "Phone notifications aren't switched on yet");
        store.addPushSub(user, endpoint);
        log.info("push subscribed", { host: new URL(endpoint).hostname });
        return { status: 200, data: { ok: true } };
      }
      if (a === "unsubscribe") {
        store.removePushSub(endpoint);
        return { status: 200, data: { ok: true } };
      }
      throw new HttpError(404, "Not found");
    }

    if (root === "avatars" && a && method === "GET") {
      const pic = store.avatar(Number(a), user);
      return { status: 200, body: pic.data, headers: { "Content-Type": pic.mime, "Cache-Control": "private, max-age=31536000, immutable" } };
    }

    if (root === "join" && a) {
      if (method === "GET") return { status: 200, data: store.joinInfo(a, user) };
      if (method === "POST") {
        const body = await readBody();
        const id = store.join(a, user, body);
        ctx.trip = id.slice(0, 6);
        return { status: 200, data: { id } };
      }
    }

    if (root !== "trips") throw new HttpError(404, "Not found");

    if (!a) {
      if (method === "POST") {
        const body = await readBody();
        const id = store.createTrip(user, body);
        ctx.trip = id.slice(0, 6);
        log.info("trip created", { trip: ctx.trip, members: Array.isArray(body.members) ? body.members.length + 1 : 1 });
        return { status: 201, data: { id } };
      }
      if (method === "GET") return { status: 200, data: { trips: store.myTrips(user) } };
      throw new HttpError(405, "Method not allowed");
    }

    const tripId = a;
    ctx.trip = tripId.slice(0, 6);
    const done = (status = 200) => ({ status, data: store.state(tripId, user) });
    const num = (v) => (v && /^\d+$/.test(v) ? Number(v) : NaN);

    if (!b) {
      if (method === "GET") return done();
      if (method === "PATCH") return store.updateTrip(tripId, user, await readBody()), done();
      if (method === "DELETE") {
        store.deleteTrip(tripId, user);
        log.info("trip deleted", { trip: ctx.trip });
        return { status: 200, data: { ok: true } };
      }
    }
    if (b === "invite" && method === "POST") return store.rotateInvite(tripId, user), done();
    if (b === "export.csv" && method === "GET") {
      const state = store.state(tripId, user);
      return {
        status: 200,
        body: "\ufeff" + csv(state),
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${state.trip.name.replace(/[^\w-]+/g, "_") || "trip"}.csv"`,
          "Cache-Control": "no-store",
        },
      };
    }
    if (b === "members") {
      if (method === "POST" && !c) return store.addMember(tripId, user, await readBody()), done(201);
      if (method === "PATCH" && c) return store.updateMember(tripId, num(c), user, await readBody()), done();
      if (method === "DELETE" && c) return store.removeMember(tripId, num(c), user), done();
    }
    if (b === "expenses") {
      if (method === "POST" && !c) return store.addExpense(tripId, user, normaliseExpense(await readBody())), done(201);
      if (method === "PUT" && c && !d) return store.updateExpense(tripId, num(c), user, normaliseExpense(await readBody())), done();
      if (method === "DELETE" && c && !d) return store.deleteEntry(tripId, num(c), user), done();
      if (method === "POST" && c && d === "receipts") {
        const mime = (header("content-type") ?? "").split(";")[0].trim();
        if (!RECEIPT_TYPES.includes(mime)) throw new HttpError(415, "Attach a JPG, PNG or WebP photo");
        const bytes = await readBytes();
        store.addReceipt(tripId, num(c), user, { mime, data: bytes });
        return done(201);
      }
    }
    if (b === "receipts" && c) {
      if (method === "GET") {
        const r = store.receipt(tripId, num(c), user);
        return { status: 200, body: r.data, headers: { "Content-Type": r.mime, "Cache-Control": "private, max-age=86400, immutable" } };
      }
      if (method === "DELETE") return store.deleteReceipt(tripId, num(c), user), done();
    }
    if (b === "payments") {
      if (method === "POST" && !c) {
        const body = await readBody();
        return store.addPayment(tripId, user, { ...body, amount: money(body.amount, "Amount") }), done(201);
      }
      if (method === "DELETE" && c) return store.deleteEntry(tripId, num(c), user), done();
    }
    throw new HttpError(405, "Method not allowed");
  };
}

/** One access-log line per request. */
export function logRequest({ method, path, status, ms, ctx }) {
  const fields = {
    reqId: ctx.id,
    method,
    path: path.replace(/^(\/(?:api\/trips|api\/join|t|join)\/)[^/]+/, "$1:id"),
    status,
    ms,
    trip: ctx.trip,
    user: ctx.user,
  };
  if (status >= 500) log.error("request", fields);
  else if (status >= 400) log.warn("request", { ...fields, reason: ctx.reason });
  else log.info("request", fields);
}
