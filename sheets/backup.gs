/**
 * SplitnDutch → Google Sheets backup.
 *
 * 1. Create a new Google Sheet (it will hold one tab per trip).
 * 2. Extensions → Apps Script, delete what's there, paste this file, Save.
 * 3. Project Settings → Script properties → add SECRET with a long random value.
 * 4. Deploy → New deployment → type "Web app", Execute as: Me, Who has access: Anyone.
 *    Copy the web app URL.
 * 5. Give the app the URL and secret (see README: SHEETS_WEBHOOK_URL / SHEETS_SECRET).
 *
 * It also sends the app's emails (welcome notes, password resets) from this
 * Google account with MailApp, within Google's free daily limit (about 100).
 * After pasting a new version: Deploy -> Manage deployments -> edit (pencil) ->
 * Version: New version -> Deploy, so the same URL keeps working.
 *
 * The app sends a trip about 15 seconds after any change. Each trip tab is
 * rewritten in full, so it always mirrors the app (edits made there are
 * overwritten; it's a copy, not a second place to edit).
 *
 * The "Activity log" tab is different: new events (who added, edited, deleted
 * or paid what, and when) are only ever appended, never rewritten. If the app
 * ever loses data, this log still has the full history.
 */
function doPost(e) {
  var body = JSON.parse(e.postData.contents);
  var secret = PropertiesService.getScriptProperties().getProperty("SECRET");
  if (!secret || body.secret !== secret) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "bad secret" }));
  }
  // Email (welcome notes, password resets), sent from this Google account's Gmail.
  if (body.mail) return sendMail(body.mail);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (body.deleted) {
      var old = findTab(ss, body.deleted);
      if (old) {
        appendLog(ss, old.getName(), [{ at: new Date().toISOString(), who: "", action: "trip.delete", detail: "Trip deleted" }]);
        old.setName(("Deleted " + old.getName()).slice(0, 99));
      }
    } else if (body.trip) {
      writeTrip(ss, body.trip);
      logNew(ss, body.trip);
    }
  } finally {
    lock.releaseLock();
  }
  return ContentService.createTextOutput(JSON.stringify({ ok: true }));
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj));
}

function sendMail(m) {
  var to = String(m.to || "");
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) return reply({ ok: false, error: "bad address" });
  if (MailApp.getRemainingDailyQuota() < 1) return reply({ ok: false, error: "daily email limit reached" });
  MailApp.sendEmail({ to: to, subject: String(m.subject || "").slice(0, 200), body: String(m.body || ""), name: "SplitnDutch" });
  return reply({ ok: true, mailed: true });
}

var LOG_TAB = "Activity log";
var safe = function (v) { return typeof v === "string" && /^[=+\-@]/.test(v) ? "'" + v : v; };

/** Appends only the events this sheet hasn't seen yet (remembered per trip). */
function logNew(ss, t) {
  var props = PropertiesService.getScriptProperties();
  var key = "seen_" + t.id;
  var seen = Number(props.getProperty(key) || 0);
  var fresh = (t.log || []).filter(function (a) { return a.id > seen; });
  if (!fresh.length) return;
  appendLog(ss, t.name + " [" + t.id.slice(0, 6) + "]", fresh);
  props.setProperty(key, String(fresh[fresh.length - 1].id));
}

function appendLog(ss, tripLabel, events) {
  var sh = ss.getSheetByName(LOG_TAB);
  if (!sh) {
    sh = ss.insertSheet(LOG_TAB, 0);
    sh.getRange(1, 1, 1, 5).setValues([["When (IST)", "Trip", "Who", "What happened", "Type"]]).setFontWeight("bold").setBackground("#e3f3ec");
    sh.setFrozenRows(1);
  }
  var tz = "Asia/Kolkata";
  var rows = events.map(function (a) {
    return [Utilities.formatDate(new Date(a.at), tz, "yyyy-MM-dd HH:mm:ss"), safe(tripLabel), safe(a.who || "—"), safe(a.detail), a.action];
  });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, 5).setValues(rows);
  sh.autoResizeColumns(1, 5);
}

function findTab(ss, tripId) {
  var tag = "[" + tripId.slice(0, 6) + "]";
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) if (sheets[i].getName().indexOf(tag) !== -1) return sheets[i];
  return null;
}

function writeTrip(ss, t) {
  var name = (t.name.replace(/[\[\]\*\?\/\\:]/g, " ").slice(0, 80) + " [" + t.id.slice(0, 6) + "]");
  var sh = findTab(ss, t.id) || ss.insertSheet(name);
  if (sh.getName() !== name) sh.setName(name);
  sh.clear();

  var rows = [];
  rows.push(["Trip", t.name, "Currency", t.currency, "Total spent", Number(t.total), "Updated", t.updatedAt]);
  rows.push([]);
  rows.push(["Person", "Paid", "Share of costs", "Balance (+ gets back, − owes)", "UPI"]);
  t.members.forEach(function (m) { rows.push([m.name, Number(m.paid), Number(m.share), Number(m.balance), m.upi]); });
  rows.push([]);
  rows.push(["Settle up: from", "to", "amount"]);
  t.settleUp.forEach(function (s) { rows.push([s.from, s.to, Number(s.amount)]); });
  if (!t.settleUp.length) rows.push(["Everyone is settled up"]);
  rows.push([]);
  var head = rows.length + 1;
  rows.push(["Date", "Type", "Description", "Category", "Amount", "Paid by", "Split", "Shares", "Note"]);
  t.entries.forEach(function (e) {
    rows.push([e.date, e.type, e.description, e.category, Number(e.amount), e.paidBy, e.split, e.shares, e.note]);
  });

  rows.push([]);
  var histHead = rows.length + 1;
  rows.push(["History (newest first)", "Who", "What happened"]);
  (t.log || []).slice().reverse().slice(0, 300).forEach(function (a) {
    rows.push([Utilities.formatDate(new Date(a.at), "Asia/Kolkata", "yyyy-MM-dd HH:mm"), a.who || "—", a.detail]);
  });

  var width = 9;
  // Text starting with = + - @ would run as a formula, so it's kept as plain text (see safe()).
  var grid = rows.map(function (r) { var x = r.map(safe); while (x.length < width) x.push(""); return x; });
  sh.getRange(1, 1, grid.length, width).setValues(grid);
  sh.getRange(1, 1, 1, width).setFontWeight("bold");
  sh.getRange(3, 1, 1, 5).setFontWeight("bold").setBackground("#e3f3ec");
  sh.getRange(head, 1, 1, width).setFontWeight("bold").setBackground("#e3f3ec");
  sh.getRange(histHead, 1, 1, 3).setFontWeight("bold").setBackground("#e3f3ec");
  sh.setFrozenRows(0);
  sh.autoResizeColumns(1, width);
}
