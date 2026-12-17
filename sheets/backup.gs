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
 * The app sends a trip about 15 seconds after any change. Each tab is rewritten
 * in full, so the sheet always mirrors the app. Edits made in the sheet are
 * overwritten on the next change; it's a copy, not a second place to edit.
 */
function doPost(e) {
  var body = JSON.parse(e.postData.contents);
  var secret = PropertiesService.getScriptProperties().getProperty("SECRET");
  if (!secret || body.secret !== secret) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "bad secret" }));
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (body.deleted) {
      var old = findTab(ss, body.deleted);
      if (old) old.setName(("Deleted " + old.getName()).slice(0, 99));
    } else if (body.trip) {
      writeTrip(ss, body.trip);
    }
  } finally {
    lock.releaseLock();
  }
  return ContentService.createTextOutput(JSON.stringify({ ok: true }));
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

  var width = 9;
  // Text starting with = + - @ would run as a formula, so keep it as plain text.
  var safe = function (v) { return typeof v === "string" && /^[=+\-@]/.test(v) ? "'" + v : v; };
  var grid = rows.map(function (r) { var x = r.map(safe); while (x.length < width) x.push(""); return x; });
  sh.getRange(1, 1, grid.length, width).setValues(grid);
  sh.getRange(1, 1, 1, width).setFontWeight("bold");
  sh.getRange(3, 1, 1, 5).setFontWeight("bold").setBackground("#e3f3ec");
  sh.getRange(head, 1, 1, width).setFontWeight("bold").setBackground("#e3f3ec");
  sh.setFrozenRows(0);
  sh.autoResizeColumns(1, width);
}
