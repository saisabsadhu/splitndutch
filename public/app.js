// SplitnDutch front end: plain JS, no framework, no build step.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const app = $("#app");
const dlg = $("#dlg");

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "THB", "SGD", "IDR", "NPR", "LKR", "VND", "MYR", "JPY", "AUD", "BTN"];
const CATEGORIES = {
  food: ["🍽️", "Food"],
  stay: ["🏨", "Stay"],
  travel: ["🚕", "Travel"],
  fun: ["🎉", "Activities"],
  drinks: ["🍻", "Drinks"],
  shopping: ["🛍️", "Shopping"],
  fuel: ["⛽", "Fuel"],
  groceries: ["🛒", "Groceries"],
  tickets: ["🎟️", "Tickets"],
  other: ["🧾", "Other"],
};
// Guessed from the description as you type. Order matters: the first match wins.
const GUESS = [
  [/petrol|diesel|fuel|cng|\bev charg|charging/i, "fuel"],
  [/beer|wine|\bbar\b|pub|drinks?\b|alcohol|vodka|whisky|whiskey|rum\b|shots|chhaang|chang\b|tongba|liquor|theka|hookah/i, "drinks"],
  [/hotel|hostel|\bstay|room\b|rooms|airbnb|homestay|home stay|villa|resort|camp|tent|oyo|lodge|guest ?house|dorm|check.?in|zostel|booking\.com|mmt|makemytrip/i, "stay"],
  [/permit|\bilp\b|rap\b|\bpap\b|entry|ticket|museum|monastery|gompa|fort\b|ropeway|cable car|\bzoo\b|park fee|nathu ?la|tsomgo|changu|gurudongmar|yumthang|zero point|pass\b|toll plaza/i, "tickets"],
  [/cab|taxi|uber|ola\b|rapido|\bbus\b|train|irctc|flight|indigo|vistara|air ?india|spicejet|airport|\bauto\b|metro|scooty|scooter|bike|ferry|toll|parking|car\b|jeep|sumo|innova|shared|driver|bagdogra|njp|siliguri|transfer|fare/i, "travel"],
  [/dinner|lunch|breakfast|brunch|food|meal|swiggy|zomato|cafe|café|restaurant|dhaba|thali|pizza|burger|biryani|snack|chai|\btea\b|coffee|maggi|momo|thukpa|thenthuk|sha ?phaley|phagshapa|gundruk|sel roti|chowmein|noodles|dumpling|paratha|dosa|idli|bakery|dessert|ice ?cream|sweets|juice|dal|rice/i, "food"],
  [/grocer|supermarket|dmart|blinkit|zepto|instamart|bigbasket|water bottle|bisleri|\bwater\b|fruits|vegetables|kirana|provision|chips|biscuits/i, "groceries"],
  [/trek|rafting|paragliding|scuba|diving|safari|yak ride|yak|party|club|game|activity|tour\b|guide|boat|spa|massage|show|concert|movie|cinema|zipline|camping gear|rent/i, "fun"],
  [/shop|market|mall|souvenir|gift|clothes|shawl|jacket|thangka|prayer flag|handicraft|amazon|flipkart|myntra|shoes|sim card|recharge/i, "shopping"],
];
const MAX_AMOUNT = 10_00_00_000; // ₹10 crore, in rupees

let me = null; // signed-in user
let myTrips = [];
let state = null; // open trip
let tab = "expenses";
let pollTimer = null;

// ---------- helpers ----------

function money(minor, currency = state?.trip.currency ?? "INR") {
  const v = minor / 100;
  const frac = minor % 100 ? 2 : 0;
  let out;
  try {
    out = new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: frac, minimumFractionDigits: frac }).format(Math.abs(v));
  } catch {
    out = `${currency} ${Math.abs(v).toFixed(2)}`;
  }
  return (v < 0 ? "−" : "") + out;
}
const plain = (minor) => (minor / 100).toFixed(2).replace(/\.00$/, "");
const hundredths = (v) => (v / 100).toFixed(2).replace(/\.?0+$/, "");

/** "1,250.5" -> 125050 paise; NaN when it isn't a valid amount. */
function toMinor(text) {
  const s = String(text ?? "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(Number(s) * 100);
}
const toWeight = toMinor; // percents and shares use the same hundredths format

/** Keeps a text field to digits and one dot with up to 2 decimals. */
function numberOnly(input) {
  input.addEventListener("input", () => {
    const maxWhole = Number(input.dataset.num) || 8;
    let v = input.value.replace(/[^\d.]/g, "");
    const dot = v.indexOf(".");
    if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, "").slice(0, 2);
    const [w, f] = v.split(".");
    v = w.replace(/^0+(?=\d)/, "").slice(0, maxWhole) + (f !== undefined ? "." + f : "");
    if (v !== input.value) {
      input.value = v;
      input.classList.add("shake");
      setTimeout(() => input.classList.remove("shake"), 250);
    }
  });
  input.addEventListener("keydown", (e) => {
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !/[\d.]/.test(e.key)) e.preventDefault();
  });
}
const wireNumbers = (root) => $$("input[data-num]", root).forEach(numberOnly);

/** Adds a Show/Hide button to every password box inside root. */
function wirePasswords(root = document) {
  $$("input[type=password]:not([data-eye])", root).forEach((input) => {
    input.dataset.eye = "1";
    const wrap = document.createElement("span");
    wrap.className = "pw";
    input.replaceWith(wrap);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "eye";
    btn.textContent = "Show";
    btn.setAttribute("aria-label", "Show password");
    btn.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.textContent = show ? "Hide" : "Show";
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      input.focus();
    });
    wrap.append(input, btn);
  });
}

function toast(msg, bad = false) {
  const t = $("#toast");
  // A modal dialog covers everything else, so show the toast inside it when one is open.
  const host = dlg.open ? dlg : document.body;
  if (t.parentElement !== host) host.appendChild(t);
  t.innerHTML = `<span class="ti" aria-hidden="true">${bad ? "!" : "✓"}</span><span>${esc(friendly(msg))}</span>`;
  t.className = "show" + (bad ? " bad" : "");
  t.onclick = () => (t.className = "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ""), bad ? 5000 : 2400);
}

/** Turns technical leftovers into plain words. */
function friendly(msg) {
  const m = String(msg ?? "");
  if (/^Error \d+$/.test(m) || /failed to fetch|networkerror|load failed/i.test(m)) return "Couldn't reach SplitnDutch. Check your internet and try again.";
  if (/^Something went wrong/.test(m)) return "Something went wrong on our side. Please try again in a moment.";
  return m;
}

/** Shows an error under a form, and marks the field it's about. */
function formError(form, msg, field) {
  const box = $(".err", form);
  $$("[aria-invalid]", form).forEach((x) => x.removeAttribute("aria-invalid"));
  box.textContent = msg ? friendly(msg) : "";
  const input = field && form.elements[field];
  if (input) {
    input.setAttribute("aria-invalid", "true");
    input.focus();
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"), { once: true });
  }
}

const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
function niceDate(iso) {
  const yest = new Date(new Date(today() + "T00:00:00").getTime() - 86400000);
  if (iso === today()) return "Today";
  if (iso === new Date(yest.getTime() - yest.getTimezoneOffset() * 60000).toISOString().slice(0, 10)) return "Yesterday";
  return new Date(iso + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
}
function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

const COLORS = ["#0f6b56", "#d9861c", "#5f259f", "#b23a1d", "#1f6fb2", "#7a8a1a", "#c2185b", "#00838f", "#6d4c41", "#455a64"];
function avatar(name, id, size = "", photo = null) {
  if (photo) return `<img class="av ${size}" src="${esc(photo)}" alt="" loading="lazy">`;
  const initials = String(name).split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return `<span class="av ${size}" data-c="${(id ?? 0) % COLORS.length}" aria-hidden="true">${esc(initials)}</span>`;
}
function paintAvatars(root = document) {
  $$(".av[data-c]", root).forEach((a) => (a.style.background = COLORS[Number(a.dataset.c)]));
}

async function call(method, path, body) {
  let res;
  // On patchy mobile data a change can hang for ages: give up after 20 s and keep it on the phone instead.
  const stop = method !== "GET" && "AbortController" in window ? new AbortController() : null;
  const timer = stop && setTimeout(() => stop.abort(), 20000);
  try {
    res = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      signal: stop?.signal,
    });
  } catch {
    throw Object.assign(new Error("You're offline. Check your connection and try again."), { offline: true });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/api/auth")) {
    me = null;
    go("/login?next=" + encodeURIComponent(location.pathname));
    throw new Error("Please log in");
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status, data });
  return data;
}

const tripPath = (suffix = "") => `/api/trips/${state.trip.id}${suffix}`;

// `offline` = { label, amount }: an add (expense or payment) that may be kept on the phone and sent later.
async function mutate(method, suffix, body, okMsg, offline) {
  try {
    state = await call(method, tripPath(suffix), body ?? (method === "DELETE" ? undefined : {}));
    render();
    if (okMsg) toast(okMsg);
    return true;
  } catch (err) {
    if (err.offline && offline) {
      outbox.add({ ...offline, clientId: body.clientId, tripId: state.trip.id, userId: me.id, path: tripPath(suffix), body, at: new Date().toISOString() });
      render();
      toast("No internet, so it's saved on this phone. It will sync by itself once you're back online 📶");
      return "queued";
    }
    toast(err.message, true);
    return false;
  }
}

// ---------- offline: changes saved on the phone until there's internet ----------

const OUTBOX = "snd-outbox";
const outbox = {
  all() {
    try {
      return JSON.parse(localStorage.getItem(OUTBOX)) ?? [];
    } catch {
      return [];
    }
  },
  save(list) {
    localStorage.setItem(OUTBOX, JSON.stringify(list));
    offlineBar();
  },
  add(item) {
    this.save([...this.all(), item]);
  },
  drop(clientId) {
    this.save(this.all().filter((x) => x.clientId !== clientId));
  },
  mine(tripId) {
    return this.all().filter((x) => x.userId === me?.id && (tripId == null || x.tripId === tripId));
  },
};
const newClientId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
const entriesWord = (n) => `${n} ${n === 1 ? "entry" : "entries"}`;

function offlineBar() {
  let bar = $("#offline-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "offline-bar";
    bar.setAttribute("role", "status");
    $("header.top").after(bar);
  }
  const waiting = me ? outbox.mine().length : 0;
  const online = navigator.onLine;
  bar.hidden = online && !waiting;
  bar.className = online ? "syncing" : "";
  bar.textContent = !online
    ? `📴 You're offline. You're seeing what was saved on this phone${waiting ? `, and ${entriesWord(waiting)} will sync when you're back online.` : ". You can still add expenses and payments."}`
    : `🔄 Syncing ${entriesWord(waiting)} added offline…`;
}

let flushing = false;
async function flushOutbox() {
  offlineBar();
  if (flushing || !me || !navigator.onLine) return;
  const items = outbox.mine();
  if (!items.length) return;
  flushing = true;
  let sent = 0;
  let changed = false;
  try {
    for (const it of items) {
      try {
        const next = await call("POST", it.path, it.body);
        outbox.drop(it.clientId);
        sent++;
        if (state?.trip?.id === it.tripId) (state = next), (changed = true);
      } catch (err) {
        if (err.offline || err.status === 401 || !err.status || err.status >= 500) break; // try again later
        outbox.drop(it.clientId); // the server said no (e.g. that person was removed): don't retry forever
        toast(`Couldn't sync “${it.label}”: ${err.message}`, true);
        changed = true;
      }
    }
  } finally {
    flushing = false;
    offlineBar();
  }
  if (sent) toast(`Synced ${entriesWord(sent)} you added offline ✓`);
  if (changed && state && !dlg.open) render();
}
window.addEventListener("online", flushOutbox);
window.addEventListener("offline", offlineBar);

function go(path) {
  history.pushState(null, "", path);
  route();
}

// ---------- routing ----------

async function route() {
  clearInterval(pollTimer);
  if (dlg.open) dlg.close();
  const path = location.pathname;
  if (!route.loaded) {
    try {
      const data = await call("GET", "/api/me");
      me = data.user;
      myTrips = data.trips;
      route.config = data.config ?? {};
    } catch (err) {
      app.innerHTML = `<section class="card pad oops"><div class="big-emoji">🏔️</div><h2>Can't reach SplitnDutch</h2><p class="muted">${esc(friendly(err.message))}</p><button class="btn primary" id="retry">Try again</button></section>`;
      $("#retry").onclick = () => route();
      return;
    }
    route.loaded = true;
    if (me && navigator.onLine) {
      // Load every trip once so they all open later without internet (the service worker keeps a copy).
      for (const t of myTrips ?? []) fetch(`/api/trips/${t.id}`, { credentials: "same-origin" }).catch(() => {});
    }
  }
  flushOutbox();
  renderBar();
  refreshBell();
  window.scrollTo(0, 0);
  document.body.classList.toggle("landing", !me && path === "/");
  if (path === "/forgot") return me ? go("/account") : renderForgot();
  if (path === "/reset") return renderReset();
  if (path === "/login" || path === "/signup") return me ? go(nextPath()) : renderAuth(path === "/signup");
  // New visitors (and invited friends) most likely need an account; links to a trip suggest they have one.
  if (!me && path === "/") return renderLanding();
  if (!me) return go((path.startsWith("/join/") ? "/signup" : "/login") + "?next=" + encodeURIComponent(path));
  if (path === "/account") return renderAccount();
  let m = path.match(/^\/join\/([A-Za-z0-9]+)/);
  if (m) return renderJoin(m[1]);
  m = path.match(/^\/t\/([A-Za-z0-9]+)/);
  if (m) return openTrip(m[1]);
  state = null;
  renderHome();
}
const nextPath = () => {
  const n = new URLSearchParams(location.search).get("next");
  return n && n.startsWith("/") && !n.startsWith("//") ? n : "/";
};

function renderBar() {
  $("#me").innerHTML = me
    ? `<button type="button" class="bell" id="bell" aria-label="Notifications">🔔<span class="badge" hidden></span></button><a href="/account" data-link class="who-link">${avatar(me.name, me.id, "sm", myPhoto())}<span>${esc(me.name.split(" ")[0])}</span></a>`
    : "";
  $("#bell")?.addEventListener("click", notificationsDialog);
  paintBell();
  paintAvatars($("#me"));
}

// ---------- auth ----------

const GOOGLE_SVG = `<svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>`;
const googleOn = () => Boolean(route.config?.google);
const looksLikePhone = (v) => /^\+?[\d\s\-()]{8,20}$/.test(String(v).trim());

function renderAuth(signup) {
  document.title = (signup ? "Sign up" : "Log in") + " · SplitnDutch";
  state = null;
  const joining = nextPath().startsWith("/join/");
  const oauthError = new URLSearchParams(location.search).get("error");
  let useEmail = false;
  app.innerHTML = `
    <section class="auth-hero">
      ${MOUNTAINS}
      <h1>${signup ? "Start your trip kitty" : "Welcome back"}</h1>
      <p>${joining ? "Your friends are waiting. " : ""}${signup ? "Free, private, and done in 20 seconds." : "Pick up where you left off."}</p>
    </section>
    <form class="card pad stack auth" id="auth" novalidate>
      ${joining ? `<p class="pill">🎒 You've been invited to a trip. ${signup ? "Sign up" : "Log in"} to join it.</p>` : ""}
      ${googleOn() ? `<a class="btn google big" href="/api/auth/google?next=${encodeURIComponent(nextPath())}">${GOOGLE_SVG}<span>Continue with Google</span></a><div class="or"><span>or</span></div>` : ""}
      ${signup ? `<label>Your name <input name="name" required maxlength="40" autocomplete="given-name" placeholder="What friends call you"></label>` : ""}
      ${signup
        ? `<label id="id-label"><span id="id-text">Mobile number</span>
             <span class="tel-wrap" id="tel-wrap"><span class="cc">+91</span><input name="phone" type="tel" required maxlength="20" autocomplete="tel-national" inputmode="tel" placeholder="98765 43210"></span>
             <input name="email" type="email" maxlength="254" autocomplete="email" inputmode="email" autocapitalize="off" hidden placeholder="you@gmail.com"></label>
           <button type="button" class="linkish small" id="swap">Use email instead</button>`
        : `<label>Mobile number or email <input name="login" required maxlength="254" autocomplete="username" autocapitalize="off" placeholder="98765 43210 or you@gmail.com"></label>`}
      <label>Password <input name="password" type="password" required minlength="8" maxlength="200" autocomplete="${signup ? "new-password" : "current-password"}" placeholder="${signup ? "At least 8 characters" : ""}"></label>
      <p class="err" id="auth-err" role="alert">${esc(oauthError ?? "")}</p>
      <button class="btn primary big">${signup ? "Create account" : "Log in"}</button>
      ${signup ? `<p class="muted tiny center">No OTPs, no spam. Your number is only used to log in.</p>` : `<p class="center small"><a href="/forgot" data-link>Forgot your password?</a></p>`}
      <p class="center muted small">${signup ? "Already have an account?" : "New here?"} <a href="/${signup ? "login" : "signup"}${esc(location.search.replace(/([?&])error=[^&]*&?/, "$1"))}" data-link>${signup ? "Log in" : "Create an account"}</a></p>
    </form>`;
  const form = $("#auth");
  wirePasswords(form);
  $("#swap")?.addEventListener("click", () => {
    useEmail = !useEmail;
    $("#tel-wrap").hidden = useEmail;
    form.phone.required = !useEmail;
    form.email.hidden = !useEmail;
    form.email.required = useEmail;
    $("#id-text").textContent = useEmail ? "Email" : "Mobile number";
    $("#swap").textContent = useEmail ? "Use mobile number instead" : "Use email instead";
    (useEmail ? form.email : form.phone).focus();
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const fail = (msg, field) => void formError(form, msg, field);
    fail("");
    if (signup) {
      if (!String(f.name).trim()) return fail("Tell us your name", "name");
      if (useEmail) {
        delete f.phone;
        if (!/^\S+@\S+\.\S+$/.test(String(f.email).trim())) return fail("That email doesn't look right. Example: you@gmail.com", "email");
      } else {
        delete f.email;
        const digits = String(f.phone).replace(/\D/g, "");
        if (!String(f.phone).trim().startsWith("+") && !/^(0|91)?[6-9]\d{9}$/.test(digits)) return fail("Enter your 10-digit mobile number, like 98765 43210", "phone");
      }
    } else if (!String(f.login).trim()) return fail("Enter your mobile number or email", "login");
    if (String(f.password).length < 8) return fail(signup ? "Use at least 8 characters for your password" : "Enter your password", "password");
    const btn = $("button.primary", form);
    btn.disabled = true;
    try {
      await call("POST", `/api/auth/${signup ? "signup" : "login"}`, f);
      const fresh = await call("GET", "/api/me");
      me = fresh.user;
      myTrips = fresh.trips;
      go(nextPath());
    } catch (ex) {
      const field = ex.status === 409 ? (f.phone ? "phone" : "email") : ex.status === 401 ? "password" : /mobile/i.test(ex.message) ? (signup ? "phone" : "login") : /email/i.test(ex.message) ? "email" : /password/i.test(ex.message) ? "password" : null;
      fail(ex.message, field);
      btn.disabled = false;
    }
  });
}

// ---------- forgot / reset password ----------

function renderForgot() {
  document.title = "Forgot password · SplitnDutch";
  state = null;
  const mailOn = Boolean(route.config?.mail);
  app.innerHTML = `
    <section class="auth-hero">${MOUNTAINS}<h1>Forgot your password?</h1><p>It happens to the best trekkers.</p></section>
    <form class="card pad stack auth" id="forgot" novalidate>
      ${mailOn
        ? `<p class="muted small">Enter the email on your account and we'll send you a link to set a new password.</p>
           <label>Email <input name="email" type="email" required maxlength="254" autocomplete="email" inputmode="email" autocapitalize="off" placeholder="you@gmail.com"></label>
           <p class="err" role="alert"></p>
           <p class="ok-box" id="sent" hidden></p>
           <button class="btn primary big">Send reset link</button>`
        : `<p class="muted">Reset by email isn't switched on yet.</p>`}
      ${googleOn() ? `<div class="or"><span>or</span></div><a class="btn google big" href="/api/auth/google">${GOOGLE_SVG}<span>Continue with Google</span></a>` : ""}
      <p class="muted tiny">Signed up with only a mobile number? Ask the trip creator to add you again under a new account. Next time, add an email in <b>Account</b> so you can reset it yourself.</p>
      <p class="center small"><a href="/login" data-link>← Back to log in</a></p>
    </form>`;
  const form = $("#forgot");
  if (!mailOn) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = form.email.value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) return formError(form, "Enter the email on your account, like you@gmail.com", "email");
    formError(form, "");
    const btn = $("button.primary", form);
    btn.disabled = true;
    try {
      const r = await call("POST", "/api/auth/forgot", { email });
      const sent = $("#sent");
      sent.textContent = r.message;
      sent.hidden = false;
      btn.textContent = "Send again";
    } catch (err) {
      formError(form, err.message, "email");
    }
    btn.disabled = false;
  });
}

function renderReset() {
  document.title = "New password · SplitnDutch";
  state = null;
  const token = new URLSearchParams(location.search).get("t") ?? "";
  app.innerHTML = `
    <section class="auth-hero">${MOUNTAINS}<h1>Choose a new password</h1><p>Then you're straight back in.</p></section>
    <form class="card pad stack auth" id="reset" novalidate>
      <label>New password <input name="password" type="password" required minlength="8" maxlength="200" autocomplete="new-password" placeholder="At least 8 characters"></label>
      <p class="err" role="alert"></p>
      <button class="btn primary big">Save and log in</button>
      <p class="muted tiny">This logs you out on every other device.</p>
    </form>`;
  const form = $("#reset");
  wirePasswords(form);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (form.password.value.length < 8) return formError(form, "Use at least 8 characters for your password", "password");
    const btn = $("button.primary", form);
    btn.disabled = true;
    try {
      me = (await call("POST", "/api/auth/reset", { token, password: form.password.value })).user;
      myTrips = (await call("GET", "/api/me")).trips;
      toast("Password changed. Welcome back!");
      go("/");
    } catch (err) {
      formError(form, err.message, "password");
      btn.disabled = false;
    }
  });
}

// ---------- notifications ----------

let unread = 0;
async function refreshBell() {
  if (!me) return;
  try {
    unread = (await call("GET", "/api/notifications")).unread;
  } catch {
    return;
  }
  paintBell();
}
function paintBell() {
  const b = $("#bell");
  if (!b) return;
  const badge = $(".badge", b);
  badge.textContent = unread > 9 ? "9+" : String(unread);
  badge.hidden = !unread;
  b.setAttribute("aria-label", unread ? `${unread} new notifications` : "Notifications");
}

const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
async function currentSub() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}
function keyBytes(b64) {
  const s = b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function turnOnPush() {
  const key = route.config?.push;
  if (!key) throw new Error("Phone notifications aren't switched on yet");
  if (!pushSupported()) {
    if (isIOS() && !standalone()) throw new Error("On iPhone: tap Share → Add to Home Screen, open SplitnDutch from there, then turn this on");
    throw new Error("This browser can't show notifications. Try Chrome.");
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications are blocked. Allow them for this site in your browser settings.");
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }));
  await call("POST", "/api/push/subscribe", { endpoint: sub.endpoint });
}

async function notificationsDialog() {
  let data;
  try {
    data = await call("GET", "/api/notifications");
  } catch (err) {
    return toast(err.message, true);
  }
  const sub = await currentSub().catch(() => null);
  const canPush = Boolean(route.config?.push);
  openDialog(
    `<h2>Notifications</h2>
     ${canPush && !sub
       ? `<div class="push-offer"><div><b>📲 Get these on your phone</b><p class="muted small">We'll buzz you when someone adds an expense or payment you're part of.${isIOS() && !standalone() ? " On iPhone, first add SplitnDutch to your Home Screen (Share → Add to Home Screen) and open it from there." : ""}</p></div>
          <button type="button" class="btn primary small" id="push-on">Turn on</button></div>`
       : sub ? `<p class="muted tiny">📲 Phone notifications are on for this device. <button type="button" class="linkish tiny" id="push-off">Turn off</button></p>` : ""}
     ${data.items.length
       ? `<ul class="list notif">${data.items
           .map((n) => `<li class="${n.read ? "" : "new"}">${n.trip_id ? `<a href="/t/${esc(n.trip_id)}" data-link>` : "<div>"}<span>${esc(n.text)}</span><span class="muted tiny">${ago(n.at)}</span>${n.trip_id ? "</a>" : "</div>"}</li>`)
           .join("")}</ul>`
       : `<p class="muted center">Nothing yet. You'll see it here when someone adds an expense or payment you're part of.</p>`}
     <div class="row end"><button class="btn ghost" data-close>Close</button></div>`,
    () => {},
  );
  const form = $("#dlg-form");
  $$("a[data-link]", form).forEach((a) => a.addEventListener("click", () => dlg.close()));
  $("#push-on", form)?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      await turnOnPush();
      toast("Phone notifications are on 🎉");
      notificationsDialog();
    } catch (err) {
      toast(err.message, true);
      e.target.disabled = false;
    }
  });
  $("#push-off", form)?.addEventListener("click", async () => {
    const s = await currentSub();
    if (s) {
      await call("POST", "/api/push/unsubscribe", { endpoint: s.endpoint }).catch(() => {});
      await s.unsubscribe().catch(() => {});
    }
    toast("Phone notifications are off for this device");
    notificationsDialog();
  });
  if (data.unread) {
    call("POST", "/api/notifications/read", {}).catch(() => {});
    unread = 0;
    paintBell();
  }
}

// ---------- account ----------

function renderAccount() {
  document.title = "Account · SplitnDutch";
  state = null;
  const localPhone = me.phone?.startsWith("+91") ? me.phone.slice(3) : me.phone ?? "";
  app.innerHTML = `
    <a href="/" data-link class="back">← All trips</a>
    <section class="card pad profile-top">
      <div class="dp">${avatar(me.name, me.id, "xl", myPhoto())}
        <label class="dp-edit" title="Change photo">📷<input type="file" accept="image/*" id="dp-file" hidden></label></div>
      <div><h2>${esc(me.name)}</h2><p class="muted small">${esc([me.phone, me.email].filter(Boolean).join(" · "))}</p>
        ${me.avatar_v ? `<button class="linkish small" id="dp-remove">Remove photo</button>` : `<p class="muted small">Add a photo so friends recognise you.</p>`}</div>
    </section>
    <form class="card pad stack" id="profile">
      <h2>Your profile</h2>
      <label>Name <input name="name" value="${esc(me.name)}" required maxlength="40"></label>
      <label>Mobile number <input name="phone" type="tel" inputmode="tel" value="${esc(localPhone)}" maxlength="20" placeholder="98765 43210" autocomplete="tel"></label>
      <label>Email <span class="muted small">optional</span><input name="email" type="email" value="${esc(me.email ?? "")}" maxlength="254" autocapitalize="off" autocomplete="email"></label>
      <label>UPI ID <span class="muted small">so friends can pay you back in one tap</span>
        <input name="upi" value="${esc(me.upi ?? "")}" maxlength="120" placeholder="98765 43210@ybl or name@okicici" autocapitalize="off" inputmode="email"></label>
      <button class="btn primary">Save</button>
    </form>
    <form class="card pad stack" id="pw">
      <h2>${me.no_password ? "Set a password" : "Change password"}</h2>
      ${me.no_password ? `<p class="muted small">You signed in with Google. Add a password to also log in with your number or email.</p>` : `<label>Current password <input name="current" type="password" required autocomplete="current-password"></label>`}
      <label>New password <input name="next" type="password" required minlength="8" maxlength="200" autocomplete="new-password"></label>
      <button class="btn">${me.no_password ? "Set password" : "Change password"}</button>
    </form>
    <button class="btn ghost danger-text" id="logout">Log out</button>`;
  paintAvatars(app);
  wirePasswords(app);
  $("#dp-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      toast("Uploading photo…");
      const blob = await compress(file, { max: 256, limit: 280_000, square: true });
      const res = await fetch("/api/me/avatar", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upload failed");
      me = data.user;
      renderBar();
      renderAccount();
      toast("Looking good! 📸");
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#dp-remove")?.addEventListener("click", async () => {
    try {
      me = (await call("DELETE", "/api/me/avatar")).user;
      renderBar();
      renderAccount();
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#profile").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      me = (await call("PATCH", "/api/me", Object.fromEntries(new FormData(e.target)))).user;
      renderBar();
      renderAccount();
      toast("Saved");
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#pw").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await call("POST", "/api/me/password", Object.fromEntries(new FormData(e.target)));
      e.target.reset();
      if (me.no_password) {
        me.no_password = false;
        renderAccount();
        return toast("Password set");
      }
      toast("Password changed. Other devices were logged out.");
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#logout").addEventListener("click", async () => {
    await call("POST", "/api/auth/logout", {}).catch(() => {});
    if ("caches" in window) await caches.delete("snd-data-v2").catch(() => {});
    me = null;
    myTrips = [];
    go("/");
  });
}

// ---------- landing (logged out) ----------

const MOUNTAINS = `<svg class="peaks" viewBox="0 0 400 90" preserveAspectRatio="none" aria-hidden="true">
  <path class="p3" d="M0 90 L0 62 L40 48 L70 58 L110 30 L140 44 L175 20 L205 40 L240 26 L280 46 L320 34 L360 52 L400 40 L400 90 Z"/>
  <path class="p2" d="M0 90 L0 70 L50 52 L85 64 L130 38 L160 50 L200 8 L222 26 L238 18 L262 42 L300 52 L345 44 L400 62 L400 90 Z"/>
  <path class="snow" d="M200 8 L190 26 L198 22 L204 28 L212 22 L222 26 L210 14 Z M130 38 L123 47 L130 45 L137 48 Z"/>
  <path class="p1" d="M0 90 L0 78 L60 66 L120 76 L180 64 L250 74 L320 62 L400 74 L400 90 Z"/>
</svg>`;
const FLAGS = `<div class="flags" aria-hidden="true">${["b", "w", "r", "g", "y"].concat(["b", "w", "r", "g", "y"], ["b", "w", "r", "g", "y"]).map((c) => `<i class="f-${c}"></i>`).join("")}</div>`;

function renderLanding() {
  document.title = "SplitnDutch · Split trips with friends, free";
  state = null;
  app.innerHTML = `
    <section class="land-hero">
      ${FLAGS}
      <p class="eyebrow">Made for road trips, from Gangtok to Goa</p>
      <h1>Travel together.<br><span>Settle in seconds.</span></h1>
      <p class="lead">Log every momo, cab and homestay as you go. SplitnDutch works out who owes whom, then one tap opens your UPI app with the amount filled in.</p>
      <div class="cta-row">
        <a class="btn primary big" href="/signup" data-link>Start a trip, it's free</a>
        <a class="btn big ghost-light" href="/login" data-link>I have an account</a>
      </div>
      <p class="tiny proof">No ads · No app to install · Private to your group</p>
      ${MOUNTAINS}
    </section>

    <section class="demo card">
      <div class="demo-head"><b>🏔️ North Sikkim, 4 friends</b><span class="muted small">₹18,400 spent</span></div>
      <ul class="demo-list">
        <li><span class="cat">🚙</span><span class="grow">Shared Innova to Lachung<small>Pema paid · split 4 ways</small></span><b>₹6,000</b></li>
        <li><span class="cat">🏨</span><span class="grow">Homestay, 2 nights<small>You paid · split 4 ways</small></span><b>₹8,000</b></li>
        <li><span class="cat">🍽️</span><span class="grow">Momos & thukpa<small>Riya paid · 3 people</small></span><b>₹900</b></li>
        <li><span class="cat">🎟️</span><span class="grow">Permits for Yumthang<small>Arjun paid · split 4 ways</small></span><b>₹3,500</b></li>
      </ul>
      <div class="demo-settle"><span>Riya → You</span><b>₹3,600</b><span class="upi-chip">Pay by UPI ›</span></div>
    </section>

    <section class="steps">
      <h2>Three steps. Zero awkward money talks.</h2>
      <ol>
        <li><span>1</span><div><b>Create a trip</b><p>Name it, share one link on the group chat. Friends join in a tap.</p></div></li>
        <li><span>2</span><div><b>Add as you go</b><p>Snap the bill, pick who was in. Split equally, by amount, % or shares.</p></div></li>
        <li><span>3</span><div><b>Settle up by UPI</b><p>We find the fewest payments. GPay, PhonePe or Paytm opens with the amount ready.</p></div></li>
      </ol>
    </section>

    <section class="why">
      <div><span>⚡</span><b>Fast on hill-station 2G</b><p>Tiny app, works offline for viewing, installs to your home screen.</p></div>
      <div><span>🔒</span><b>Private by default</b><p>Only people you invite can see a trip. No public profiles.</p></div>
      <div><span>➗</span><b>Splits that are fair</b><p>Not everyone had the beer? Leave them out. Multiple payers? Easy.</p></div>
      <div><span>📷</span><b>Bills & backup</b><p>Attach bill photos and download everything as a spreadsheet.</p></div>
      <div><span>🏷️</span><b>Auto categories</b><p>Type "momos" and it knows it's food. See where the money went.</p></div>
      <div><span>💸</span><b>Free. Really.</b><p>No premium tier, no limits on expenses or friends.</p></div>
    </section>

    <section class="invite-band">
      ${FLAGS}
      <h2>Planning a trip with friends?</h2>
      <p>Be the one who sorts the money. Start a trip and drop the link in your group chat.</p>
      <a class="btn primary big" href="/signup" data-link>Create your first trip</a>
      <p class="tiny">Got an invite link? Just open it, you'll land in the right trip.</p>
    </section>
    <footer class="foot muted tiny" id="foot">Tashi delek 🙏 Made with care for travellers · <a href="https://github.com/saisabsadhu/splitndutch" rel="noopener">Open source</a></footer>`;
  $$(".flags i", app).forEach((f, n) => f.style.setProperty("--i", n));
}

// ---------- home ----------

// ---------- install as a phone app ----------
let installEvent = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installEvent = e;
  if (location.pathname === "/" && me && !$("#install-card")) renderHome();
});
window.addEventListener("appinstalled", () => {
  installEvent = null;
  $("#install-card")?.setAttribute("hidden", "");
  toast("Installed! Open SplitnDutch from your home screen 🎉");
});
function installCard() {
  if (matchMedia("(display-mode: standalone)").matches || navigator.standalone) return "";
  if (localStorage.getItem("snd-install-hide")) return "";
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  if (!installEvent && !ios) return "";
  return `<div class="card pad install" id="install-card">
    <span class="install-icon">📲</span>
    <div class="grow"><b>Use it like an app</b>
      <p class="muted small">${ios ? "Tap <b>Share</b> ⎋ at the bottom of Safari, then <b>Add to Home Screen</b>. Opens full screen, and lets you turn on notifications." : "Add SplitnDutch to your home screen: opens in one tap, full screen, and works on hill-station networks."}</p></div>
    <div class="install-actions">${ios ? "" : `<button class="btn primary small" id="install-go">Install</button>`}<button class="linkish tiny" id="install-hide">Hide</button></div>
  </div>`;
}
function wireInstall() {
  $("#install-go")?.addEventListener("click", async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice.catch(() => null);
    installEvent = null;
  });
  $("#install-hide")?.addEventListener("click", () => {
    localStorage.setItem("snd-install-hide", "1");
    $("#install-card").hidden = true;
  });
}

// A welcome card for anyone without a UPI ID yet: thanks them and lets them add it right there.
const nudgeKey = () => `snd-upi-later-${me.id}`;
function upiNudge() {
  if (me.upi) return "";
  const later = Number(localStorage.getItem(nudgeKey()) || 0);
  if (Date.now() - later < 3 * 24 * 3600 * 1000) return "";
  return `<form class="card pad nudge" id="upi-nudge" novalidate>
    ${FLAGS}
    <h2>Thanks for joining, ${esc(me.name.split(" ")[0])}! 🙏</h2>
    <p class="muted small">Add your UPI ID so friends can pay you back in one tap. Their UPI app opens with your ID and the amount already filled in.</p>
    <div class="row nowrap"><input name="upi" maxlength="120" placeholder="98765 43210@ybl or name@okicici" autocapitalize="off" inputmode="email" aria-label="Your UPI ID"><button class="btn primary">Save</button></div>
    <p class="err" role="alert"></p>
    <p class="tiny muted">Find it in GPay, PhonePe or Paytm under your profile. You can change it anytime in <a href="/account" data-link>Account</a>. <button type="button" class="linkish tiny" id="upi-later">Later</button></p>
  </form>`;
}
function wireUpiNudge(redraw) {
  const form = $("#upi-nudge");
  if (!form) return;
  $$(".flags i", form).forEach((f, n) => f.style.setProperty("--i", n));
  $("#upi-later").addEventListener("click", () => {
    localStorage.setItem(nudgeKey(), String(Date.now()));
    form.hidden = true;
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const upi = form.upi.value.replace(/\s/g, "");
    if (!/^[\w.\-]{2,}@[a-zA-Z][\w.\-]+$/.test(upi)) return formError(form, "That doesn't look like a UPI ID. Example: 9876543210@ybl", "upi");
    try {
      me = (await call("PATCH", "/api/me", { upi })).user;
      toast("UPI ID saved. Friends can now pay you in one tap 🎉");
      redraw();
    } catch (err) {
      formError(form, err.message, "upi");
    }
  });
}

async function renderHome() {
  document.title = "SplitnDutch";
  const draw = () => {
    const owed = myTrips.reduce((t, x) => t + (x.currency === "INR" ? x.balance : 0), 0);
    app.innerHTML = `
      <section class="hello">
        <h1>Hi ${esc(me.name.split(" ")[0])} 👋</h1>
        ${myTrips.length ? `<p class="muted">${owed > 0 ? `Overall you get back <b class="pos">${money(owed, "INR")}</b>` : owed < 0 ? `Overall you owe <b class="neg">${money(-owed, "INR")}</b>` : "You're all settled up."}</p>` : ""}
      </section>
      ${upiNudge()}
      <button class="btn primary big" id="new">＋ New trip</button>
      ${installCard()}
      ${myTrips.length
        ? `<ul class="trips">${myTrips
            .map(
              (t) => `<li><a class="card trip" href="/t/${esc(t.id)}" data-link>
                <span class="trip-icon">🧳</span>
                <div class="grow"><b>${esc(t.name)}</b><div class="muted small">${t.people} people · ${money(t.total, t.currency)} spent</div></div>
                <div class="right small ${t.balance > 0 ? "pos" : t.balance < 0 ? "neg" : "muted"}">${t.balance > 0 ? "you get<br><b>" + money(t.balance, t.currency) + "</b>" : t.balance < 0 ? "you owe<br><b>" + money(-t.balance, t.currency) + "</b>" : "settled"}</div>
              </a></li>`,
            )
            .join("")}</ul>`
        : `<div class="card pad center empty"><div class="big-emoji">🧳</div><p><b>No trips yet</b></p><p class="muted">Create one and share the invite link with your friends. If a friend sent you a link, just open it.</p></div>`}`;
    $("#new").addEventListener("click", newTripDialog);
    wireInstall();
    wireUpiNudge(draw);
  };
  draw();
  try {
    myTrips = (await call("GET", "/api/me")).trips;
    if (location.pathname === "/" && !dlg.open) draw();
  } catch {}
}

function newTripDialog() {
  openDialog(
    `<h2>New trip</h2>
     <div class="stack">
       <label>Trip name <input name="name" required maxlength="80" placeholder="Goa, Dec 2026" autocomplete="off"></label>
       <label>Who's coming? <span class="muted small">Names separated by commas. You're added automatically, and friends can also join later with the invite link.</span>
         <textarea name="members" rows="3" maxlength="2000" placeholder="Rohan, Priya, Aman, Neha"></textarea></label>
       <label>Currency <select name="currency">${CURRENCIES.map((c) => `<option>${c}</option>`).join("")}</select></label>
     </div>
     <div class="row end"><button class="btn ghost" data-close>Cancel</button><button class="btn primary">Create trip</button></div>`,
    async (f) => {
      const members = String(f.get("members")).split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      try {
        const { id } = await call("POST", "/api/trips", { name: f.get("name"), currency: f.get("currency"), members });
        dlg.close();
        history.pushState(null, "", `/t/${id}`);
        tab = "expenses";
        await openTrip(id);
        inviteDialog(true);
      } catch (err) {
        toast(err.message, true);
        return false;
      }
    },
  );
}

// ---------- join ----------

async function renderJoin(code) {
  document.title = "Join a trip · SplitnDutch";
  state = null;
  let info;
  try {
    info = await call("GET", `/api/join/${code}`);
  } catch (err) {
    app.innerHTML = `<section class="card pad center"><div class="big-emoji">🔗</div><h2>Invite link not valid</h2><p class="muted">${esc(err.message)}</p><a class="btn" href="/" data-link>Go to my trips</a></section>`;
    return;
  }
  if (info.already) return go(`/t/${info.trip.id}`);
  app.innerHTML = `
    <section class="card pad stack">
      <p class="muted small">You're invited to</p>
      <h1>${esc(info.trip.name)}</h1>
      ${info.spots.length ? `<h2>Which one are you?</h2>
        <p class="muted small">Pick your name so expenses already added for you are linked to your account.</p>
        <div class="choices">${info.spots.map((s) => `<button class="choice" data-spot="${s.id}">${avatar(s.name, s.id)} ${esc(s.name)}</button>`).join("")}</div>
        <p class="muted small center">or</p>` : ""}
      <button class="btn ${info.spots.length ? "" : "primary"}" id="as-me">Join as ${esc(me.name)}${info.spots.length ? " (I'm not on the list)" : ""}</button>
    </section>`;
  paintAvatars(app);
  const join = async (memberId) => {
    try {
      const { id } = await call("POST", `/api/join/${code}`, memberId ? { memberId } : {});
      toast(`Joined ${info.trip.name}`);
      go(`/t/${id}`);
    } catch (err) {
      toast(err.message, true);
      renderJoin(code);
    }
  };
  $$("[data-spot]").forEach((b) => b.addEventListener("click", () => join(Number(b.dataset.spot))));
  $("#as-me").addEventListener("click", () => join(null));
}

// ---------- trip ----------

async function openTrip(id) {
  try {
    state = await call("GET", `/api/trips/${id}`);
  } catch (err) {
    if (err.data?.join) return go(`/join/${err.data.join}`);
    app.innerHTML = `<section class="card pad center"><div class="big-emoji">🔒</div><h2>Can't open this trip</h2><p class="muted">${esc(err.message)}</p><a class="btn" href="/" data-link>Go to my trips</a></section>`;
    return;
  }
  render();
  pollTimer = setInterval(async () => {
    if (document.hidden || dlg.open || !state) return;
    if (!navigator.onLine) return;
    await flushOutbox();
    refreshBell();
    try {
      const next = await call("GET", tripPath());
      if (JSON.stringify(next) !== JSON.stringify(state)) {
        state = next;
        render();
      }
    } catch {}
  }, 15000);
}

const nameOf = (id) => state.members.find((m) => m.id === id)?.name ?? "Someone";
const memberOf = (id) => state.members.find((m) => m.id === id);
const photoOf = (id) => memberOf(id)?.avatar ?? null;
const myPhoto = () => (me?.avatar_v ? `/api/avatars/${me.id}?v=${me.avatar_v}` : null);
const you = (id, name = nameOf(id)) => (id === state.me ? "You" : esc(name));

function render() {
  if (!state) return;
  document.title = `${state.trip.name} · SplitnDutch`;
  const mine = memberOf(state.me);
  const summary = mine.balance > 0 ? `You get back <b>${money(mine.balance)}</b>` : mine.balance < 0 ? `You owe <b>${money(-mine.balance)}</b>` : "You're all settled up";
  const y = window.scrollY;
  app.innerHTML = `
    <a href="/" data-link class="back">← All trips</a>
    <section class="trip-head">
      ${MOUNTAINS}
      <div class="th-top">
        <h1>${esc(state.trip.name)}</h1>
        <button class="btn small on-dark" id="invite">＋ Invite</button>
      </div>
      <div class="th-stats">
        <div><span>Total spent</span><b>${money(state.total)}</b></div>
        <div><span>Your share</span><b>${money(mine.share)}</b></div>
        <div><span>You paid</span><b>${money(mine.paid)}</b></div>
      </div>
      <p class="th-me ${mine.balance > 0 ? "up" : mine.balance < 0 ? "down" : ""}">${summary}</p>
    </section>
    <nav class="tabs" role="tablist">
      ${[["expenses", "Expenses"], ["balances", "Settle up"], ["people", "People"], ["more", "More"]]
        .map(([k, l]) => `<button role="tab" data-tab="${k}" aria-selected="${tab === k}">${l}</button>`)
        .join("")}
    </nav>
    <section id="panel">${panels[tab]()}</section>
    <button class="fab" id="add">＋ Add expense</button>`;
  paintAvatars(app);
  $("#invite").addEventListener("click", () => inviteDialog(false));
  $$("[data-tab]").forEach((b) => b.addEventListener("click", () => ((tab = b.dataset.tab), render())));
  $("#add").addEventListener("click", () => expenseDialog());
  wire[tab]?.();
  $$(".bar[data-w]").forEach((b) => (b.style.width = b.dataset.w + "%"));
  window.scrollTo(0, y);
}

function payerText(e) {
  if (e.payers.length === 1) return `${you(e.payers[0].memberId)} paid`;
  return `${e.payers.length} people paid`;
}
function myPart(e) {
  const paid = e.payers.find((p) => p.memberId === state.me)?.amount ?? 0;
  const owe = e.shares.find((s) => s.memberId === state.me)?.amount ?? 0;
  const d = paid - owe;
  if (!paid && !owe) return `<span class="muted small">not involved</span>`;
  return d > 0 ? `<span class="pos small">you lent ${money(d)}</span>` : d < 0 ? `<span class="neg small">you owe ${money(-d)}</span>` : `<span class="muted small">your share ${money(owe)}</span>`;
}

const panels = {
  expenses() {
    const waiting = outbox.mine(state.trip.id);
    const pending = waiting.length
      ? `<div class="card pad pending"><h3>⏳ Waiting for internet (${waiting.length})</h3><ul class="list">${waiting
          .map((w) => `<li class="spread"><span>${esc(w.label)}<span class="muted small block">added offline ${ago(w.at)}</span></span><span class="row nowrap"><b>${money(w.amount)}</b><button class="btn small ghost" data-unqueue="${esc(w.clientId)}" aria-label="Don't send this">✕</button></span></li>`)
          .join("")}</ul><p class="muted tiny">Saved on this phone. Balances will include these once they sync.</p></div>`
      : "";
    return pending + this.entryList();
  },

  entryList() {
    if (!state.entries.length) {
      return `<div class="card pad center empty"><div class="big-emoji">🧾</div><p><b>No expenses yet</b></p><p class="muted">Tap <b>＋ Add expense</b> after the first chai.</p></div>`;
    }
    let lastDate = "";
    return `<ul class="card entries">${state.entries
      .map((e) => {
        const head = e.date !== lastDate ? `<li class="day">${niceDate(e.date)}</li>` : "";
        lastDate = e.date;
        if (e.kind === "payment") {
          return `${head}<li class="entry pay" data-entry="${e.id}" tabindex="0"><span class="cat">💸</span><div class="grow"><div>${you(e.payers[0]?.memberId)} paid ${esc(nameOf(e.shares[0]?.memberId))}</div><div class="muted small">settle-up payment</div></div><div class="amt">${money(e.amount)}</div></li>`;
        }
        const [icon] = CATEGORIES[e.category] ?? CATEGORIES.other;
        return `${head}<li class="entry" data-entry="${e.id}" tabindex="0"><span class="cat">${icon}</span>
          <div class="grow"><div class="desc">${esc(e.description)}${e.receipts.length ? ` <span title="Bill attached">📎</span>` : ""}</div>
          <div class="muted small">${payerText(e)} · ${e.shares.length === state.members.length ? "split with everyone" : `split with ${e.shares.length}`}</div></div>
          <div class="right"><div class="amt">${money(e.amount)}</div>${myPart(e)}</div></li>`;
      })
      .join("")}</ul>`;
  },

  balances() {
    const rows = [...state.members].sort((a, b) => b.balance - a.balance);
    const max = Math.max(1, ...rows.map((m) => Math.abs(m.balance)));
    const plan = state.settlements.map((s, i) => ({ ...s, i }));
    const owedToMe = plan.filter((s) => s.to === state.me);
    const iOwe = plan.filter((s) => s.from === state.me);
    const others = plan.filter((s) => s.from !== state.me && s.to !== state.me);
    const who = (id) => state.members.find((m) => m.id === id) ?? { name: "?", id };
    const debtRow = (s, other, text, cls, btn) => `<li class="spread ${cls}"><span class="flow">${avatar(other.name, other.id, "", other.avatar)}<span>${text}</span></span>
              <span class="row nowrap"><b class="${cls === "mine-in" ? "pos" : "neg"}">${money(s.amount)}</b><button class="btn small ${cls === "mine-out" ? "primary" : ""}" data-settle="${s.i}">${btn}</button></span></li>`;
    const inTotal = owedToMe.reduce((t, s) => t + s.amount, 0);
    const outTotal = iOwe.reduce((t, s) => t + s.amount, 0);
    const cats = Object.entries(state.byCategory).sort((a, b) => b[1] - a[1]);
    return `
      <div class="card pad">
        <h2>Settle up</h2>
        ${outbox.mine(state.trip.id).length ? `<p class="muted small">⏳ ${entriesWord(outbox.mine(state.trip.id).length)} added offline ${outbox.mine(state.trip.id).length === 1 ? "isn't" : "aren't"} counted yet.</p>` : ""}
        ${!owedToMe.length && !iOwe.length ? `<p class="muted">🎉 You're all settled up in this trip.</p>` : ""}
        ${iOwe.length ? `<h3 class="neg">You owe ${money(outTotal)}</h3><ul class="list settle">${iOwe
          .map((s) => { const o = who(s.to); return debtRow(s, o, `You owe <b>${esc(o.name)}</b>`, "mine-out", "Settle up"); })
          .join("")}</ul>` : ""}
        ${owedToMe.length ? `<h3 class="pos">You are owed ${money(inTotal)}</h3><ul class="list settle">${owedToMe
          .map((s) => { const o = who(s.from); return debtRow(s, o, `<b>${esc(o.name)}</b> owes you`, "mine-in", "Collect"); })
          .join("")}</ul>` : ""}
        <p class="muted tiny mode-note">${state.trip.simplify ? "Simplify debts is on: fewest payments for the group. Turn it off in More." : "Only what you owe and what's owed to you. Simplify debts is off (change in More)."}</p>
        <button class="btn small ghost" id="record">Record a different payment</button>
      </div>
      <details class="card pad">
        <summary><b>Everyone in the group</b></summary>
        ${others.length ? `<h3>Between others</h3><ul class="list settle">${others
          .map((s) => `<li class="spread"><span>${esc(who(s.from).name)} owes ${esc(who(s.to).name)}</span><b>${money(s.amount)}</b></li>`)
          .join("")}</ul>` : ""}
        <h3>Balances</h3>
        <ul class="list balances">${rows
          .map(
            (m) => `<li><div class="spread"><span class="flow">${avatar(m.name, m.id, "", m.avatar)}<span>${esc(m.name)}${m.id === state.me ? " (you)" : ""}<span class="muted small block">paid ${money(m.paid)} · share ${money(m.share)}</span></span></span>
              <b class="${m.balance > 0 ? "pos" : m.balance < 0 ? "neg" : "muted"}">${m.balance > 0 ? "gets " + money(m.balance) : m.balance < 0 ? "owes " + money(-m.balance) : "settled"}</b></div>
              <div class="track"><span class="bar ${m.balance >= 0 ? "pos-bg" : "neg-bg"}" data-w="${Math.round((Math.abs(m.balance) / max) * 100)}"></span></div></li>`,
          )
          .join("")}</ul>
      </details>
      ${cats.length ? `<div class="card pad"><h2>Where the money went</h2><ul class="list">${cats
        .map(([k, v]) => `<li><div class="spread"><span>${(CATEGORIES[k] ?? CATEGORIES.other).join(" ")}</span><b>${money(v)}</b></div><div class="track"><span class="bar pos-bg" data-w="${Math.round((v / state.total) * 100)}"></span></div></li>`)
        .join("")}</ul></div>` : ""}`;
  },

  people() {
    return `
      <div class="card pad invite-card">
        <h2>Invite friends</h2>
        <p class="muted small">Only people on this list can see the trip. Send the invite link: friends sign up, then pick their name.</p>
        <button class="btn primary" id="share-invite">Share invite link</button>
      </div>
      <ul class="card list pad people">${state.members
        .map(
          (m) => `<li class="spread"><span class="flow">${avatar(m.name, m.id, "", m.avatar)}<span>${esc(m.name)}${m.id === state.me ? " (you)" : ""}
            <span class="muted small block">${m.owner ? "created the trip · " : ""}${m.joined ? "joined" : "not joined yet"}${m.upi ? " · " + esc(m.upi) : ""}</span></span></span>
            <span class="row nowrap"><button class="btn small" data-edit-member="${m.id}">Edit</button>${m.id !== state.me && !m.owner ? `<button class="btn small ghost" data-del-member="${m.id}" aria-label="Remove ${esc(m.name)}">✕</button>` : ""}</span></li>`,
        )
        .join("")}</ul>
      <form class="card pad stack" id="add-member">
        <h2>Add someone</h2>
        <p class="muted small">Add a name now to include them in expenses. They can claim it when they join.</p>
        <label>Name <input name="name" required maxlength="40" autocomplete="off"></label>
        <label>UPI ID <span class="muted small">optional</span><input name="upi" maxlength="120" placeholder="name@okicici" inputmode="email" autocapitalize="off"></label>
        <button class="btn primary">Add</button>
      </form>`;
  },

  more() {
    return `
      <div class="card pad stack">
        <h2>Trip settings</h2>
        <form id="trip-settings" class="stack">
          <label>Trip name <input name="name" value="${esc(state.trip.name)}" required maxlength="80"></label>
          <label>Currency <select name="currency">${CURRENCIES.map((c) => `<option ${c === state.trip.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
          <button class="btn">Save</button>
        </form>
        <label class="switch"><input type="checkbox" id="simplify" ${state.trip.simplify ? "checked" : ""}><i></i> Simplify debts</label>
        <p class="muted tiny">Off: everyone pays back exactly who they owe. On: debts are combined across the group so there are fewer payments (A might pay C instead of B).</p>
        <a class="btn" href="${tripPath("/export.csv")}" download>⬇ Download as spreadsheet (CSV)</a>
        ${state.trip.isOwner ? `<button class="btn danger" id="del-trip">Delete trip</button>` : ""}
      </div>
      <div class="card pad">
        <h2>History</h2>
        ${state.activity.length ? `<ul class="list history">${state.activity
          .map((a) => `<li><div>${esc(a.detail)}</div><div class="muted small">${a.actor ? esc(a.actor) + " · " : ""}${ago(a.at)}</div></li>`)
          .join("")}</ul>` : `<p class="muted">Nothing yet.</p>`}
      </div>`;
  },
};

const wire = {
  expenses() {
    $$("[data-unqueue]").forEach((b) =>
      b.addEventListener("click", async () => {
        const yes = await confirmStep({ title: "Remove this unsynced entry?", detail: "It was only saved on this phone, so nobody else will see it.", action: "Remove" });
        if (yes) outbox.drop(b.dataset.unqueue), render();
      }),
    );
    $$("[data-entry]").forEach((li) => {
      const open = () => {
        const e = state.entries.find((x) => x.id === Number(li.dataset.entry));
        if (e.kind === "payment") paymentDialog(e);
        else detailDialog(e);
      };
      li.addEventListener("click", open);
      li.addEventListener("keydown", (ev) => ev.key === "Enter" && open());
    });
  },
  balances() {
    $$("[data-settle]").forEach((b) => b.addEventListener("click", () => settleDialog(state.settlements[Number(b.dataset.settle)])));

    $("#record").addEventListener("click", () => recordDialog(state.me, state.members.find((m) => m.id !== state.me)?.id, 0));
  },
  people() {
    $("#share-invite").addEventListener("click", () => inviteDialog(false));
    $("#add-member").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      await mutate("POST", "/members", { name: f.get("name"), upi: f.get("upi") }, `Added ${f.get("name")}`);
    });
    $$("[data-del-member]").forEach((b) =>
      b.addEventListener("click", () => {
        const m = memberOf(Number(b.dataset.delMember));
        confirmStep({ title: `Remove ${m.name} from this trip?`, detail: "They won't be able to see the trip any more. You can add them again later.", action: "Remove" }).then(
          (yes) => yes && mutate("DELETE", `/members/${m.id}`, undefined, `Removed ${m.name}`),
        );
      }),
    );
    $$("[data-edit-member]").forEach((b) => b.addEventListener("click", () => memberDialog(memberOf(Number(b.dataset.editMember)))));
  },
  more() {
    $("#trip-settings").addEventListener("submit", (e) => {
      e.preventDefault();
      mutate("PATCH", "", Object.fromEntries(new FormData(e.target)), "Saved");
    });
    $("#simplify").addEventListener("change", (e) => mutate("PATCH", "", { simplify: e.target.checked }, e.target.checked ? "Simplify debts on" : "Simplify debts off"));
    $("#del-trip")?.addEventListener("click", async () => {
      const yes = await confirmStep({
        title: `Delete “${state.trip.name}” for everyone?`,
        detail: "All its expenses, payments and bill photos will be gone for every member. This can't be undone. (Your Google Sheet backup keeps a copy if it's switched on.)",
        action: "Delete trip",
        typeToConfirm: state.trip.name,
      });
      if (!yes) return;
      try {
        await call("DELETE", tripPath());
        toast("Trip deleted");
        go("/");
      } catch (err) {
        toast(err.message, true);
      }
    });
  },
};

// UPI apps register these link types. upi:// lets Android show its own app chooser;
// the named ones help on iPhone, where there's no chooser.
const UPI_APPS = [
  ["Any UPI app", "upi://pay", "📲"],
  ["Google Pay", "gpay://upi/pay", "🟦"],
  ["PhonePe", "phonepe://pay", "🟪"],
  ["Paytm", "paytmmp://pay", "🔷"],
  ["BHIM", "bhim://upi/pay", "🇮🇳"],
];
function upiLink(member, minor, base = "upi://pay") {
  const p = new URLSearchParams({ pa: member.upi, pn: member.name.slice(0, 40), am: (minor / 100).toFixed(2), cu: "INR", tn: `${state.trip.name} settle-up`.slice(0, 60) });
  return `${base}?${p.toString().replace(/\+/g, "%20")}`;
}

/** One suggested payment: pay in a UPI app (or cash), then mark it paid. The receiver can nudge or mark it received. */
function settleDialog(s) {
  const from = memberOf(s.from);
  const to = memberOf(s.to);
  const payer = s.from === state.me;
  const payee = s.to === state.me;
  const canUpi = to.upi && state.trip.currency === "INR";
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const nudge = `Hey ${from.name.split(" ")[0]}! For “${state.trip.name}” you owe me ${money(s.amount)}.${to.upi ? ` My UPI: ${to.upi}` : ""} Thanks! (via SplitnDutch ${location.origin})`;
  openDialog(
    `<div class="settle-hero">
       <div class="flow center-x">${avatar(from.name, from.id, "lg", from.avatar)}<span class="arrow big">→</span>${avatar(to.name, to.id, "lg", to.avatar)}</div>
       <p><b>${payer ? "You" : esc(from.name)}</b> ${payer ? "pay" : "pays"} <b>${payee ? "you" : esc(to.name)}</b></p>
     </div>
     <label>Amount (${esc(state.trip.currency)}) <span class="muted small">change it to pay part now</span>
       <input name="amount" class="amount-input" data-num="8" inputmode="decimal" required value="${plain(s.amount)}" autocomplete="off"></label>
     ${payer
       ? canUpi
         ? `<p class="muted small">Pick an app. It opens with ${esc(to.name.split(" ")[0])}'s UPI ID <b>${esc(to.upi)}</b> and the amount filled in.</p>
            <div class="upi-grid">${UPI_APPS.filter((a, i) => i > 0 || !isIOS)
              .map(([label, base, icon]) => `<a class="upi-app" data-upi="${esc(base)}" href="#">${icon}<span>${label}</span></a>`)
              .join("")}</div>
            <button type="button" class="linkish small" id="copy-upi">Copy UPI ID</button>`
         : `<p class="note">${esc(to.name)} hasn't added a UPI ID yet. ${state.trip.currency === "INR" ? `Ask them to add it in their profile, or add it for them under <b>People</b>. You can still pay another way and mark it paid.` : ""}</p>`
       : payee
         ? `<p class="muted small">Send ${esc(from.name.split(" ")[0])} a reminder with ${to.upi ? "your UPI ID" : "the amount"}.</p>
            <a class="btn wa" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(nudge)}">Remind on WhatsApp</a>`
         : ""}
     <div class="paid-box" id="paid-box">
       <p class="small"><b>${payer ? "Done paying?" : payee ? "Got the money?" : "Already paid?"}</b> Marking it updates everyone's balances.</p>
       <div class="row">
         <button class="btn primary" value="upi">✓ ${payee ? "Mark as received" : "Mark as paid"}</button>
         <button class="btn" value="cash">💵 Paid in cash</button>
       </div>
     </div>
     <div class="row end"><button class="btn ghost" data-close>Close</button></div>`,
    (f, btn) => {
      const minor = toMinor(f.get("amount"));
      if (!(minor > 0)) return toast("Enter an amount above 0", true), false;
      const cash = btn?.value === "cash";
      return mutate("POST", "/payments", { from: s.from, to: s.to, amount: f.get("amount"), date: today(), clientId: newClientId() }, `${cash ? "Cash payment" : "Payment"} recorded 🎉`, {
        label: `${nameOf(s.from)} paid ${nameOf(s.to)}`,
        amount: minor,
      });
    },
  );
  const form = $("#dlg-form");
  $$("[data-upi]", form).forEach((a) =>
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      const minor = toMinor(form.amount.value);
      if (!(minor > 0)) return toast("Enter an amount above 0", true);
      // When they come back from the UPI app, point them at "Mark as paid".
      const back = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", back);
        $("#paid-box")?.scrollIntoView({ behavior: "smooth", block: "center" });
      };
      document.addEventListener("visibilitychange", back);
      $("#paid-box")?.classList.add("glow");
      location.href = upiLink(to, minor, a.dataset.upi);
    }),
  );
  $("#copy-upi", form)?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(to.upi);
      toast("UPI ID copied");
    } catch {
      toast(to.upi);
    }
  });
}

// ---------- dialogs ----------

/**
 * Two-step confirmation for anything that deletes. Opens on top of any open dialog.
 * The red button stays disabled until the person ticks "I confirm" (or types the
 * trip's name, for deleting a whole trip). Resolves true only on a deliberate confirm.
 */
function confirmStep({ title, detail, action = "Delete", typeToConfirm = null }) {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "confirm-dlg";
    box.innerHTML = `<form method="dialog" class="stack" novalidate>
      <div class="warn-icon" aria-hidden="true">!</div>
      <h2>${esc(title)}</h2>
      ${detail ? `<p class="muted">${esc(detail)}</p>` : ""}
      ${typeToConfirm
        ? `<label>Type <b>${esc(typeToConfirm)}</b> to confirm <input name="typed" autocomplete="off" autocapitalize="off" spellcheck="false"></label>`
        : `<label class="check"><input type="checkbox" name="ok"> <span>I confirm. I understand this can't be undone.</span></label>`}
      <div class="row end"><button class="btn ghost" value="no">Cancel</button><button class="btn danger-solid" value="yes" disabled>${esc(action)}</button></div>
    </form>`;
    document.body.appendChild(box);
    const form = $("form", box);
    const go = $("button[value=yes]", box);
    const ready = () =>
      typeToConfirm ? form.typed.value.trim().toLowerCase() === typeToConfirm.trim().toLowerCase() : form.ok.checked;
    form.addEventListener("input", () => (go.disabled = !ready()));
    box.addEventListener("close", () => {
      const yes = box.returnValue === "yes" && ready();
      box.parentNode?.removeChild(box);
      resolve(yes);
    });
    box.addEventListener("click", (e) => e.target === box && box.close("no"));
    box.showModal();
  });
}



let dialogGen = 0;
function openDialog(html, onSubmit, { wide = false } = {}) {
  const gen = ++dialogGen;
  const form = $("#dlg-form");
  form.innerHTML = html;
  form.oninput = null;
  form.onchange = null;
  form.className = "";
  dlg.className = wide ? "wide" : "";
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.submitter ?? $("button.primary", form);
    if (btn) btn.disabled = true;
    const ok = await onSubmit(new FormData(form), e.submitter);
    if (ok === false) {
      if (btn) btn.disabled = false;
    } else if (dlg.open && gen === dialogGen) dlg.close(); // unless the handler opened another dialog
  };
  $$("[data-close]", form).forEach((b) => b.addEventListener("click", (e) => (e.preventDefault(), dlg.close())));
  wireNumbers(form);
  paintAvatars(form);
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  const first = $("input:not([type=checkbox]):not([type=radio]):not([type=file]), select, textarea", form);
  if (first && !matchMedia("(pointer: coarse)").matches) first.focus();
}

function inviteDialog(fresh) {
  const url = `${location.origin}/join/${state.trip.invite}`;
  const text = `Join “${state.trip.name}” on SplitnDutch to add and split expenses: ${url}`;
  openDialog(
    `<h2>${fresh ? "Trip created! Invite your friends" : "Invite friends"}</h2>
     <p class="muted small">Friends open the link, sign up, and pick their name. Only people who join can see this trip.</p>
     <input readonly value="${esc(url)}" id="share-url">
     <div class="row">
       <button class="btn primary" id="copy" type="button">Copy link</button>
       <a class="btn wa" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">WhatsApp</a>
     </div>
     <div class="row end"><button class="btn ghost small" id="rotate" type="button">Make a new link</button><button class="btn" data-close>Done</button></div>`,
    () => {},
  );
  $("#copy").addEventListener("click", async () => {
    try {
      if (navigator.share && matchMedia("(pointer: coarse)").matches) await navigator.share({ title: state.trip.name, text, url });
      else await navigator.clipboard.writeText(url), toast("Link copied");
    } catch {
      $("#share-url").select();
    }
  });
  $("#rotate").addEventListener("click", async () => {
    if (!(await confirmStep({ title: "Make a new invite link?", detail: "The old link will stop working for anyone who hasn't joined yet.", action: "Make new link" }))) return;
    if (await mutate("POST", "/invite", {}, "New link ready")) inviteDialog(false);
  });
}

function memberDialog(m) {
  openDialog(
    `<h2>Edit ${esc(m.name)}</h2>
     <div class="stack">
       <label>Name <input name="name" value="${esc(m.name)}" required maxlength="40"></label>
       <label>UPI ID <input name="upi" value="${esc(m.upi ?? "")}" maxlength="120" placeholder="name@okicici" autocapitalize="off" inputmode="email"></label>
     </div>
     <div class="row end"><button class="btn ghost" data-close>Cancel</button><button class="btn primary">Save</button></div>`,
    (f) => mutate("PATCH", `/members/${m.id}`, { name: f.get("name"), upi: f.get("upi") }, "Saved"),
  );
}

function recordDialog(from, to, amount) {
  if (state.members.length < 2) return toast("Add someone else to the trip first", true);
  const opts = (sel) => state.members.map((m) => `<option value="${m.id}" ${m.id === sel ? "selected" : ""}>${esc(m.name)}${m.id === state.me ? " (you)" : ""}</option>`).join("");
  openDialog(
    `<h2>Record a payment</h2>
     <div class="stack">
       <div class="row two"><label>From <select name="from">${opts(from)}</select></label><label>To <select name="to">${opts(to)}</select></label></div>
       <label>Amount (${esc(state.trip.currency)}) <input name="amount" data-num="8" inputmode="decimal" required value="${amount ? plain(amount) : ""}" placeholder="0" autocomplete="off"></label>
       <label>Date <input name="date" type="date" value="${today()}" max="${today()}"></label>
     </div>
     <div class="row end"><button class="btn ghost" data-close>Cancel</button><button class="btn primary">Save payment</button></div>`,
    (f) => {
      const minor = toMinor(f.get("amount"));
      if (!(minor > 0)) return toast("Enter an amount above 0", true), false;
      if (f.get("from") === f.get("to")) return toast("Pick two different people", true), false;
      return mutate("POST", "/payments", { from: Number(f.get("from")), to: Number(f.get("to")), amount: f.get("amount"), date: f.get("date"), clientId: newClientId() }, "Payment recorded", {
        label: `${nameOf(Number(f.get("from")))} paid ${nameOf(Number(f.get("to")))}`,
        amount: minor,
      });
    },
  );
}

function paymentDialog(e) {
  openDialog(
    `<h2>${esc(nameOf(e.payers[0]?.memberId))} paid ${esc(nameOf(e.shares[0]?.memberId))}</h2>
     <p class="amt big">${money(e.amount)}</p><p class="muted small">${niceDate(e.date)}</p>
     <div class="row end"><button class="btn danger" value="delete">Delete payment</button><button class="btn ghost" data-close>Close</button></div>`,
    async () =>
      (await confirmStep({ title: "Delete this payment?", detail: `${nameOf(e.payers[0]?.memberId)} paid ${nameOf(e.shares[0]?.memberId)} ${plain(e.amount)}. Balances will go back to how they were before it.` }))
        ? mutate("DELETE", `/payments/${e.id}`, undefined, "Payment deleted")
        : false,
  );
}

function detailDialog(e) {
  const [icon, label] = CATEGORIES[e.category] ?? CATEGORIES.other;
  const modeText = { equal: "equally", exact: "by amounts", percent: "by percentage", shares: "by shares" }[e.splitMode] ?? "";
  openDialog(
    `<div class="detail-head"><span class="cat big">${icon}</span><div><h2>${esc(e.description)}</h2><p class="muted small">${label} · ${niceDate(e.date)}</p></div></div>
     <p class="amt big">${money(e.amount)}</p>
     <h3>Paid by</h3>
     <ul class="list compact">${e.payers.map((p) => `<li class="spread"><span class="flow">${avatar(nameOf(p.memberId), p.memberId, "sm", photoOf(p.memberId))} ${esc(nameOf(p.memberId))}</span><b>${money(p.amount)}</b></li>`).join("")}</ul>
     <h3>Split ${modeText}</h3>
     <ul class="list compact">${e.shares
       .map((s) => {
         const extra = e.splitMode === "percent" ? `${hundredths(s.weight)}% · ` : e.splitMode === "shares" ? `${hundredths(s.weight)} share${s.weight === 100 ? "" : "s"} · ` : "";
         return `<li class="spread"><span class="flow">${avatar(nameOf(s.memberId), s.memberId, "sm", photoOf(s.memberId))} ${esc(nameOf(s.memberId))}</span><span><span class="muted small">${extra}</span><b>${money(s.amount)}</b></span></li>`;
       })
       .join("")}</ul>
     ${e.note ? `<h3>Note</h3><p>${esc(e.note)}</p>` : ""}
     <h3>Bill photos</h3>
     <div class="thumbs">${e.receipts
       .map((r) => `<span class="thumb"><a href="${tripPath(`/receipts/${r}`)}" target="_blank" rel="noopener"><img src="${tripPath(`/receipts/${r}`)}" alt="Bill photo" loading="lazy"></a><button type="button" class="x" data-del-photo="${r}" aria-label="Remove photo">✕</button></span>`)
       .join("")}
       ${e.receipts.length < 3 ? `<label class="add-photo">📷<span>Add photo</span><input type="file" accept="image/*" id="photo" hidden></label>` : ""}</div>
     <div class="row end"><button class="btn danger" value="delete">Delete</button><button class="btn ghost" data-close>Close</button><button class="btn primary" value="edit">Edit</button></div>`,
    async (_f, submitter) => {
      if (submitter?.value === "edit") {
        expenseDialog(e);
        return;
      }
      if (submitter?.value === "delete")
        return (await confirmStep({ title: `Delete “${e.description}”?`, detail: `${money(e.amount)} will be removed from everyone's balances, along with its bill photos.` }))
          ? mutate("DELETE", `/expenses/${e.id}`, undefined, "Deleted")
          : false;
    },
  );
  const refresh = () => {
    const fresh = state.entries.find((x) => x.id === e.id);
    if (fresh) detailDialog(fresh);
  };
  $("#photo")?.addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    if (file && (await uploadPhoto(e.id, file))) refresh();
  });
  $$("[data-del-photo]").forEach((b) =>
    b.addEventListener("click", async () => {
      if ((await confirmStep({ title: "Remove this bill photo?", action: "Remove photo" })) && (await mutate("DELETE", `/receipts/${b.dataset.delPhoto}`, undefined, "Photo removed"))) refresh();
    }),
  );
}

/** Shrinks a photo on the phone (max 1600px, JPEG) before upload, so it's quick and small. */
async function compress(file, { max = 1600, limit = 1_400_000, square = false } = {}) {
  if (!/^image\//.test(file.type)) throw new Error("Pick a photo (JPG, PNG or similar)");
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error("That photo couldn't be read. Try a JPG or PNG.");
  // square: centre-crop, for profile pictures.
  const side = Math.min(bitmap.width, bitmap.height);
  const [sx, sy, sw, sh] = square ? [(bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side] : [0, 0, bitmap.width, bitmap.height];
  const scale = Math.min(1, max / Math.max(sw, sh));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  for (const q of [0.8, 0.65, 0.5]) {
    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
    if (blob && blob.size <= limit) return blob;
  }
  throw new Error("That photo is too big even after shrinking it");
}

async function uploadPhoto(entryId, file) {
  try {
    toast("Uploading photo…");
    const blob = await compress(file);
    const res = await fetch(tripPath(`/expenses/${entryId}/receipts`), { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Upload failed");
    state = data;
    render();
    toast("Photo attached");
    return true;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

function expenseDialog(e) {
  const editing = Boolean(e);
  const mode0 = e?.splitMode ?? "equal";
  const payers0 = e?.payers ?? [{ memberId: state.me, amount: 0 }];
  const multi0 = payers0.length > 1;
  const inSplit = new Set(e ? e.shares.map((s) => s.memberId) : state.members.map((m) => m.id));
  const val = (id) => {
    const s = e?.shares.find((x) => x.memberId === id);
    if (!s) return mode0 === "shares" && !e ? "1" : "";
    return mode0 === "exact" ? plain(s.amount) : mode0 === "equal" ? "" : hundredths(s.weight);
  };

  openDialog(
    `<h2>${editing ? "Edit expense" : "Add expense"}</h2>
     <div class="stack">
       <label>What was it for? <input name="description" required maxlength="100" value="${esc(e?.description ?? "")}" placeholder="Dinner at the beach shack" autocomplete="off"></label>
       <label>Category <span class="muted small" id="cat-hint">${editing ? "" : "we'll guess it from the description"}</span>
         <select name="category" class="cat-select">${Object.entries(CATEGORIES)
           .map(([k, [icon, label]]) => `<option value="${k}" ${(e?.category ?? "other") === k ? "selected" : ""}>${icon}  ${label}</option>`)
           .join("")}</select></label>
       <div class="row two">
         <label>Amount (${esc(state.trip.currency)}) <input name="amount" class="amount-input" data-num="8" required inputmode="decimal" value="${e ? plain(e.amount) : ""}" placeholder="0" autocomplete="off"></label>
         <label>Date <input name="date" type="date" value="${e?.date ?? today()}" max="${today()}"></label>
       </div>

       <fieldset>
         <legend>Paid by</legend>
         <div class="choices chips" id="payer-one">${state.members
           .map((m) => `<label class="chip"><input type="radio" name="paidBy" value="${m.id}" ${payers0[0].memberId === m.id ? "checked" : ""}><span>${esc(m.name)}${m.id === state.me ? " (you)" : ""}</span></label>`)
           .join("")}</div>
         <label class="switch"><input type="checkbox" name="multi" ${multi0 ? "checked" : ""}> More than one person paid</label>
         <ul class="rows" id="payer-many">${state.members
           .map((m) => {
             const v = payers0.find((p) => p.memberId === m.id)?.amount;
             return `<li><span>${esc(m.name)}</span><input name="p${m.id}" data-num="8" inputmode="decimal" placeholder="0" value="${multi0 && v ? plain(v) : ""}" aria-label="${esc(m.name)} paid"></li>`;
           })
           .join("")}</ul>
         <p class="hint" id="payer-note"></p>
       </fieldset>

       <fieldset>
         <legend>Who's in, and how to split</legend>
         <div class="seg" role="radiogroup" aria-label="Split type">${[["equal", "Equally"], ["exact", "Amounts"], ["percent", "%"], ["shares", "Shares"]]
           .map(([k, l]) => `<label><input type="radio" name="mode" value="${k}" ${mode0 === k ? "checked" : ""}><span>${l}</span></label>`)
           .join("")}</div>
         <div class="row quick"><button type="button" class="btn small ghost" id="all">Everyone</button><button type="button" class="btn small ghost" id="none">No one</button></div>
         <ul class="rows split" id="split">${state.members
           .map(
             (m) => `<li data-m="${m.id}"><label class="who"><input type="checkbox" name="in" value="${m.id}" ${inSplit.has(m.id) ? "checked" : ""}> <span>${esc(m.name)}</span></label>
               <span class="each muted small" data-each="${m.id}"></span>
               <span class="wbox"><input class="w" name="w${m.id}" data-num="${mode0 === "percent" ? 3 : 8}" inputmode="decimal" placeholder="0" value="${val(m.id)}" aria-label="${esc(m.name)}"><i class="unit"></i></span></li>`,
           )
           .join("")}</ul>
         <p class="hint" id="split-note"></p>
       </fieldset>

       <label>Note <span class="muted small">optional</span><textarea name="note" rows="2" maxlength="300">${esc(e?.note ?? "")}</textarea></label>
       ${editing ? `<p class="muted small">Add or remove bill photos from the expense's details.</p>` : `<label class="add-photo wide">📷 <span id="photo-label">Attach bill photo (optional)</span><input type="file" name="photo" accept="image/*" hidden></label>`}
     </div>
     <div class="row end sticky">
       <button class="btn ghost" data-close>Cancel</button>
       <button class="btn primary" value="save">${editing ? "Save changes" : "Add expense"}</button>
     </div>`,
    async (f) => {
      const total = toMinor(f.get("amount"));
      if (!String(f.get("description")).trim()) return toast("What was it for?", true), false;
      if (!(total > 0) || total > MAX_AMOUNT * 100) return toast("Enter an amount above 0, numbers only", true), false;
      const v = check();
      if (v.error) return toast(v.error, true), false;
      const body = { description: f.get("description"), amount: f.get("amount"), category: f.get("category") ?? "other", date: f.get("date"), note: f.get("note") };
      if (f.get("multi")) body.payers = state.members.map((m) => ({ memberId: m.id, amount: f.get(`p${m.id}`) || "" })).filter((p) => p.amount);
      else body.paidBy = Number(f.get("paidBy"));
      const mode = f.get("mode");
      const inIds = f.getAll("in").map(Number);
      body.split = mode === "equal" ? { mode, members: inIds } : { mode, values: Object.fromEntries(inIds.map((id) => [id, f.get(`w${id}`) || ""])) };
      if (editing) return mutate("PUT", `/expenses/${e.id}`, body, "Saved");
      const before = new Set(state.entries.map((x) => x.id));
      body.clientId = newClientId();
      const ok = await mutate("POST", "/expenses", body, "Expense added", { label: String(f.get("description")).trim(), amount: total });
      const photo = f.get("photo");
      if (ok === "queued" && photo && photo.size) toast("Saved offline. Bill photos need internet, so add the photo once it has synced.", true);
      if (ok === true && photo && photo.size) {
        const created = state.entries.find((x) => !before.has(x.id) && x.kind === "expense");
        if (created) await uploadPhoto(created.id, photo);
      }
      if (ok) {
        tab = "expenses";
        render();
      }
      return ok;
    },
    { wide: true },
  );

  const form = $("#dlg-form");

  // Guess the category from the description until the user picks one.
  let pickedCat = editing;
  form.category.addEventListener("change", () => {
    pickedCat = true;
    $("#cat-hint", form).textContent = "";
  });
  form.description.addEventListener("input", () => {
    if (pickedCat) return;
    const hit = GUESS.find(([re]) => re.test(form.description.value));
    form.category.value = hit ? hit[1] : "other";
    $("#cat-hint", form).textContent = hit ? "auto-picked ✨" : "we'll guess it from the description";
  });

  const setAll = (on) => {
    $$("input[name=in]", form).forEach((c) => (c.checked = on));
    if (form.mode.value === "shares") $$("input.w", form).forEach((i) => (i.value = on ? i.value || "1" : ""));
    check();
  };
  $("#all", form).addEventListener("click", () => setAll(true));
  $("#none", form).addEventListener("click", () => setAll(false));
  // Typing a value for someone includes them; unticking clears their value.
  $$("#split li", form).forEach((li) => {
    const box = $("input[name=in]", li);
    const w = $("input.w", li);
    w.addEventListener("input", () => {
      if (w.value && !box.checked) box.checked = true;
    });
    box.addEventListener("change", () => {
      if (!box.checked) w.value = "";
      else if (form.mode.value === "shares" && !w.value) w.value = "1";
    });
  });
  form.querySelector("input[name=photo]")?.addEventListener("change", (ev) => {
    $("#photo-label").textContent = ev.target.files[0] ? `📎 ${ev.target.files[0].name}` : "Attach bill photo (optional)";
  });

  let lastMode = mode0;
  function check() {
    const total = toMinor(form.amount.value) || 0;
    const multi = form.multi.checked;
    const mode = form.mode.value;
    form.classList.toggle("multi", multi);
    form.classList.toggle("mode-equal", mode === "equal");
    if (mode !== lastMode) {
      // New split type: start fresh, with 1 share each for "Shares".
      $$("#split li", form).forEach((li) => {
        const on = $("input[name=in]", li).checked;
        const w = $("input.w", li);
        w.value = mode === "shares" && on ? "1" : "";
        w.dataset.num = mode === "percent" ? "3" : "8";
      });
      lastMode = mode;
    }
    $$("#split .unit", form).forEach((u) => (u.textContent = mode === "percent" ? "%" : mode === "shares" ? "×" : ""));

    let error = null;
    const pn = $("#payer-note", form);
    if (multi) {
      const paid = state.members.reduce((t, m) => t + (toMinor(form[`p${m.id}`].value) || 0), 0);
      const left = total - paid;
      pn.textContent = !total ? "Enter the total first" : left === 0 ? "✓ Adds up" : left > 0 ? `${money(left)} still to assign` : `${money(-left)} more than the total`;
      pn.className = "hint " + (left === 0 && total ? "ok" : "warn");
      if (!paid) error = "Enter how much each person paid";
      else if (left !== 0) error = "What each person paid must add up to the total";
    } else pn.textContent = "";

    const ids = state.members.map((m) => m.id);
    const on = new Set($$("input[name=in]:checked", form).map((c) => Number(c.value)));
    $$("#split li", form).forEach((li) => li.classList.toggle("off", !on.has(Number(li.dataset.m))));
    const sn = $("#split-note", form);
    const each = (id, minor) => ($(`[data-each="${id}"]`, form).textContent = minor != null && total ? money(minor) : "");
    ids.filter((id) => !on.has(id)).forEach((id) => each(id, null));
    const inIds = [...on].sort((a, b) => a - b);
    if (!inIds.length) {
      sn.textContent = "Tick who's part of this expense";
      sn.className = "hint warn";
      return { error: error ?? "Pick at least one person who's part of this expense" };
    }
    if (mode === "equal") {
      const parts = allocate(total, inIds.map(() => 1));
      inIds.forEach((id, i) => each(id, parts[i]));
      const n = inIds.length;
      sn.textContent = `${n === ids.length ? "Everyone" : `${n} of ${ids.length} people`}${total ? ` · ${money(parts[parts.length - 1])} each` : ""}`;
      sn.className = "hint";
      return { error };
    }
    const weights = inIds.map((id) => (mode === "exact" ? toMinor : toWeight)(form[`w${id}`].value || "0") || 0);
    const sum = weights.reduce((t, w) => t + w, 0);
    if (mode === "exact") {
      inIds.forEach((id) => each(id, null));
      const left = total - sum;
      sn.textContent = !total ? "Enter the total first" : left === 0 ? "✓ Adds up" : left > 0 ? `${money(left)} still to assign` : `${money(-left)} more than the total`;
      sn.className = "hint " + (left === 0 && total ? "ok" : "warn");
      if (left !== 0) error ??= left > 0 ? `${money(left)} of the total isn't assigned to anyone` : "The split is more than the total";
    } else if (mode === "percent") {
      const parts = allocate(total, weights);
      inIds.forEach((id, i) => each(id, weights[i] ? parts[i] : null));
      const left = 100_00 - sum;
      sn.textContent = left === 0 ? "✓ Adds up to 100%" : left > 0 ? `${hundredths(left)}% still to assign` : `${hundredths(-left)}% over 100%`;
      sn.className = "hint " + (left === 0 ? "ok" : "warn");
      if (left !== 0) error ??= "Percentages must add up to 100%";
    } else {
      const parts = allocate(total, weights);
      inIds.forEach((id, i) => each(id, weights[i] ? parts[i] : null));
      sn.textContent = sum ? `${hundredths(sum)} shares in total` : "Give each person a number of shares, like 1 or 2";
      sn.className = "hint " + (sum ? "" : "warn");
      if (!sum) error ??= "Give at least one person a share";
    }
    return { error };
  }
  form.oninput = check;
  form.onchange = check;
  check();
}

/** Same largest-remainder split as the server, for live previews. */
function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const parts = raw.map(Math.floor);
  let left = total - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k++, left--) parts[order[k % order.length][1]]++;
  return parts;
}

// ---------- boot ----------

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link], a.brand");
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  tab = "expenses";
  go(a.getAttribute("href"));
});
window.addEventListener("popstate", route);
dlg.addEventListener("click", (e) => e.target === dlg && dlg.close());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) flushOutbox();
  if (!document.hidden) refreshBell();
  if (!document.hidden && state && !dlg.open) call("GET", tripPath()).then((s) => ((state = s), render())).catch(() => {});
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
route();
