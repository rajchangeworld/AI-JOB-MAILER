// OAuth "state" for Google sign-in / Connect with Google: one signed, httpOnly, 10-minute cookie that holds the
// state value, the PKCE code_verifier, the OpenID nonce and what the flow is for. Signed with a key derived from
// JWT_ACCESS_SECRET (HMAC-SHA256), so it can't be forged or changed; single use (cleared at the callback).
import crypto from 'node:crypto';
import { env } from '../config/env.js';

export const STATE_COOKIE = 'ajm_gstate';
export const STATE_TTL_MS = 10 * 60_000;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const hmacKey = () => crypto.createHash('sha256').update(`ajm-google-oauth-state:${env.JWT_ACCESS_SECRET}`).digest();
const sign = (body) => b64u(crypto.createHmac('sha256', hmacKey()).update(body).digest());

export const randomValue = (bytes = 32) => b64u(crypto.randomBytes(bytes));

/** PKCE (RFC 7636, S256): { verifier, challenge } */
export function newPkce() {
  const verifier = randomValue(32); // 43 chars
  return { verifier, challenge: pkceChallenge(verifier) };
}
export const pkceChallenge = (verifier) => b64u(crypto.createHash('sha256').update(String(verifier)).digest());

/** payload → cookie value "<base64url JSON>.<signature>" (expires in 10 min) */
export function sealState(payload, now = Date.now()) {
  const body = b64u(JSON.stringify({ ...payload, exp: now + STATE_TTL_MS }));
  return `${body}.${sign(body)}`;
}

/** cookie value → payload, or null (missing, forged, changed or expired) */
export function openState(value, now = Date.now()) {
  const [body, sig] = String(value || '').split('.');
  if (!body || !sig) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || !(payload.exp > now)) return null;
  return payload;
}

/** Constant-time compare of two strings */
export function sameValue(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

// SameSite=Lax: Google sends the browser back with a top-level GET, which Lax cookies are sent with.
// Path: only the callback (/api/auth/google/callback) ever needs it.
export const stateCookieOptions = () => ({
  httpOnly: true,
  secure: env.COOKIE_SECURE,
  sameSite: 'lax',
  path: '/api/auth/google',
  maxAge: STATE_TTL_MS,
});
