// Phone/browser notifications with the standard Web Push protocol (free; no third-party service).
// We send an empty "tickle"; the service worker then fetches the newest notification
// from /api/notifications and shows it. Empty pushes need no payload encryption,
// only a VAPID signature (ES256) so the push service knows who's sending.
//
// Keys: VAPID_PUBLIC_KEY (65-byte uncompressed P-256 point) and VAPID_PRIVATE_KEY
// (32-byte private scalar), both base64url. `npm run vapid` makes a pair.
import { log, errorFields } from "./log.js";

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

let keyCache = null;
async function signingKey(publicKey, privateKey) {
  if (keyCache?.id === publicKey + privateKey) return keyCache.key;
  const pub = unb64url(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("VAPID_PUBLIC_KEY must be an uncompressed P-256 key");
  const jwk = { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)), d: privateKey, ext: true };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  keyCache = { id: publicKey + privateKey, key };
  return key;
}

/** The Authorization header for one push service (audience = its origin). */
export async function vapidHeader(endpoint, { publicKey, privateKey, subject }) {
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const aud = new URL(endpoint).origin;
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await signingKey(publicKey, privateKey), new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${publicKey}`;
}

/** Only real push services, so a stored endpoint can't make us call arbitrary URLs. */
export function allowedEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== "https:") return false;
    return /(^|\.)(googleapis\.com|mozilla\.com|mozaws\.net|push\.apple\.com|notify\.windows\.com)$/.test(u.hostname);
  } catch {
    return false;
  }
}

/** Buzzes every queued user's devices. Gone subscriptions (404/410) are removed. */
export async function pushNotifications(store, { publicKey, privateKey, subject, fetchFn = fetch }) {
  if (!publicKey || !privateKey) return 0;
  let sent = 0;
  for (const { userId, endpoints } of store.pendingPushes()) {
    for (const endpoint of endpoints) {
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: { Authorization: await vapidHeader(endpoint, { publicKey, privateKey, subject }), TTL: "86400", Urgency: "normal", "Content-Length": "0" },
        });
        if (res.status === 404 || res.status === 410) store.removePushSub(endpoint);
        else if (res.status >= 400) log.warn("push refused", { status: res.status, host: new URL(endpoint).hostname });
        else sent++;
      } catch (err) {
        log.warn("push failed", errorFields(err));
      }
    }
    store.pushDone(userId); // a missed buzz isn't worth retrying; the bell still shows it
  }
  if (sent) log.info("push sent", { count: sent });
  return sent;
}

/** Makes a new VAPID key pair (run once: `npm run vapid`). */
export async function generateVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return { publicKey: b64url(raw), privateKey: jwk.d };
}
