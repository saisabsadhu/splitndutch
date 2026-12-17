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
