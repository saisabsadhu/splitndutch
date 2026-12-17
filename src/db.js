import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { balances, settleUp, splitEqual } from "./money.js";

const SCHEMA = `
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
`;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export function newTripId() {
  const bytes = randomBytes(14);
  let id = "";
  for (const b of bytes) id += ALPHABET[b % ALPHABET.length];
  return id;
}

export function openDb(file) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000; PRAGMA synchronous = NORMAL;");
  db.exec(SCHEMA);
  return new Store(db);
}

function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

const clean = (s, max) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").slice(0, max) : "");
const UPI = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function cleanUpi(upi) {
  const v = clean(upi, 120);
  if (!v) return null;
  if (!UPI.test(v)) throw new HttpError(400, "That UPI ID doesn't look right (example: name@okicici)");
  return v;
}

export class Store {
  constructor(db) {
    this.db = db;
    const p = (sql) => db.prepare(sql);
    this.q = {
      trip: p("SELECT id, name, currency, created_at FROM trips WHERE id = ?"),
      insertTrip: p("INSERT INTO trips (id, name, currency) VALUES (?, ?, ?)"),
      renameTrip: p("UPDATE trips SET name = ? WHERE id = ?"),
      members: p("SELECT id, name, upi FROM members WHERE trip_id = ? ORDER BY id"),
      member: p("SELECT id, name, upi FROM members WHERE id = ? AND trip_id = ?"),
      insertMember: p("INSERT INTO members (trip_id, name, upi) VALUES (?, ?, ?)"),
      updateMember: p("UPDATE members SET name = ?, upi = ? WHERE id = ? AND trip_id = ?"),
      deleteMember: p("DELETE FROM members WHERE id = ? AND trip_id = ?"),
      memberUsed: p(`SELECT 1 FROM entries e LEFT JOIN shares s ON s.entry_id = e.id
                     WHERE e.trip_id = ? AND (e.paid_by = ? OR s.member_id = ?) LIMIT 1`),
      entries: p(`SELECT id, kind, description, amount, paid_by, split_mode, spent_on, created_at
                  FROM entries WHERE trip_id = ? AND deleted_at IS NULL ORDER BY spent_on DESC, id DESC`),
      shares: p(`SELECT s.entry_id, s.member_id, s.amount FROM shares s
                 JOIN entries e ON e.id = s.entry_id WHERE e.trip_id = ? AND e.deleted_at IS NULL`),
      entry: p("SELECT id, kind, description, amount FROM entries WHERE id = ? AND trip_id = ? AND deleted_at IS NULL"),
      insertEntry: p(`INSERT INTO entries (trip_id, kind, description, amount, paid_by, split_mode, spent_on)
                      VALUES (?, ?, ?, ?, ?, ?, ?)`),
      updateEntry: p(`UPDATE entries SET description = ?, amount = ?, paid_by = ?, split_mode = ?, spent_on = ?
                      WHERE id = ? AND trip_id = ?`),
      clearShares: p("DELETE FROM shares WHERE entry_id = ?"),
      insertShare: p("INSERT INTO shares (entry_id, member_id, amount) VALUES (?, ?, ?)"),
      deleteEntry: p("UPDATE entries SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND trip_id = ?"),
      activity: p("SELECT at, actor, action, detail FROM activity WHERE trip_id = ? ORDER BY id DESC LIMIT 100"),
      insertActivity: p("INSERT INTO activity (trip_id, actor, action, detail) VALUES (?, ?, ?, ?)"),
      ping: p("SELECT 1 AS ok"),
    };
  }

  ping() {
    return this.q.ping.get().ok === 1;
  }

  requireTrip(id) {
    const trip = typeof id === "string" && id.length <= 40 ? this.q.trip.get(id) : undefined;
    if (!trip) throw new HttpError(404, "Trip not found. Check the link.");
    return trip;
  }

  note(tripId, actor, action, detail) {
    this.q.insertActivity.run(tripId, clean(actor, 40) || null, action, detail);
  }

  createTrip({ name, currency, members, actor }) {
    const tripName = clean(name, 80);
    if (!tripName) throw new HttpError(400, "Give the trip a name");
    const cur = /^[A-Z]{3}$/.test(currency ?? "") ? currency : "INR";
    const names = [...new Set((Array.isArray(members) ? members : []).map((m) => clean(m, 40)).filter(Boolean))];
    if (names.length > 50) throw new HttpError(400, "At most 50 people per trip");
    const id = newTripId();
    tx(this.db, () => {
      this.q.insertTrip.run(id, tripName, cur);
      for (const n of names) this.q.insertMember.run(id, n, null);
      this.note(id, actor, "trip.create", `Created “${tripName}” with ${names.length} people`);
    });
    return id;
  }

  renameTrip(tripId, { name, actor }) {
    this.requireTrip(tripId);
    const n = clean(name, 80);
    if (!n) throw new HttpError(400, "Give the trip a name");
    tx(this.db, () => {
      this.q.renameTrip.run(n, tripId);
      this.note(tripId, actor, "trip.rename", `Renamed the trip to “${n}”`);
    });
  }

  addMember(tripId, { name, upi, actor }) {
    this.requireTrip(tripId);
    const n = clean(name, 40);
    if (!n) throw new HttpError(400, "Name is required");
    const members = this.q.members.all(tripId);
    if (members.length >= 50) throw new HttpError(400, "At most 50 people per trip");
    if (members.some((m) => m.name.toLowerCase() === n.toLowerCase())) throw new HttpError(409, `${n} is already on this trip`);
    const u = cleanUpi(upi);
    return tx(this.db, () => {
      const { lastInsertRowid } = this.q.insertMember.run(tripId, n, u);
      this.note(tripId, actor, "member.add", `Added ${n}`);
      return Number(lastInsertRowid);
    });
  }

  updateMember(tripId, memberId, { name, upi, actor }) {
    this.requireTrip(tripId);
    const m = this.q.member.get(memberId, tripId);
    if (!m) throw new HttpError(404, "Person not found");
    const n = clean(name, 40) || m.name;
    const u = upi === undefined ? m.upi : cleanUpi(upi);
    if (n.toLowerCase() !== m.name.toLowerCase() && this.q.members.all(tripId).some((x) => x.name.toLowerCase() === n.toLowerCase())) {
      throw new HttpError(409, `${n} is already on this trip`);
    }
    tx(this.db, () => {
      this.q.updateMember.run(n, u, memberId, tripId);
      const what = [n !== m.name && `renamed ${m.name} to ${n}`, u !== m.upi && `updated UPI for ${n}`].filter(Boolean);
      if (what.length) this.note(tripId, actor, "member.update", what.join(", ").replace(/^./, (c) => c.toUpperCase()));
    });
  }

  removeMember(tripId, memberId, { actor }) {
    this.requireTrip(tripId);
    const m = this.q.member.get(memberId, tripId);
    if (!m) throw new HttpError(404, "Person not found");
    if (this.q.memberUsed.get(tripId, memberId, memberId)) {
      throw new HttpError(409, `${m.name} is part of some expenses. Delete or edit those first.`);
    }
    tx(this.db, () => {
      this.q.deleteMember.run(memberId, tripId);
      this.note(tripId, actor, "member.remove", `Removed ${m.name}`);
    });
  }

  /** Validates an expense body and returns { description, amount, paidBy, mode, date, shares }. */
  #expenseInput(tripId, body) {
    const members = this.q.members.all(tripId);
    const ids = new Set(members.map((m) => m.id));
    const description = clean(body.description, 100);
    if (!description) throw new HttpError(400, "What was it for?");
    const amount = body.amount;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100_000_000_00) throw new HttpError(400, "Enter a valid amount");
    const paidBy = Number(body.paidBy);
    if (!ids.has(paidBy)) throw new HttpError(400, "Who paid?");
    const date = DATE.test(body.date ?? "") ? body.date : new Date().toISOString().slice(0, 10);
    let shares;
    let mode;
    if (body.split?.mode === "exact") {
      mode = "exact";
      const raw = body.split.amounts ?? {};
      shares = Object.entries(raw)
        .map(([id, v]) => ({ memberId: Number(id), amount: Number(v) }))
        .filter((s) => s.amount > 0);
      if (shares.some((s) => !ids.has(s.memberId) || !Number.isSafeInteger(s.amount))) throw new HttpError(400, "Invalid split");
      const sum = shares.reduce((a, s) => a + s.amount, 0);
      if (sum !== amount) throw new HttpError(400, `Split adds up to ${(sum / 100).toFixed(2)}, not ${(amount / 100).toFixed(2)}`);
    } else {
      mode = "equal";
      const who = [...new Set((body.split?.members ?? []).map(Number))].filter((id) => ids.has(id)).sort((a, b) => a - b);
      if (!who.length) throw new HttpError(400, "Pick at least one person to split with");
      const parts = splitEqual(amount, who.length);
      shares = who.map((memberId, i) => ({ memberId, amount: parts[i] }));
    }
    if (!shares.length) throw new HttpError(400, "Pick at least one person to split with");
    const name = (id) => members.find((m) => m.id === id)?.name ?? "?";
    return { description, amount, paidBy, mode, date, shares, payerName: name(paidBy) };
  }

  addExpense(tripId, body) {
    this.requireTrip(tripId);
    const e = this.#expenseInput(tripId, body);
    return tx(this.db, () => {
      const { lastInsertRowid } = this.q.insertEntry.run(tripId, "expense", e.description, e.amount, e.paidBy, e.mode, e.date);
      const id = Number(lastInsertRowid);
      for (const s of e.shares) this.q.insertShare.run(id, s.memberId, s.amount);
      this.note(tripId, body.actor, "expense.add", `Added “${e.description}” ${fmt(e.amount)} paid by ${e.payerName}`);
      return id;
    });
  }

  updateExpense(tripId, entryId, body) {
    this.requireTrip(tripId);
    const old = this.q.entry.get(entryId, tripId);
    if (!old || old.kind !== "expense") throw new HttpError(404, "Expense not found");
    const e = this.#expenseInput(tripId, body);
    tx(this.db, () => {
      this.q.updateEntry.run(e.description, e.amount, e.paidBy, e.mode, e.date, entryId, tripId);
      this.q.clearShares.run(entryId);
      for (const s of e.shares) this.q.insertShare.run(entryId, s.memberId, s.amount);
      const was = old.amount !== e.amount ? ` (was ${fmt(old.amount)})` : "";
      this.note(tripId, body.actor, "expense.edit", `Edited “${e.description}” ${fmt(e.amount)}${was}`);
    });
  }

  addPayment(tripId, { from, to, amount, actor }) {
    this.requireTrip(tripId);
    const a = this.q.member.get(Number(from), tripId);
    const b = this.q.member.get(Number(to), tripId);
    if (!a || !b || a.id === b.id) throw new HttpError(400, "Pick who paid whom");
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new HttpError(400, "Enter a valid amount");
    return tx(this.db, () => {
      const today = new Date().toISOString().slice(0, 10);
      const { lastInsertRowid } = this.q.insertEntry.run(tripId, "payment", `${a.name} paid ${b.name}`, amount, a.id, "exact", today);
      const id = Number(lastInsertRowid);
      this.q.insertShare.run(id, b.id, amount);
      this.note(tripId, actor, "payment.add", `${a.name} paid ${b.name} ${fmt(amount)}`);
      return id;
    });
  }

  deleteEntry(tripId, entryId, { actor }) {
    this.requireTrip(tripId);
    const old = this.q.entry.get(entryId, tripId);
    if (!old) throw new HttpError(404, "Already deleted");
    tx(this.db, () => {
      this.q.deleteEntry.run(entryId, tripId);
      this.note(tripId, actor, `${old.kind}.delete`, `Deleted “${old.description}” ${fmt(old.amount)}`);
    });
  }

  /** Everything the page needs in one read. */
  state(tripId) {
    const trip = this.requireTrip(tripId);
    const members = this.q.members.all(tripId);
    const rows = this.q.entries.all(tripId);
    const shareRows = this.q.shares.all(tripId);
    const byEntry = new Map();
    for (const s of shareRows) {
      if (!byEntry.has(s.entry_id)) byEntry.set(s.entry_id, []);
      byEntry.get(s.entry_id).push({ memberId: s.member_id, amount: s.amount });
    }
    const entries = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      description: r.description,
      amount: r.amount,
      paidBy: r.paid_by,
      splitMode: r.split_mode,
      date: r.spent_on,
      createdAt: r.created_at,
      shares: byEntry.get(r.id) ?? [],
    }));
    const net = balances(members.map((m) => m.id), entries);
    const spent = new Map(members.map((m) => [m.id, 0]));
    let total = 0;
    for (const e of entries) {
      if (e.kind !== "expense") continue;
      total += e.amount;
      for (const s of e.shares) spent.set(s.memberId, (spent.get(s.memberId) ?? 0) + s.amount);
    }
    return {
      trip: { id: trip.id, name: trip.name, currency: trip.currency, createdAt: trip.created_at },
      members: members.map((m) => ({ ...m, balance: net.get(m.id) ?? 0, share: spent.get(m.id) ?? 0 })),
      entries,
      total,
      settlements: settleUp(net),
      activity: this.q.activity.all(tripId),
    };
  }
}

function fmt(minor) {
  return (minor / 100).toLocaleString("en-IN", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 });
}

// Exposed for tests.
export { splitEqual };
