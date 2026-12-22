// Schema and all reads/writes. Knows nothing about the runtime: it gets a small
// db object with exec(sql), prepare(sql) -> { get, all, run } and transaction(fn).
// src/db.js supplies one for Node, src/worker.js one for Cloudflare.
import { allocate, balances, pairwiseDebts, settleUp } from "./money.js";

// Version 1: the original link-only app. Kept as-is so existing data upgrades in place.
const V1 = `
CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  upi TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS members_trip ON members(trip_id);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('expense','payment')),
  description TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  paid_by INTEGER NOT NULL REFERENCES members(id),
  split_mode TEXT NOT NULL DEFAULT 'equal',
  spent_on TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS entries_trip ON entries(trip_id, deleted_at);
CREATE TABLE IF NOT EXISTS shares (
  entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (entry_id, member_id)
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_trip ON activity(trip_id, id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// Version 2: accounts, sessions, invite links, multiple payers, split weights, categories, backups.
const V2 = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  upi TEXT,
  pass TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
ALTER TABLE trips ADD COLUMN owner_id INTEGER REFERENCES users(id);
ALTER TABLE trips ADD COLUMN invite_code TEXT;
UPDATE trips SET invite_code = lower(hex(randomblob(12)));
CREATE UNIQUE INDEX trips_invite ON trips(invite_code);
ALTER TABLE members ADD COLUMN user_id INTEGER REFERENCES users(id);
CREATE INDEX members_user ON members(user_id);
ALTER TABLE entries ADD COLUMN category TEXT NOT NULL DEFAULT 'other';
ALTER TABLE entries ADD COLUMN note TEXT;
ALTER TABLE shares ADD COLUMN weight INTEGER;
CREATE TABLE payers (
  entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  PRIMARY KEY (entry_id, member_id)
);
INSERT INTO payers (entry_id, member_id, amount) SELECT id, paid_by, amount FROM entries;
CREATE TABLE backup_queue (trip_id TEXT PRIMARY KEY, queued_at TEXT NOT NULL);
CREATE TABLE receipts (
  id INTEGER PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX receipts_entry ON receipts(entry_id);
`;

// Version 3: profile pictures and Google sign-in.
const V3 = `
ALTER TABLE users ADD COLUMN avatar BLOB;
ALTER TABLE users ADD COLUMN avatar_mime TEXT;
ALTER TABLE users ADD COLUMN avatar_v INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX users_google ON users(google_sub);
ALTER TABLE users ADD COLUMN phone TEXT;
CREATE UNIQUE INDEX users_phone ON users(phone);
`;

// Version 4: email (sent through the Sheet's Google script) and password resets.
const V4 = `
CREATE TABLE mail_outbox (
  id INTEGER PRIMARY KEY,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
ALTER TABLE users ADD COLUMN welcomed INTEGER NOT NULL DEFAULT 0;
`;

// Version 5: in-app notifications and phone (web push) subscriptions.
const V5 = `
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trip_id TEXT REFERENCES trips(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_user ON notifications(user_id, id);
CREATE TABLE push_subs (
  endpoint TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE push_queue (user_id INTEGER PRIMARY KEY);
`;

// Version 6: per-trip choice to simplify debts (on by default).
const V6 = `ALTER TABLE trips ADD COLUMN simplify INTEGER NOT NULL DEFAULT 1;`;

// Version 7: simplify debts is off unless the trip turns it on (Splitwise default).
const V7 = `UPDATE trips SET simplify = 0;`;

// Version 8: entries added offline carry the phone's own id, so a retried upload never adds them twice.
const V8 = `
ALTER TABLE entries ADD COLUMN client_id TEXT;
CREATE UNIQUE INDEX entries_client ON entries(trip_id, client_id) WHERE client_id IS NOT NULL;
`;

const MIGRATIONS = [V2, V3, V4, V5, V6, V7, V8];
export const MAX_MAIL_TRIES = 6;
export const MAIL_PER_DAY = 60; // Gmail's free limit is about 100 a day

export function migrate(db) {
  db.exec(V1);
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
  let version = row ? Number(row.value) : 1;
  while (version - 1 < MIGRATIONS.length) {
    const sql = MIGRATIONS[version - 1];
    db.transaction(() => {
      db.exec(sql);
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)").run(String(version + 1));
    });
    version++;
  }
  return version;
}

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export function randomId(n = 14) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let id = "";
  for (const b of bytes) id += ALPHABET[b % ALPHABET.length];
  return id;
}
export const newTripId = () => randomId(14);

export const CATEGORIES = ["food", "stay", "travel", "fun", "shopping", "drinks", "fuel", "groceries", "tickets", "other"];
export const SPLIT_MODES = ["equal", "exact", "percent", "shares"];

const clean = (s, max) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").slice(0, max) : "");
const UPI = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const clientIdOf = (v) => (typeof v === "string" && CLIENT_ID.test(v) ? v : null);
const MAX_MEMBERS = 50;
export const RECEIPT_TYPES = ["image/jpeg", "image/png", "image/webp"];
export const MAX_RECEIPT = 1_500_000;
export const MAX_AVATAR = 300_000;

function cleanUpi(upi) {
  const v = clean(upi, 120);
  if (!v) return null;
  if (!UPI.test(v)) throw new HttpError(400, "That UPI ID doesn't look right (example: name@okicici)");
  return v;
}

/** "98765 43210", "+91-98765-43210", "09876543210" -> "+919876543210". Other countries need the +code. */
export function cleanPhone(phone) {
  const raw = clean(phone, 30);
  if (!raw) return null;
  let d = raw.replace(/[\s\-().]/g, "");
  if (/^0\d{10}$/.test(d)) d = d.slice(1);
  if (/^[6-9]\d{9}$/.test(d)) d = "+91" + d;
  else if (/^91[6-9]\d{9}$/.test(d)) d = "+" + d;
  if (!/^\+[1-9]\d{7,14}$/.test(d) || (d.startsWith("+91") && !/^\+91[6-9]\d{9}$/.test(d))) {
    throw new HttpError(400, "Enter a valid mobile number (10 digits, or +country code for outside India)");
  }
  return d;
}

/** Accounts made with only a phone number keep a placeholder in the email column. */
export const phoneEmail = (phone) => `tel:${phone}`;
const publicEmail = (email) => (email?.startsWith("tel:") ? null : email);

export function cleanEmail(email) {
  const v = clean(email, 254).toLowerCase();
  if (!EMAIL.test(v)) throw new HttpError(400, "Enter a valid email address");
  return v;
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const rupees = (minor) => (minor / 100).toFixed(2);

export class Store {
  constructor(db) {
    this.db = db;
    const p = (sql) => db.prepare(sql);
    this.q = {
      ping: p("SELECT 1 AS ok"),
      // users & sessions
      insertUser: p("INSERT INTO users (email, name, pass, phone) VALUES (?, ?, ?, ?)"),
      userByEmail: p("SELECT id, email, name, upi, pass FROM users WHERE email = ?"),
      userByPhone: p("SELECT id, email, name, upi, pass FROM users WHERE phone = ?"),
      setPhone: p("UPDATE users SET phone = ? WHERE id = ?"),
      setEmail: p("UPDATE users SET email = ? WHERE id = ?"),
      user: p("SELECT id, email, phone, name, upi, CASE WHEN avatar IS NULL THEN 0 ELSE avatar_v END AS avatar_v, pass = 'google-only' AS no_password FROM users WHERE id = ?"),
      userByGoogle: p("SELECT id FROM users WHERE google_sub = ?"),
      setGoogle: p("UPDATE users SET google_sub = ? WHERE id = ?"),
      setAvatar: p("UPDATE users SET avatar = ?, avatar_mime = ?, avatar_v = avatar_v + 1 WHERE id = ?"),
      clearAvatar: p("UPDATE users SET avatar = NULL, avatar_mime = NULL, avatar_v = avatar_v + 1 WHERE id = ?"),
      avatar: p("SELECT avatar, avatar_mime FROM users WHERE id = ? AND avatar IS NOT NULL"),
      sharesTrip: p(`SELECT 1 FROM members a JOIN members b ON a.trip_id = b.trip_id
                     WHERE a.user_id = ? AND b.user_id = ? LIMIT 1`),
      userPass: p("SELECT pass FROM users WHERE id = ?"),
      updateUser: p("UPDATE users SET name = ?, upi = ? WHERE id = ?"),
      updatePass: p("UPDATE users SET pass = ? WHERE id = ?"),
      insertSession: p("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"),
      session: p(`SELECT u.id, u.email, u.phone, u.name, u.upi, CASE WHEN u.avatar IS NULL THEN 0 ELSE u.avatar_v END AS avatar_v, u.pass = 'google-only' AS no_password, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
                  WHERE s.token_hash = ?`),
      deleteSession: p("DELETE FROM sessions WHERE token_hash = ?"),
      deleteUserSessions: p("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?"),
      purgeSessions: p("DELETE FROM sessions WHERE expires_at < ?"),
      // trips
      trip: p("SELECT id, name, currency, owner_id, invite_code, created_at, simplify FROM trips WHERE id = ?"),
      setSimplify: p("UPDATE trips SET simplify = ? WHERE id = ?"),
      tripByInvite: p("SELECT id, name, currency, owner_id, invite_code FROM trips WHERE invite_code = ?"),
      insertTrip: p("INSERT INTO trips (id, name, currency, owner_id, invite_code, simplify) VALUES (?, ?, ?, ?, ?, 0)"),
      updateTrip: p("UPDATE trips SET name = ?, currency = ? WHERE id = ?"),
      setInvite: p("UPDATE trips SET invite_code = ? WHERE id = ?"),
      setOwner: p("UPDATE trips SET owner_id = ? WHERE id = ?"),
      deleteTrip: p("DELETE FROM trips WHERE id = ?"),
      myTripIds: p(`SELECT t.id FROM trips t JOIN members m ON m.trip_id = t.id
                    WHERE m.user_id = ? ORDER BY t.created_at DESC`),
      // members
      members: p("SELECT id, name, upi, user_id FROM members WHERE trip_id = ? ORDER BY id"),
      memberAvatars: p(`SELECT m.id, u.id AS uid, u.avatar_v FROM members m JOIN users u ON u.id = m.user_id
                        WHERE m.trip_id = ? AND u.avatar IS NOT NULL`),
      member: p("SELECT id, name, upi, user_id FROM members WHERE id = ? AND trip_id = ?"),
      memberOfUser: p("SELECT id, name, upi, user_id FROM members WHERE trip_id = ? AND user_id = ?"),
      linkedCount: p("SELECT count(*) AS n FROM members WHERE trip_id = ? AND user_id IS NOT NULL"),
      insertMember: p("INSERT INTO members (trip_id, name, upi, user_id) VALUES (?, ?, ?, ?)"),
      updateMember: p("UPDATE members SET name = ?, upi = ? WHERE id = ? AND trip_id = ?"),
      linkMember: p("UPDATE members SET user_id = ?, upi = coalesce(upi, ?) WHERE id = ? AND trip_id = ?"),
      unlinkMember: p("UPDATE members SET user_id = NULL WHERE id = ? AND trip_id = ?"),
      deleteMember: p("DELETE FROM members WHERE id = ? AND trip_id = ?"),
      memberUsed: p(`SELECT 1 FROM entries e WHERE e.trip_id = ? AND e.deleted_at IS NULL AND (
                       EXISTS (SELECT 1 FROM payers x WHERE x.entry_id = e.id AND x.member_id = ?) OR
                       EXISTS (SELECT 1 FROM shares x WHERE x.entry_id = e.id AND x.member_id = ?)) LIMIT 1`),
      // entries
      entries: p(`SELECT id, kind, description, amount, split_mode, category, note, spent_on, created_at
                  FROM entries WHERE trip_id = ? AND deleted_at IS NULL ORDER BY spent_on DESC, id DESC`),
      shares: p(`SELECT s.entry_id, s.member_id, s.amount, s.weight FROM shares s
                 JOIN entries e ON e.id = s.entry_id WHERE e.trip_id = ? AND e.deleted_at IS NULL ORDER BY s.member_id`),
      payers: p(`SELECT x.entry_id, x.member_id, x.amount FROM payers x
                 JOIN entries e ON e.id = x.entry_id WHERE e.trip_id = ? AND e.deleted_at IS NULL ORDER BY x.member_id`),
      entry: p("SELECT id, kind, description, amount FROM entries WHERE id = ? AND trip_id = ? AND deleted_at IS NULL"),
      insertEntry: p(`INSERT INTO entries (trip_id, kind, description, amount, paid_by, split_mode, category, note, spent_on, client_id)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      entryByClient: p("SELECT id FROM entries WHERE trip_id = ? AND client_id = ?"),
      updateEntry: p(`UPDATE entries SET description = ?, amount = ?, paid_by = ?, split_mode = ?, category = ?, note = ?, spent_on = ?
                      WHERE id = ? AND trip_id = ?`),
      clearShares: p("DELETE FROM shares WHERE entry_id = ?"),
      clearPayers: p("DELETE FROM payers WHERE entry_id = ?"),
      insertShare: p("INSERT INTO shares (entry_id, member_id, amount, weight) VALUES (?, ?, ?, ?)"),
      insertPayer: p("INSERT INTO payers (entry_id, member_id, amount) VALUES (?, ?, ?)"),
      deleteEntry: p("UPDATE entries SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND trip_id = ?"),
      // receipts
      receiptList: p("SELECT r.id, r.entry_id, r.size FROM receipts r JOIN entries e ON e.id = r.entry_id WHERE r.trip_id = ? AND e.deleted_at IS NULL ORDER BY r.id"),
      receiptCount: p("SELECT count(*) AS n FROM receipts WHERE entry_id = ?"),
      receipt: p("SELECT id, entry_id, mime, data FROM receipts WHERE id = ? AND trip_id = ?"),
      insertReceipt: p("INSERT INTO receipts (trip_id, entry_id, mime, size, data) VALUES (?, ?, ?, ?, ?)"),
      deleteReceipt: p("DELETE FROM receipts WHERE id = ? AND trip_id = ?"),
      // activity & backups
      activity: p("SELECT at, actor, action, detail FROM activity WHERE trip_id = ? ORDER BY id DESC LIMIT 150"),
      adminUsers: p(`SELECT u.id, u.name, u.phone, u.email, u.upi IS NOT NULL AND u.upi <> '' AS has_upi, u.google_sub IS NOT NULL AS google,
                       u.created_at, (SELECT COUNT(*) FROM members m WHERE m.user_id = u.id) AS trips,
                       (SELECT MAX(s.expires_at) FROM sessions s WHERE s.user_id = u.id) AS session_until
                     FROM users u ORDER BY u.id`),
      entryShares: p("SELECT member_id, amount FROM shares WHERE entry_id = ?"),
      entryPayers: p("SELECT member_id, amount FROM payers WHERE entry_id = ?"),
      insertNotification: p("INSERT INTO notifications (user_id, trip_id, text) VALUES (?, ?, ?)"),
      notifications: p(`SELECT n.id, n.trip_id, n.text, n.at, n.read FROM notifications n
                         WHERE n.user_id = ? ORDER BY n.id DESC LIMIT 40`),
      unreadCount: p("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0"),
      markRead: p("UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0"),
      pruneNotifications: p("DELETE FROM notifications WHERE user_id = ? AND id < (SELECT MIN(id) FROM (SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 200))"),
      addPushSub: p("INSERT OR REPLACE INTO push_subs (endpoint, user_id) VALUES (?, ?)"),
      removePushSub: p("DELETE FROM push_subs WHERE endpoint = ?"),
      pushSubs: p("SELECT endpoint FROM push_subs WHERE user_id = ?"),
      pushSubCount: p("SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?"),
      queuePush: p("INSERT OR IGNORE INTO push_queue (user_id) VALUES (?)"),
      pushQueue: p("SELECT user_id FROM push_queue"),
      unqueuePush: p("DELETE FROM push_queue WHERE user_id = ?"),
      queueMail: p("INSERT INTO mail_outbox (to_addr, subject, body, kind) VALUES (?, ?, ?, ?)"),
      pendingMail: p(`SELECT id, to_addr, subject, body, kind, tries FROM mail_outbox ORDER BY id LIMIT 20`),
      mailDone: p("DELETE FROM mail_outbox WHERE id = ?"),
      mailTried: p("UPDATE mail_outbox SET tries = tries + 1 WHERE id = ?"),
      insertReset: p("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)"),
      reset: p("SELECT user_id, expires_at FROM password_resets WHERE token_hash = ?"),
      deleteReset: p("DELETE FROM password_resets WHERE token_hash = ?"),
      deleteUserResets: p("DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?"),
      recentResets: p("SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND expires_at > ?"),
      unwelcomed: p(`SELECT id, name, email FROM users WHERE welcomed = 0 AND email NOT LIKE 'tel:%' ORDER BY id`),
      setWelcomed: p("UPDATE users SET welcomed = 1 WHERE id = ?"),
      activityAll: p("SELECT id, at, actor, action, detail FROM activity WHERE trip_id = ? ORDER BY id"),
      insertActivity: p("INSERT INTO activity (trip_id, actor, action, detail) VALUES (?, ?, ?, ?)"),
      queueBackup: p("INSERT OR REPLACE INTO backup_queue (trip_id, queued_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))"),
      backupQueue: p("SELECT trip_id FROM backup_queue ORDER BY queued_at LIMIT 20"),
      unqueueBackup: p("DELETE FROM backup_queue WHERE trip_id = ?"),
    };
  }

  ping() {
    return this.q.ping.get().ok === 1;
  }

  // ---------- users ----------

  /** Needs a phone or an email (or both); both are cleaned by the caller. */
  createUser({ email, phone = null, name, pass }) {
    const n = clean(name, 40);
    if (!n) throw new HttpError(400, "Tell us your name");
    if (!email && !phone) throw new HttpError(400, "Enter your mobile number");
    if (phone && this.q.userByPhone.get(phone)) throw new HttpError(409, "An account with this mobile number already exists. Log in instead.");
    if (email && this.q.userByEmail.get(email)) throw new HttpError(409, "An account with this email already exists. Log in instead.");
    const { lastInsertRowid } = this.q.insertUser.run(email || phoneEmail(phone), n, pass, phone);
    return Number(lastInsertRowid);
  }

  userByPhone(phone) {
    return this.q.userByPhone.get(phone);
  }

  userByEmail(email) {
    return this.q.userByEmail.get(email);
  }

  user(id) {
    const u = this.q.user.get(id);
    return u && { ...u, email: publicEmail(u.email), no_password: Boolean(u.no_password) };
  }

  passHash(id) {
    return this.q.userPass.get(id)?.pass;
  }

  /** Google sign-in: find the account by Google id, else by verified email (and link it), else create one. */
  googleUser({ sub, email, name, pass }) {
    const bySub = this.q.userByGoogle.get(sub);
    if (bySub) return { id: bySub.id, created: false };
    const byEmail = this.q.userByEmail.get(email);
    if (byEmail) {
      // Emails aren't verified at sign-up, so someone else may have made this account
      // with the user's address. Google proves the address, so it takes the account
      // over: the old password stops working and every old session is signed out.
      this.db.transaction(() => {
        this.q.setGoogle.run(sub, byEmail.id);
        this.q.updatePass.run(pass, byEmail.id);
        this.q.deleteUserSessions.run(byEmail.id, "");
      });
      return { id: byEmail.id, created: false };
    }
    const n = clean(name, 40) || email.split("@")[0].slice(0, 40);
    const { lastInsertRowid } = this.q.insertUser.run(email, n, pass, null);
    const id = Number(lastInsertRowid);
    this.q.setGoogle.run(sub, id);
    return { id, created: true };
  }

  setAvatar(userId, { mime, data }) {
    if (!RECEIPT_TYPES.includes(mime)) throw new HttpError(415, "Use a JPG, PNG or WebP photo");
    if (!data?.byteLength || data.byteLength > MAX_AVATAR) throw new HttpError(413, "That photo is too big (max 300 KB after shrinking)");
    this.q.setAvatar.run(data, mime, userId);
    for (const { id } of this.q.myTripIds.all(userId)) this.q.queueBackup.run(id);
    return this.user(userId);
  }

  clearAvatar(userId) {
    this.q.clearAvatar.run(userId);
    return this.user(userId);
  }

  /** A user's picture, visible to themselves and anyone they share a trip with. */
  avatar(userId, viewer) {
    if (userId !== viewer.id && !this.q.sharesTrip.get(viewer.id, userId)) throw new HttpError(404, "Not found");
    const row = this.q.avatar.get(userId);
    if (!row) throw new HttpError(404, "Not found");
    return { mime: row.avatar_mime, data: new Uint8Array(row.avatar) };
  }

  updateProfile(userId, { name, upi, phone, email }) {
    const u = this.q.user.get(userId);
    const n = clean(name, 40) || u.name;
    const v = upi === undefined ? u.upi : cleanUpi(upi);
    const ph = phone === undefined ? u.phone : cleanPhone(phone);
    const em = email === undefined || !clean(email, 254) ? publicEmail(u.email) : cleanEmail(email);
    if (!ph && !em) throw new HttpError(400, "Keep a mobile number or an email so you can log in");
    if (ph && ph !== u.phone && this.q.userByPhone.get(ph)) throw new HttpError(409, "Another account already uses this mobile number");
    if (em && em !== u.email && this.q.userByEmail.get(em)) throw new HttpError(409, "Another account already uses this email");
    this.db.transaction(() => {
      this.q.updateUser.run(n, v, userId);
      this.q.setPhone.run(ph, userId);
      this.q.setEmail.run(em || phoneEmail(ph), userId);
      // Keep linked trip members in step with the profile.
      for (const { id: tripId } of this.q.myTripIds.all(userId)) {
        const m = this.q.memberOfUser.get(tripId, userId);
        if (!m) continue;
        const clash = this.q.members.all(tripId).some((x) => x.id !== m.id && x.name.toLowerCase() === n.toLowerCase());
        this.q.updateMember.run(clash ? m.name : n, v ?? m.upi, m.id, tripId);
        this.q.queueBackup.run(tripId);
      }
    });
    return this.user(userId);
  }

  setPassword(userId, pass, keepSessionHash) {
    this.db.transaction(() => {
      this.q.updatePass.run(pass, userId);
      this.q.deleteUserSessions.run(userId, keepSessionHash ?? "");
    });
  }

  createSession(userId, tokenHash, days) {
    const expires = new Date(Date.now() + days * 86400_000).toISOString();
    this.q.insertSession.run(tokenHash, userId, expires);
  }

  sessionUser(tokenHash) {
    if (!tokenHash) return null;
    const row = this.q.session.get(tokenHash);
    if (!row) return null;
    if (row.expires_at < new Date().toISOString()) {
      this.q.deleteSession.run(tokenHash);
      return null;
    }
    return { id: row.id, email: publicEmail(row.email), phone: row.phone, name: row.name, upi: row.upi, avatar_v: row.avatar_v, no_password: Boolean(row.no_password) };
  }

  deleteSession(tokenHash) {
    this.q.deleteSession.run(tokenHash);
    this.q.purgeSessions.run(new Date().toISOString());
  }

  // ---------- access ----------

  /** The caller's member row in a trip, or a 404 that never reveals whether the trip exists. */
  access(tripId, user) {
    const trip = typeof tripId === "string" && tripId.length <= 40 ? this.q.trip.get(tripId) : undefined;
    const me = trip && user ? this.q.memberOfUser.get(trip.id, user.id) : undefined;
    if (!trip || !me) {
      // Trips made before accounts existed have no linked members yet: anyone with
      // the old link may claim a spot, after which the trip is private.
      const joinable = trip && this.q.linkedCount.get(trip.id).n === 0;
      throw new HttpError(404, "This trip doesn't exist or you're not part of it. Ask a member for the invite link.", joinable ? { join: trip.id } : undefined);
    }
    return { trip, me };
  }

  note(tripId, user, action, detail) {
    this.q.insertActivity.run(tripId, user?.name ?? null, action, detail);
    this.q.queueBackup.run(tripId);
  }

  // ---------- trips ----------

  createTrip(user, { name, currency, members }) {
    const tripName = clean(name, 80);
    if (!tripName) throw new HttpError(400, "Give the trip a name");
    const cur = /^[A-Z]{3}$/.test(currency ?? "") ? currency : "INR";
    const seen = new Set([user.name.toLowerCase()]);
    const names = [];
    for (const raw of Array.isArray(members) ? members : []) {
      const n = clean(raw, 40);
      if (n && !seen.has(n.toLowerCase())) {
        seen.add(n.toLowerCase());
        names.push(n);
      }
    }
    if (names.length + 1 > MAX_MEMBERS) throw new HttpError(400, `At most ${MAX_MEMBERS} people per trip`);
    const id = newTripId();
    this.db.transaction(() => {
      this.q.insertTrip.run(id, tripName, cur, user.id, randomId(16));
      this.q.insertMember.run(id, user.name, user.upi ?? null, user.id);
      for (const n of names) this.q.insertMember.run(id, n, null, null);
      this.note(id, user, "trip.create", `Created “${tripName}” with ${names.length + 1} people`);
    });
    return id;
  }

  updateTrip(tripId, user, { name, currency, simplify }) {
    const { trip } = this.access(tripId, user);
    const n = clean(name, 80) || trip.name;
    const cur = /^[A-Z]{3}$/.test(currency ?? "") ? currency : trip.currency;
    const simp = typeof simplify === "boolean" ? Number(simplify) : trip.simplify;
    this.db.transaction(() => {
      this.q.updateTrip.run(n, cur, trip.id);
      if (simp !== trip.simplify) {
        this.q.setSimplify.run(simp, trip.id);
        this.note(trip.id, user, "trip.simplify", simp ? "Turned on simplify debts (fewest payments)" : "Turned off simplify debts (everyone pays whoever they owe directly)");
      }
      if (n !== trip.name) this.note(trip.id, user, "trip.rename", `Renamed the trip to “${n}”`);
      if (cur !== trip.currency) this.note(trip.id, user, "trip.currency", `Changed currency to ${cur}`);
    });
  }

  rotateInvite(tripId, user) {
    const { trip } = this.access(tripId, user);
    this.db.transaction(() => {
      this.q.setInvite.run(randomId(16), trip.id);
      this.note(trip.id, user, "trip.invite", "Made a new invite link (the old one stopped working)");
    });
  }

  deleteTrip(tripId, user) {
    const { trip } = this.access(tripId, user);
    if (trip.owner_id !== user.id) throw new HttpError(403, "Only the person who created the trip can delete it");
    this.db.transaction(() => {
      for (const t of ["activity", "receipts"]) this.db.prepare(`DELETE FROM ${t} WHERE trip_id = ?`).run(trip.id);
      this.db.prepare("DELETE FROM payers WHERE entry_id IN (SELECT id FROM entries WHERE trip_id = ?)").run(trip.id);
      this.db.prepare("DELETE FROM shares WHERE entry_id IN (SELECT id FROM entries WHERE trip_id = ?)").run(trip.id);
      this.db.prepare("DELETE FROM entries WHERE trip_id = ?").run(trip.id);
      this.db.prepare("DELETE FROM members WHERE trip_id = ?").run(trip.id);
      this.q.deleteTrip.run(trip.id);
      this.q.queueBackup.run(trip.id); // tells the Sheet backup to drop the tab
    });
  }

  /** What someone with an invite code sees before joining. */
  joinInfo(code, user) {
    const trip = this.#tripForJoin(code);
    const members = this.q.members.all(trip.id);
    const mine = members.find((m) => m.user_id === user.id);
    return {
      trip: { id: trip.id, name: trip.name },
      already: Boolean(mine),
      spots: members.filter((m) => m.user_id == null).map((m) => ({ id: m.id, name: m.name })),
    };
  }

  join(code, user, { memberId }) {
    const trip = this.#tripForJoin(code);
    if (this.q.memberOfUser.get(trip.id, user.id)) return trip.id;
    const members = this.q.members.all(trip.id);
    this.db.transaction(() => {
      if (memberId) {
        const spot = members.find((m) => m.id === Number(memberId));
        if (!spot || spot.user_id != null) throw new HttpError(409, "That person has already joined. Pick another name.");
        this.q.linkMember.run(user.id, user.upi ?? null, spot.id, trip.id);
        this.note(trip.id, user, "member.join", spot.name === user.name ? `${user.name} joined` : `${user.name} joined as ${spot.name}`);
      } else {
        if (members.length >= MAX_MEMBERS) throw new HttpError(400, `At most ${MAX_MEMBERS} people per trip`);
        let n = user.name;
        for (let i = 2; members.some((m) => m.name.toLowerCase() === n.toLowerCase()); i++) n = `${user.name} ${i}`;
        this.q.insertMember.run(trip.id, n, user.upi ?? null, user.id);
        this.note(trip.id, user, "member.join", `${n} joined`);
      }
      if (trip.owner_id == null) this.q.setOwner.run(user.id, trip.id);
    });
    return trip.id;
  }

  #tripForJoin(code) {
    const c = String(code ?? "").slice(0, 40);
    let trip = c ? this.q.tripByInvite.get(c) : undefined;
    // Old link-only trips: the trip link itself works until someone has joined.
    if (!trip && c) {
      const t = this.q.trip.get(c);
      if (t && this.q.linkedCount.get(t.id).n === 0) trip = t;
    }
    if (!trip) throw new HttpError(404, "This invite link isn't valid any more. Ask a member for a new one.");
    return trip;
  }

  // ---------- members ----------

  addMember(tripId, user, { name, upi }) {
    const { trip } = this.access(tripId, user);
    const n = clean(name, 40);
    if (!n) throw new HttpError(400, "Name is required");
    const members = this.q.members.all(trip.id);
    if (members.length >= MAX_MEMBERS) throw new HttpError(400, `At most ${MAX_MEMBERS} people per trip`);
    if (members.some((m) => m.name.toLowerCase() === n.toLowerCase())) throw new HttpError(409, `${n} is already on this trip`);
    const u = cleanUpi(upi);
    return this.db.transaction(() => {
      const { lastInsertRowid } = this.q.insertMember.run(trip.id, n, u, null);
      this.note(trip.id, user, "member.add", `Added ${n}`);
      return Number(lastInsertRowid);
    });
  }

  updateMember(tripId, memberId, user, { name, upi }) {
    const { trip } = this.access(tripId, user);
    const m = this.q.member.get(memberId, trip.id);
    if (!m) throw new HttpError(404, "Person not found");
    const n = clean(name, 40) || m.name;
    const u = upi === undefined ? m.upi : cleanUpi(upi);
    if (n.toLowerCase() !== m.name.toLowerCase() && this.q.members.all(trip.id).some((x) => x.name.toLowerCase() === n.toLowerCase())) {
      throw new HttpError(409, `${n} is already on this trip`);
    }
    this.db.transaction(() => {
      this.q.updateMember.run(n, u, m.id, trip.id);
      const what = [n !== m.name && `renamed ${m.name} to ${n}`, u !== m.upi && `updated UPI for ${n}`].filter(Boolean);
      if (what.length) this.note(trip.id, user, "member.update", what.join(", ").replace(/^./, (c) => c.toUpperCase()));
    });
  }

  removeMember(tripId, memberId, user) {
    const { trip, me } = this.access(tripId, user);
    const m = this.q.member.get(memberId, trip.id);
    if (!m) throw new HttpError(404, "Person not found");
    if (m.id === me.id) throw new HttpError(400, "You can't remove yourself. Ask another member to do it.");
    if (m.user_id != null && m.user_id === trip.owner_id) throw new HttpError(403, "The trip's creator can't be removed");
    if (this.q.memberUsed.get(trip.id, m.id, m.id)) {
      throw new HttpError(409, `${m.name} is part of some expenses. Edit or delete those first.`);
    }
    this.db.transaction(() => {
      this.q.deleteMember.run(m.id, trip.id);
      this.note(trip.id, user, "member.remove", `Removed ${m.name}`);
    });
  }

  // ---------- expenses & payments ----------

  /**
   * Validates an expense. Amounts are already integer paise; percents and shares are
   * hundredths (12.5% -> 1250, 1.5 shares -> 150). Returns rows ready to insert.
   */
  #expenseInput(tripId, body) {
    const members = this.q.members.all(tripId);
    const ids = new Set(members.map((m) => m.id));
    const nameOf = (id) => members.find((m) => m.id === id)?.name ?? "?";
    const description = clean(body.description, 100);
    if (!description) throw new HttpError(400, "What was it for?");
    const amount = body.amount;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100_000_000_00) throw new HttpError(400, "Enter a valid amount");
    const category = CATEGORIES.includes(body.category) ? body.category : "other";
    const note = clean(body.note, 300) || null;
    const date = DATE.test(body.date ?? "") ? body.date : new Date().toISOString().slice(0, 10);

    // Who paid: one person (paidBy) or several (payers: [{memberId, amount}]).
    let payers;
    if (Array.isArray(body.payers) && body.payers.length) {
      const seen = new Set();
      payers = body.payers
        .map((x) => ({ memberId: Number(x.memberId), amount: x.amount }))
        .filter((x) => x.amount !== 0);
      for (const x of payers) {
        if (!ids.has(x.memberId) || seen.has(x.memberId)) throw new HttpError(400, "Pick who paid");
        if (!Number.isSafeInteger(x.amount) || x.amount < 0) throw new HttpError(400, `Check the amount ${nameOf(x.memberId)} paid`);
        seen.add(x.memberId);
      }
      if (!payers.length) throw new HttpError(400, "Who paid?");
      const paid = sum(payers.map((x) => x.amount));
      if (paid !== amount) throw new HttpError(400, `Payers add up to ${rupees(paid)}, not ${rupees(amount)}`);
    } else {
      const paidBy = Number(body.paidBy);
      if (!ids.has(paidBy)) throw new HttpError(400, "Who paid?");
      payers = [{ memberId: paidBy, amount }];
    }

    // Who's in, and how it's split.
    const mode = SPLIT_MODES.includes(body.split?.mode) ? body.split.mode : "equal";
    let rows; // [{ memberId, weight }]
    if (mode === "equal") {
      const who = [...new Set((body.split?.members ?? []).map(Number))];
      if (who.some((id) => !ids.has(id))) throw new HttpError(400, "Someone in the split isn't on this trip");
      rows = who.sort((a, b) => a - b).map((memberId) => ({ memberId, weight: 1 }));
    } else {
      const values = body.split?.values ?? {};
      rows = [];
      for (const [k, v] of Object.entries(values)) {
        const memberId = Number(k);
        if (!ids.has(memberId)) throw new HttpError(400, "Someone in the split isn't on this trip");
        if (!Number.isSafeInteger(v) || v < 0) throw new HttpError(400, `Check the value for ${nameOf(memberId)}`);
        if (v > 0) rows.push({ memberId, weight: v });
      }
      rows.sort((a, b) => a.memberId - b.memberId);
    }
    if (!rows.length) throw new HttpError(400, "Pick at least one person who's part of this expense");

    let shares;
    const total = sum(rows.map((r) => r.weight));
    if (mode === "exact") {
      if (total !== amount) {
        const diff = amount - total;
        throw new HttpError(400, diff > 0 ? `${rupees(diff)} is still unassigned` : `Split is ${rupees(-diff)} more than the total`);
      }
      shares = rows.map((r) => ({ ...r, amount: r.weight }));
    } else {
      if (mode === "percent" && total !== 100_00) throw new HttpError(400, `Percentages add up to ${(total / 100).toFixed(2).replace(/\.00$/, "")}%, not 100%`);
      const parts = allocate(amount, rows.map((r) => r.weight));
      shares = rows.map((r, i) => ({ ...r, amount: parts[i] }));
    }

    const mainPayer = [...payers].sort((a, b) => b.amount - a.amount)[0].memberId;
    const payerText = payers.length === 1 ? nameOf(payers[0].memberId) : payers.map((x) => nameOf(x.memberId)).join(" & ");
    return { description, amount, category, note, date, mode, payers, shares, mainPayer, payerText };
  }

  #writeEntry(id, e) {
    for (const x of e.payers) this.q.insertPayer.run(id, x.memberId, x.amount);
    for (const s of e.shares) this.q.insertShare.run(id, s.memberId, s.amount, s.weight);
  }

  addExpense(tripId, user, body) {
    const { trip } = this.access(tripId, user);
    const cid = clientIdOf(body.clientId);
    const seen = cid && this.q.entryByClient.get(trip.id, cid);
    if (seen) return seen.id; // already arrived (a retry from a phone that was offline)
    const e = this.#expenseInput(trip.id, body);
    return this.db.transaction(() => {
      const { lastInsertRowid } = this.q.insertEntry.run(trip.id, "expense", e.description, e.amount, e.mainPayer, e.mode, e.category, e.note, e.date, cid);
      const id = Number(lastInsertRowid);
      this.#writeEntry(id, e);
      this.note(trip.id, user, "expense.add", `Added “${e.description}” ${fmt(e.amount)} paid by ${e.payerText}`);
      this.#notifyInvolved(trip, user, e, (m) => `${user.name} added “${e.description}” ${cur(trip, e.amount)} in ${trip.name}${mine(trip, e, m)}`);
      return id;
    });
  }

  updateExpense(tripId, entryId, user, body) {
    const { trip } = this.access(tripId, user);
    const old = this.q.entry.get(entryId, trip.id);
    if (!old || old.kind !== "expense") throw new HttpError(404, "That expense was deleted or doesn't exist");
    const e = this.#expenseInput(trip.id, body);
    const before = this.#involvement(old.id);
    this.db.transaction(() => {
      this.q.updateEntry.run(e.description, e.amount, e.mainPayer, e.mode, e.category, e.note, e.date, old.id, trip.id);
      this.q.clearShares.run(old.id);
      this.q.clearPayers.run(old.id);
      this.#writeEntry(old.id, e);
      const was = old.amount !== e.amount ? ` (was ${fmt(old.amount)})` : "";
      this.note(trip.id, user, "expense.edit", `Edited “${e.description}” ${fmt(e.amount)}${was}`);
      // Tell everyone who was or is now part of it.
      this.#notifyInvolved(trip, user, { payers: [...e.payers, ...before.payers.map((x) => ({ ...x, amount: 0 }))], shares: e.shares, extra: before.shares }, (m) =>
        e.shares.some((x) => x.memberId === m) || e.payers.some((x) => x.memberId === m)
          ? `${user.name} edited “${e.description}” in ${trip.name}, now ${cur(trip, e.amount)}${mine(trip, e, m)}`
          : `${user.name} took you out of “${e.description}” in ${trip.name}`,
      );
    });
  }

  addPayment(tripId, user, { from, to, amount, date, clientId }) {
    const { trip } = this.access(tripId, user);
    const cid = clientIdOf(clientId);
    const seen = cid && this.q.entryByClient.get(trip.id, cid);
    if (seen) return seen.id;
    const a = this.q.member.get(Number(from), trip.id);
    const b = this.q.member.get(Number(to), trip.id);
    if (!a || !b) throw new HttpError(400, "Pick who paid whom");
    if (a.id === b.id) throw new HttpError(400, "Someone can't pay themselves");
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpError(400, "Enter a valid amount");
    const day = DATE.test(date ?? "") ? date : new Date().toISOString().slice(0, 10);
    return this.db.transaction(() => {
      const { lastInsertRowid } = this.q.insertEntry.run(trip.id, "payment", `${a.name} paid ${b.name}`, amount, a.id, "exact", "other", null, day, cid);
      const id = Number(lastInsertRowid);
      this.q.insertPayer.run(id, a.id, amount);
      this.q.insertShare.run(id, b.id, amount, amount);
      this.note(trip.id, user, "payment.add", `${a.name} paid ${b.name} ${fmt(amount)}`);
      this.#notifyInvolved(trip, user, { payers: [{ memberId: a.id, amount }], shares: [{ memberId: b.id, amount }] }, (m) =>
        m === b.id ? `💸 ${a.name} paid you ${cur(trip, amount)} (${trip.name})` : `${user.name} recorded that you paid ${b.name} ${cur(trip, amount)} (${trip.name})`,
      );
      return id;
    });
  }

  deleteEntry(tripId, entryId, user) {
    const { trip } = this.access(tripId, user);
    const old = this.q.entry.get(entryId, trip.id);
    if (!old) throw new HttpError(404, "Already deleted");
    const before = this.#involvement(old.id);
    this.db.transaction(() => {
      this.q.deleteEntry.run(old.id, trip.id);
      this.#notifyInvolved(trip, user, before, () => `${user.name} deleted ${old.kind === "payment" ? "the payment" : ""} “${old.description}” ${cur(trip, old.amount)} in ${trip.name}`.replace("  ", " "));
      this.note(trip.id, user, `${old.kind}.delete`, `Deleted “${old.description}” ${fmt(old.amount)}`);
    });
  }

  // ---------- notifications ----------

  #involvement(entryId) {
    const toObj = (r) => ({ memberId: r.member_id, amount: r.amount });
    return { payers: this.q.entryPayers.all(entryId).map(toObj), shares: this.q.entryShares.all(entryId).map(toObj) };
  }

  /** One notification for each signed-up person in payers/shares (except whoever made the change). */
  #notifyInvolved(trip, actor, { payers = [], shares = [], extra = [] }, textFor) {
    const ids = new Set([...payers, ...shares, ...extra].map((x) => x.memberId));
    for (const memberId of ids) {
      const m = this.q.member.get(memberId, trip.id);
      if (!m?.user_id || m.user_id === actor.id) continue;
      this.q.insertNotification.run(m.user_id, trip.id, textFor(memberId).slice(0, 300));
      this.q.pruneNotifications.run(m.user_id, m.user_id);
      if (this.q.pushSubCount.get(m.user_id).n) this.q.queuePush.run(m.user_id);
    }
  }

  notifications(user) {
    return { items: this.q.notifications.all(user.id).map((n) => ({ ...n, read: Boolean(n.read) })), unread: this.q.unreadCount.get(user.id).n };
  }

  markNotificationsRead(user) {
    this.q.markRead.run(user.id);
  }

  addPushSub(user, endpoint) {
    this.q.addPushSub.run(endpoint, user.id);
  }

  removePushSub(endpoint) {
    this.q.removePushSub.run(endpoint);
  }

  /** Users with new notifications to buzz, each with their phone/browser endpoints. */
  pendingPushes() {
    return this.q.pushQueue.all().map(({ user_id }) => ({ userId: user_id, endpoints: this.q.pushSubs.all(user_id).map((r) => r.endpoint) }));
  }

  pushDone(userId) {
    this.q.unqueuePush.run(userId);
  }

  // ---------- bill photos ----------

  addReceipt(tripId, entryId, user, { mime, data }) {
    const { trip } = this.access(tripId, user);
    const e = this.q.entry.get(entryId, trip.id);
    if (!e || e.kind !== "expense") throw new HttpError(404, "That expense was deleted or doesn't exist");
    if (!RECEIPT_TYPES.includes(mime)) throw new HttpError(415, "Attach a JPG, PNG or WebP photo");
    if (!data?.byteLength || data.byteLength > MAX_RECEIPT) throw new HttpError(413, "That photo is too big (max 1.5 MB after compression)");
    if (this.q.receiptCount.get(e.id).n >= 3) throw new HttpError(400, "Up to 3 bill photos per expense");
    return this.db.transaction(() => {
      const { lastInsertRowid } = this.q.insertReceipt.run(trip.id, e.id, mime, data.byteLength, data);
      this.note(trip.id, user, "receipt.add", `Attached a bill photo to “${e.description}”`);
      return Number(lastInsertRowid);
    });
  }

  receipt(tripId, receiptId, user) {
    const { trip } = this.access(tripId, user);
    const r = this.q.receipt.get(Number(receiptId), trip.id);
    if (!r) throw new HttpError(404, "Photo not found");
    return { mime: r.mime, data: new Uint8Array(r.data) };
  }

  deleteReceipt(tripId, receiptId, user) {
    const { trip } = this.access(tripId, user);
    const r = this.q.receipt.get(Number(receiptId), trip.id);
    if (!r) throw new HttpError(404, "Photo not found");
    this.db.transaction(() => {
      this.q.deleteReceipt.run(r.id, trip.id);
      this.note(trip.id, user, "receipt.delete", "Removed a bill photo");
    });
  }

  // ---------- reads ----------

  #compute(tripId) {
    const trip = this.q.trip.get(tripId);
    const members = this.q.members.all(tripId);
    const group = (rows) => {
      const map = new Map();
      for (const r of rows) {
        if (!map.has(r.entry_id)) map.set(r.entry_id, []);
        map.get(r.entry_id).push(r.weight === undefined ? { memberId: r.member_id, amount: r.amount } : { memberId: r.member_id, amount: r.amount, weight: r.weight });
      }
      return map;
    };
    const sharesBy = group(this.q.shares.all(tripId));
    const receiptsBy = new Map();
    for (const r of this.q.receiptList.all(tripId)) {
      if (!receiptsBy.has(r.entry_id)) receiptsBy.set(r.entry_id, []);
      receiptsBy.get(r.entry_id).push(r.id);
    }
    const payersBy = group(this.q.payers.all(tripId));
    const entries = this.q.entries.all(tripId).map((r) => ({
      id: r.id,
      kind: r.kind,
      description: r.description,
      amount: r.amount,
      category: r.category,
      note: r.note,
      splitMode: r.split_mode,
      date: r.spent_on,
      createdAt: r.created_at,
      payers: payersBy.get(r.id) ?? [],
      shares: sharesBy.get(r.id) ?? [],
      receipts: receiptsBy.get(r.id) ?? [],
    }));
    const net = balances(members.map((m) => m.id), entries);
    const spent = new Map(members.map((m) => [m.id, 0]));
    const paid = new Map(members.map((m) => [m.id, 0]));
    const byCategory = {};
    let total = 0;
    for (const e of entries) {
      if (e.kind !== "expense") continue;
      total += e.amount;
      byCategory[e.category] = (byCategory[e.category] ?? 0) + e.amount;
      for (const s of e.shares) spent.set(s.memberId, (spent.get(s.memberId) ?? 0) + s.amount);
      for (const x of e.payers) paid.set(x.memberId, (paid.get(x.memberId) ?? 0) + x.amount);
    }
    return { trip, members, entries, net, spent, paid, total, byCategory };
  }

  state(tripId, user) {
    const { me } = this.access(tripId, user);
    const c = this.#compute(tripId);
    const pics = new Map(this.q.memberAvatars.all(tripId).map((r) => [r.id, `/api/avatars/${r.uid}?v=${r.avatar_v}`]));
    return {
      trip: {
        id: c.trip.id,
        name: c.trip.name,
        currency: c.trip.currency,
        createdAt: c.trip.created_at,
        invite: c.trip.invite_code,
        isOwner: c.trip.owner_id === user.id,
        simplify: Boolean(c.trip.simplify),
      },
      me: me.id,
      members: c.members.map((m) => ({
        id: m.id,
        name: m.name,
        upi: m.upi,
        avatar: pics.get(m.id) ?? null,
        joined: m.user_id != null,
        owner: m.user_id != null && m.user_id === c.trip.owner_id,
        balance: c.net.get(m.id) ?? 0,
        share: c.spent.get(m.id) ?? 0,
        paid: c.paid.get(m.id) ?? 0,
      })),
      entries: c.entries,
      total: c.total,
      byCategory: c.byCategory,
      settlements: c.trip.simplify ? settleUp(c.net) : pairwiseDebts(c.entries),
      activity: this.q.activity.all(tripId),
    };
  }

  /** Dashboard: every trip the user is in, with their own balance. */
  myTrips(user) {
    return this.q.myTripIds.all(user.id).map(({ id }) => {
      const c = this.#compute(id);
      const me = c.members.find((m) => m.user_id === user.id);
      return {
        id,
        name: c.trip.name,
        currency: c.trip.currency,
        people: c.members.length,
        total: c.total,
        balance: c.net.get(me.id) ?? 0,
        createdAt: c.trip.created_at,
      };
    });
  }

  // ---------- backups ----------

  /** The first time a backup target is configured, queue every trip so the Sheet starts complete. */
  seedBackupsOnce(target) {
    const key = "backup_seeded";
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    if (row?.value === target) return 0;
    return this.db.transaction(() => {
      const ids = this.db.prepare("SELECT id FROM trips").all();
      for (const { id } of ids) this.q.queueBackup.run(id);
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, target);
      return ids.length;
    });
  }

  pendingBackups() {
    return this.q.backupQueue.all().map((r) => r.trip_id);
  }

  /** A flat, spreadsheet-friendly copy of one trip (null if it was deleted). */
  snapshot(tripId) {
    if (!this.q.trip.get(tripId)) return null;
    const c = this.#compute(tripId);
    const name = new Map(c.members.map((m) => [m.id, m.name]));
    const who = (list) => list.map((x) => `${name.get(x.memberId)} ${rupees(x.amount)}`).join("; ");
    return {
      id: c.trip.id,
      name: c.trip.name,
      currency: c.trip.currency,
      updatedAt: new Date().toISOString(),
      total: rupees(c.total),
      members: c.members.map((m) => ({ name: m.name, paid: rupees(c.paid.get(m.id) ?? 0), share: rupees(c.spent.get(m.id) ?? 0), balance: rupees(c.net.get(m.id) ?? 0), upi: m.upi ?? "" })),
      entries: [...c.entries].reverse().map((e) => ({
        date: e.date,
        type: e.kind,
        description: e.description,
        category: e.category,
        amount: rupees(e.amount),
        paidBy: who(e.payers),
        split: e.splitMode,
        shares: who(e.shares),
        note: e.note ?? "",
      })),
      settleUp: (c.trip.simplify ? settleUp(c.net) : pairwiseDebts(c.entries)).map((s) => ({ from: name.get(s.from), to: name.get(s.to), amount: rupees(s.amount) })),
      // Who did what, oldest first. The sheet appends new rows to a log that is never rewritten.
      log: this.q.activityAll.all(tripId).map((a) => ({ id: a.id, at: a.at, who: a.actor ?? "", action: a.action, detail: a.detail })),
    };
  }

  // ----- email (outbox, sent by the alarm through the Sheet script) -----

  /**
   * Queues an email. Capped at MAIL_PER_DAY so a flood of reset requests can't use up
   * (or get flagged on) the owner's Gmail. Returns false when today's cap is reached.
   */
  queueMail({ to, subject, body, kind }) {
    const day = new Date().toISOString().slice(0, 10);
    const key = `mail_count_${day}`;
    const n = Number(this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? 0);
    if (n >= MAIL_PER_DAY) return false;
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, String(n + 1));
    this.q.queueMail.run(to, subject.slice(0, 200), body.slice(0, 20_000), kind);
    return true;
  }

  pendingMail() {
    return this.q.pendingMail.all();
  }

  mailDone(id) {
    this.q.mailDone.run(id);
  }

  /** Counts a failed try; gives up on the message after MAX_MAIL_TRIES. Returns true if dropped. */
  mailFailed(id, tries) {
    if (tries + 1 >= MAX_MAIL_TRIES) {
      this.q.mailDone.run(id);
      return true;
    }
    this.q.mailTried.run(id);
    return false;
  }

  /** Stores a one-time reset token (hash only) for 30 minutes. At most 3 live at once per user. */
  createReset(userId, tokenHash) {
    const now = new Date().toISOString();
    if (this.q.recentResets.get(userId, now).n >= 3) return false;
    this.q.insertReset.run(tokenHash, userId, new Date(Date.now() + 30 * 60_000).toISOString());
    return true;
  }

  /** Uses up a reset token; returns the user id, or null if it's unknown or expired. */
  takeReset(tokenHash) {
    const row = this.q.reset.get(tokenHash);
    if (!row) return null;
    this.db.transaction(() => {
      this.q.deleteReset.run(tokenHash);
      this.q.deleteUserResets.run(row.user_id, new Date().toISOString());
    });
    return row.expires_at > new Date().toISOString() ? row.user_id : null;
  }

  /** Users with a real email who haven't had the welcome email yet. */
  unwelcomed() {
    return this.q.unwelcomed.all();
  }

  markWelcomed(userId) {
    this.q.setWelcomed.run(userId);
  }

  /** For the app owner only (see /api/admin/users): who has signed up. */
  adminUsers() {
    return this.q.adminUsers.all().map((u) => ({ ...u, email: publicEmail(u.email), has_upi: Boolean(u.has_upi), google: Boolean(u.google) }));
  }

  backupDone(tripId) {
    this.q.unqueueBackup.run(tripId);
  }
}

const SYMBOLS = { INR: "₹", USD: "$", EUR: "€", GBP: "£" };
/** "₹1,250" for notifications. */
function cur(trip, minor) {
  const sym = SYMBOLS[trip.currency];
  return sym ? `${sym}${fmt(minor)}` : `${fmt(minor)} ${trip.currency}`;
}
/** " · your share ₹300" / " · you paid ₹900" for one member of an expense. */
function mine(trip, e, memberId) {
  const share = e.shares.find((x) => x.memberId === memberId)?.amount ?? 0;
  const paid = e.payers.find((x) => x.memberId === memberId)?.amount ?? 0;
  const parts = [];
  if (paid) parts.push(`you paid ${cur(trip, paid)}`);
  if (share) parts.push(`your share ${cur(trip, share)}`);
  return parts.length ? ` · ${parts.join(", ")}` : "";
}

function fmt(minor) {
  return (minor / 100).toLocaleString("en-IN", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 });
}
