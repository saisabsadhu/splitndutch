// Optional backup of every trip to a Google Sheet.
// Changes queue the trip; a moment later the queue is sent to a Google Apps Script
// web app (see sheets/backup.gs), which writes one tab per trip.
import { log, errorFields } from "./log.js";

export const BACKUP_DELAY_MS = 15_000;

/** Sends every queued trip. Returns how many were sent; throws if any failed (so the caller retries). */
export async function pushBackups(store, { url, secret, fetchFn = fetch }) {
  if (!url) return 0;
  let sent = 0;
  let failed = 0;
  for (const tripId of store.pendingBackups()) {
    const trip = store.snapshot(tripId);
    const payload = trip ? { secret, trip } : { secret, deleted: tripId };
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "manual", // Apps Script answers with a redirect after it has run
      });
      if (res.status >= 400) throw new Error(`Sheets backup answered ${res.status}`);
      await checkReply(res, fetchFn);
      store.backupDone(tripId);
      sent++;
    } catch (err) {
      failed++;
      log.warn("sheet backup failed", { trip: tripId.slice(0, 6), ...errorFields(err) });
    }
  }
  if (sent) log.info("sheet backup sent", { trips: sent });
  if (failed) throw new Error(`${failed} trip backups failed`);
  return sent;
}

/**
 * The script answers {"ok":false,"error":"bad secret"} with a normal status when the
 * secret doesn't match, so read its reply. Apps Script puts the reply behind a redirect
 * to script.googleusercontent.com; only that host is followed.
 */
async function checkReply(res, fetchFn) {
  let reply = res;
  const to = res.headers.get("location");
  if (res.status >= 300 && res.status < 400) {
    if (!to) return null;
    const u = new URL(to);
    if (u.protocol !== "https:" || u.hostname !== "script.googleusercontent.com") return null;
    reply = await fetchFn(u.href, { redirect: "manual" });
  }
  const text = await reply.text().catch(() => "");
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    return null; // not our JSON (e.g. a Google page); the status check above already passed
  }
  if (data && data.ok === false) throw new Error(`Sheet script refused the backup: ${data.error ?? "unknown error"}`);
  return data;
}

/**
 * Sends queued emails through the same Google script (MailApp, from the owner's Gmail;
 * about 100 a day on a free account). Throws if any failed, so the caller retries.
 */
export async function pushMail(store, { url, secret, fetchFn = fetch }) {
  if (!url) return 0;
  let sent = 0;
  let failed = 0;
  for (const m of store.pendingMail()) {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, mail: { to: m.to_addr, subject: m.subject, body: m.body } }),
        redirect: "manual",
      });
      if (res.status >= 400) throw new Error(`Mail script answered ${res.status}`);
      const data = await checkReply(res, fetchFn);
      // An older copy of the script ignores "mail" and says only {ok:true}.
      if (data && data.mailed !== true) throw new Error("The Sheet script can't send email yet: paste the latest script and deploy a new version");
      store.mailDone(m.id);
      sent++;
    } catch (err) {
      failed++;
      const dropped = store.mailFailed(m.id, m.tries);
      log.warn(dropped ? "email dropped after retries" : "email failed", { kind: m.kind, ...errorFields(err) });
    }
  }
  if (sent) log.info("email sent", { count: sent });
  if (failed) throw new Error(`${failed} emails failed`);
  return sent;
}
