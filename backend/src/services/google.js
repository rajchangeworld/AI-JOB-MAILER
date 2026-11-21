// Google OAuth 2.0 + OpenID Connect with plain fetch (no SDK): consent URL, code exchange (PKCE), id_token
// verification against Google's public keys, access tokens from refresh tokens (cached in memory), revoke.
// Never logs or returns a code, token, id_token or the client secret; errors carry a short code only.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export const GOOGLE_URLS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  certs: 'https://www.googleapis.com/oauth2/v3/certs',
  revoke: 'https://oauth2.googleapis.com/revoke',
};
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
export const SCOPES = {
  login: ['openid', 'email', 'profile'],
  send: 'https://www.googleapis.com/auth/gmail.send',
  read: 'https://www.googleapis.com/auth/gmail.readonly',
};

// Swappable for unit tests: a fake Google (token endpoint, certs, Gmail API, revoke) and a fake clock
const realDeps = { fetch: (url, init) => fetch(url, init), now: () => Date.now() };
const deps = { ...realDeps };
export function __setGoogleDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}
export const googleFetch = (url, init) => deps.fetch(url, init);
export const googleNow = () => deps.now();

/** `code`: short, safe to show / log (never a token) */
export class GoogleError extends Error {
  constructor(code, message = 'Google sign-in failed') {
    super(message);
    this.name = 'GoogleError';
    this.code = code;
  }
}

const form = (fields) => new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/**
 * The consent screen URL. `offline` → access_type=offline + prompt=consent (a refresh token every time).
 */
export function authUrl({ scopes, state, challenge, nonce, offline = false, loginHint }) {
  const url = new URL(GOOGLE_URLS.auth);
  url.search = form({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    nonce,
    access_type: offline ? 'offline' : undefined,
    prompt: offline ? 'consent' : 'select_account',
    login_hint: loginHint,
  }).toString();
  return url.toString();
}

async function tokenRequest(fields) {
  let res;
  let json;
  try {
    res = await deps.fetch(GOOGLE_URLS.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...fields }).toString(),
    });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new GoogleError('network', "Couldn't reach Google — check your internet connection");
  }
  if (!res.ok) {
    const code = String(json?.error || '');
    if (code === 'invalid_grant') throw new GoogleError('invalid_grant', 'Google access expired or was removed');
    if (code === 'invalid_client' || code === 'unauthorized_client') throw new GoogleError('client', 'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are wrong');
    throw new GoogleError('token', `Google token error (${code || res.status})`);
  }
  return json;
}

/** Authorization code → { idToken, accessToken, refreshToken?, expiresIn, scope } (PKCE verifier required) */
export async function exchangeCode({ code, verifier }) {
  const j = await tokenRequest({ code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: env.GOOGLE_REDIRECT_URI });
  return { idToken: j.id_token, accessToken: j.access_token, refreshToken: j.refresh_token || null, expiresIn: Number(j.expires_in) || 3600, scope: String(j.scope || '') };
}

// ---------------------------------------------------------------- id_token

let jwks = { keys: [], until: 0 };
async function googleKey(kid) {
  const find = () => jwks.keys.find((k) => k.kid === kid);
  if (!find() || jwks.until <= deps.now()) {
    let res;
    try {
      res = await deps.fetch(GOOGLE_URLS.certs, { headers: { Accept: 'application/json' } });
    } catch {
      throw new GoogleError('network', "Couldn't reach Google — check your internet connection");
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(json.keys)) throw new GoogleError('certs', 'Could not load Google sign-in keys');
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers?.get?.('cache-control') || '')?.[1]) || 3600;
    jwks = { keys: json.keys, until: deps.now() + Math.min(maxAge, 24 * 3600) * 1000 };
  }
  const jwk = find();
  if (!jwk) throw new GoogleError('id_token_key', 'Unknown Google signing key');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/**
 * Verifies a Google id_token: RS256 signature with Google's keys, aud = our client id, iss = Google, not expired,
 * the nonce we sent, and email_verified = true. → the claims { sub, email, name, … } or a GoogleError.
 */
export async function verifyIdToken(idToken, { nonce }) {
  const decoded = jwt.decode(String(idToken || ''), { complete: true });
  if (!decoded?.header || decoded.header.alg !== 'RS256' || !decoded.header.kid) throw new GoogleError('id_token', 'Google sign-in could not be verified');
  const key = await googleKey(decoded.header.kid);
  let claims;
  try {
    claims = jwt.verify(idToken, key, {
      algorithms: ['RS256'],
      audience: env.GOOGLE_CLIENT_ID,
      issuer: GOOGLE_ISSUERS,
      clockTolerance: 60,
      clockTimestamp: Math.floor(deps.now() / 1000),
    });
  } catch (err) {
    const why = /audience/i.test(err.message) ? 'id_token_aud' : /issuer/i.test(err.message) ? 'id_token_iss' : err.name === 'TokenExpiredError' ? 'id_token_exp' : 'id_token';
    throw new GoogleError(why, 'Google sign-in could not be verified');
  }
  if (!nonce || claims.nonce !== nonce) throw new GoogleError('nonce', 'Google sign-in could not be verified');
  if (claims.email_verified !== true && claims.email_verified !== 'true') throw new GoogleError('email_unverified', 'This Google account has no verified email');
  if (!claims.sub || !claims.email) throw new GoogleError('id_token', 'Google sign-in could not be verified');
  return claims;
}

// ---------------------------------------------------------------- access tokens (Connect with Google)

const accessCache = new Map(); // key → { token, until }

/** A fresh access token from a refresh token, cached until it expires (memory only) */
export async function accessTokenFor(cacheKey, refreshToken) {
  const hit = accessCache.get(cacheKey);
  if (hit && hit.until > deps.now()) return hit.token;
  const j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
  if (!j.access_token) throw new GoogleError('token', 'Google returned no access token');
  accessCache.set(cacheKey, { token: j.access_token, until: deps.now() + ((Number(j.expires_in) || 3600) - 60) * 1000 });
  return j.access_token;
}
export const forgetAccessToken = (cacheKey) => accessCache.delete(cacheKey);

/** Revokes a refresh (or access) token at Google. → true when Google confirmed (or it was already invalid) */
export async function revokeToken(token) {
  if (!token) return false;
  try {
    const res = await deps.fetch(GOOGLE_URLS.revoke, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ token }).toString(),
    });
    return res.ok || res.status === 400; // 400 invalid_token = it was already revoked / expired
  } catch {
    return false;
  }
}

export function __resetGoogle() {
  accessCache.clear();
  jwks = { keys: [], until: 0 };
}
