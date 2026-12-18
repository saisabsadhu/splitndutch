// "Continue with Google": the standard OAuth 2.0 authorization-code flow.
// Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (free, from Google Cloud Console).
// The ID token is taken straight from Google's token endpoint over TLS with our
// client secret, so its contents can be trusted without checking the signature.

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OAUTH_COOKIE = "snd_oauth";

export function redirectUri(origin) {
  return `${origin}/api/auth/google/callback`;
}

export function authUrl({ clientId, origin, state }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return `${AUTH_URL}?${q}`;
}

function decodeJwtPayload(jwt) {
  const part = String(jwt ?? "").split(".")[1];
  if (!part) throw new Error("No ID token from Google");
  const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
}

/** Exchanges the code for the user's Google profile: { sub, email, name, picture }. */
export async function exchangeCode({ code, clientId, clientSecret, origin, fetchFn = fetch }) {
  const res = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri(origin), grant_type: "authorization_code" }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google sign-in failed (${data.error ?? res.status})`);
  const claims = decodeJwtPayload(data.id_token);
  if (claims.aud !== clientId) throw new Error("Google sign-in was for a different app");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) throw new Error("Unexpected token issuer");
  if (claims.exp * 1000 < Date.now()) throw new Error("Google sign-in expired, try again");
  if (!claims.email || claims.email_verified !== true) throw new Error("Your Google email isn't verified");
  return { sub: String(claims.sub), email: String(claims.email).toLowerCase(), name: claims.name ?? claims.given_name ?? "", picture: claims.picture ?? null };
}

/** Downloads the Google profile photo (small) to use as the user's picture. Returns null on any problem. */
export async function fetchPicture(url, fetchFn = fetch) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !u.hostname.endsWith(".googleusercontent.com")) return null;
    const res = await fetchFn(url.replace(/=s\d+(-c)?$/, "=s256-c"));
    const mime = (res.headers.get("content-type") ?? "").split(";")[0];
    if (!res.ok || !["image/jpeg", "image/png", "image/webp"].includes(mime)) return null;
    const data = new Uint8Array(await res.arrayBuffer());
    return data.byteLength && data.byteLength <= 300_000 ? { mime, data } : null;
  } catch {
    return null;
  }
}
