import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";

test("a database from the link-only version upgrades in place", () => {
  const file = join(mkdtempSync(join(tmpdir(), "snd-")), "old.db");
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE trips (id TEXT PRIMARY KEY, name TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'INR', created_at TEXT NOT NULL DEFAULT '2026-12-17');
    CREATE TABLE members (id INTEGER PRIMARY KEY, trip_id TEXT NOT NULL, name TEXT NOT NULL, upi TEXT, created_at TEXT NOT NULL DEFAULT '');
    CREATE TABLE entries (id INTEGER PRIMARY KEY, trip_id TEXT NOT NULL, kind TEXT NOT NULL, description TEXT NOT NULL, amount INTEGER NOT NULL,
      paid_by INTEGER NOT NULL, split_mode TEXT NOT NULL DEFAULT 'equal', spent_on TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '', deleted_at TEXT);
    CREATE TABLE shares (entry_id INTEGER NOT NULL, member_id INTEGER NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY (entry_id, member_id));
    CREATE TABLE activity (id INTEGER PRIMARY KEY, trip_id TEXT NOT NULL, at TEXT NOT NULL DEFAULT '', actor TEXT, action TEXT NOT NULL, detail TEXT NOT NULL);
    INSERT INTO trips (id, name) VALUES ('OldTrip123456', 'Goa');
    INSERT INTO members (id, trip_id, name) VALUES (1, 'OldTrip123456', 'Asha'), (2, 'OldTrip123456', 'Ben');
    INSERT INTO entries (id, trip_id, kind, description, amount, paid_by, spent_on) VALUES (1, 'OldTrip123456', 'expense', 'Villa', 1000, 1, '2026-12-17');
    INSERT INTO shares VALUES (1, 1, 500), (1, 2, 500);
  `);
  old.close();

  const store = openDb(file);
  const id = store.createUser({ email: "a@example.com", name: "Asha", pass: "x" });
  const asha = store.user(id);
  // The old trip link works as an invite until someone joins…
  const info = store.joinInfo("OldTrip123456", asha);
  assert.deepEqual(info.spots.map((s) => s.name), ["Asha", "Ben"]);
  store.join("OldTrip123456", asha, { memberId: 1 });
  const s = store.state("OldTrip123456", asha);
  assert.equal(s.trip.isOwner, true);
  assert.deepEqual(s.members.map((m) => m.balance), [500, -500]);
  assert.deepEqual(s.entries[0].payers, [{ memberId: 1, amount: 1000 }]);
  // …then the trip is private.
  const eve = store.user(store.createUser({ email: "e@example.com", name: "Eve", pass: "x" }));
  assert.throws(() => store.joinInfo("OldTrip123456", eve), /isn't valid/);
  // Re-opening does not re-run migrations.
  assert.doesNotThrow(() => openDb(file));
});
