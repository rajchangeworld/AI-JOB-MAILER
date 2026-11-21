// Which Gmail account a user sends from and reads replies in:
//   - their own Gmail, connected in Profile ("Sending Gmail"): "Connect with Google" (Gmail API, refresh token) or an
//     App Password (SMTP / IMAP) — both AES-256-GCM encrypted in the DB, or
//   - SMTP_USER from backend/.env — ONLY for app accounts listed in SMTP_FALLBACK_USERS (the server owner).
//     Everyone else has to connect a Gmail before anything is sent.
// Secrets are decrypted only here, only in memory, and never logged, returned or put in an error.
import { env } from '../config/env.js';
import { Profile, gmailMethod } from '../models/Profile.js';
import { SendQueue } from '../models/SendQueue.js';
import { User } from '../models/User.js';
import { createSmtpTransport } from '../utils/mailer.js';
import { maskEmail } from '../utils/mask.js';
import { currentKey, decryptSecret, encKeyStatus, encryptSecret, KEY_MISSING_MESSAGE } from '../utils/secretBox.js';
import { connectImap } from './imapClient.js';
import { forgetAccessToken } from './google.js';
import { gmailTransport } from './gmailApi.js';

export const GMAIL_SMTP = { host: 'smtp.gmail.com', port: 465 };

export const GMAIL_MESSAGES = {
  auth: 'App Password is wrong or was deleted — create a new one (Google Account → Security → 2-Step Verification → App passwords)',
  network: "Couldn't reach Gmail — check your internet connection",
  throttled: 'Gmail is blocking logins for a while (too many attempts) — try again in a few minutes',
  other: (code) => `Gmail login check failed (${code || 'error'}) — try again in a bit`,
  noKey: KEY_MISSING_MESSAGE,
  sendAuthFailed: 'Gmail login failed — connect your Gmail again in Profile',
  googleExpired: 'Google access expired — press "Connect with Google" again in Profile',
  noGmail: 'Connect your Gmail in Profile first — emails go out from your own Gmail',
  repliesOff: 'Replies off for this Gmail — reconnect with "Show replies in the app" on',
  fallback: (masked) => `Emails will go from ${masked || 'SMTP_USER (backend/.env)'} for now — connect your Gmail in Profile`,
};

// Swappable for unit tests (fake SMTP transports, fake IMAP login)
const realDeps = {
  createTransport: ({ user, pass }) => createSmtpTransport({ ...GMAIL_SMTP, user, pass }),
  imapLogin: async ({ user, pass }) => {
    if (env.IMAP_FAKE) return;
    const client = await connectImap({ host: env.IMAP_HOST, port: env.IMAP_PORT, user, pass });
    await client.close();
  },
  // may this user send from SMTP_USER? Only app logins listed in SMTP_FALLBACK_USERS
  fallbackAllowed: async (userId) => {
    if (!env.SMTP_FALLBACK_USERS.length) return false;
    const u = await User.findById(userId).select('email').lean();
    return Boolean(u?.email && env.SMTP_FALLBACK_USERS.includes(String(u.email).toLowerCase()));
  },
};
const deps = { ...realDeps };
export function __setMailAccountDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

/** The AES-GCM "additional data": a password encrypted for one user doesn't decrypt for another */
export const gmailAad = (userId) => `gmail:${String(userId)}`;
const googleAad = (userId) => `gmail-google:${String(userId)}`;
const accessKey = (userId) => `gmail:${String(userId)}`;

/** Gmail shows App Passwords as "abcd efgh ijkl mnop" → "abcdefghijklmnop", or null when it isn't 16 characters */
export function normalizeAppPassword(input) {
  const v = String(input ?? '').replace(/\s+/g, '');
  return /^[A-Za-z0-9]{16}$/.test(v) ? v : null;
}

const NETWORK = ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ENOTFOUND', 'EDNS', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE'];

/** SMTP / IMAP login error → { kind: 'auth' | 'network' | 'throttled' | 'other', message }. Never the server's text. */
export function classifyLoginError(err) {
  const code = String(err?.code || '');
  const rc = Number(err?.responseCode) || 0;
  const text = `${err?.response || ''} ${err?.message || ''}`;
  const enhanced = String(err?.response || '').match(/\b[245]\.\d\.\d{1,3}\b/)?.[0] || '';
  if (rc === 454 || enhanced === '4.7.0') return { kind: 'throttled', message: GMAIL_MESSAGES.throttled };
  if (err?.authenticationFailed || code === 'EAUTH' || rc === 535 || rc === 534 || /5\.7\.8|5\.7\.9|BadCredentials|AUTHENTICATIONFAILED/i.test(text)) {
    return { kind: 'auth', message: GMAIL_MESSAGES.auth };
  }
  if (NETWORK.includes(code) || /timeout|timed out|getaddrinfo|ECONN|socket hang up/i.test(text)) return { kind: 'network', message: GMAIL_MESSAGES.network };
  return { kind: 'other', message: GMAIL_MESSAGES.other(code || rc || err?.serverResponseCode) };
}

/**
 * "Connect & test": can this address + App Password log in to Gmail SMTP (smtp.gmail.com:465, verify — nothing is
 * sent) and IMAP (imap.gmail.com:993, login + logout)? → { ok: true } | { ok: false, kind, message, step }
 */
export async function testGmailLogin({ user, pass }) {
  const transport = deps.createTransport({ user, pass });
  try {
    await transport.verify();
  } catch (err) {
    return { ok: false, step: 'smtp', ...classifyLoginError(err) };
  } finally {
    transport.close?.();
  }
  try {
    await deps.imapLogin({ user, pass });
  } catch (err) {
    return { ok: false, step: 'imap', ...classifyLoginError(err) };
  }
  return { ok: true };
}

/** Encrypt an App Password for this user's profile (throws a readable error when SMTP_ENC_KEY is missing) */
export const sealPassword = (userId, pass) => encryptSecret(pass, currentKey(), gmailAad(userId));
/** Encrypt a Google refresh token for this user's profile */
export const sealRefreshToken = (userId, token) => encryptSecret(token, currentKey(), googleAad(userId));

/** The stored Google refresh token (for revoke on disconnect / reconnect), or null */
export async function storedRefreshToken(userId) {
  const p = await Profile.findOne({ user: userId }).select('+gmail.tokenEnc').lean();
  if (!p?.gmail?.tokenEnc?.data) return null;
  try {
    return decryptSecret(p.gmail.tokenEnc, currentKey(), googleAad(userId));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- per-user account (cached)

const cache = new Map(); // userId → { sig, account }

/**
 * The account `userId` sends from:
 *   { source: 'profile', method, address, ok: true, transport, getAuth?, gmailClient?, repliesEnabled }   their own Gmail
 *   { source: 'profile', method, address, ok: false, reason, message }   connected, but can't be used right now
 *   { source: 'env', address }    not connected, owner (SMTP_FALLBACK_USERS) → SMTP_USER (readiness: the send
 *                                 worker's SMTP_USER check)
 *   { source: 'none', ok: false, reason: 'no_gmail', message }   not connected, not the owner → nothing is sent
 * App Password: `transport` = SMTP, `getAuth()` → { user, pass } for IMAP (a function, so the password never ends up
 * in JSON or a log line). Google: `transport` = Gmail API (users.messages.send), `gmailClient` for read-only replies.
 */
export async function sendingAccount(userId) {
  const key = String(userId);
  const p = await Profile.findOne({ user: userId }).select('+gmail.passEnc +gmail.tokenEnc').lean();
  const g = p?.gmail;
  const method = gmailMethod(g);
  const sealed = method === 'google' ? g?.tokenEnc : g?.passEnc;
  if (!g?.address || !sealed?.data) {
    drop(key);
    if (await deps.fallbackAllowed(userId)) return { source: 'env', address: String(env.SMTP.user || '').toLowerCase() };
    return { source: 'none', address: '', ok: false, reason: 'no_gmail', message: GMAIL_MESSAGES.noGmail };
  }
  const base = { source: 'profile', method, address: g.address, repliesEnabled: method === 'google' ? Boolean(g.repliesEnabled) : true };
  if (g.status === 'auth_failed') {
    drop(key);
    return { ...base, ok: false, reason: 'gmail_auth', message: method === 'google' ? GMAIL_MESSAGES.googleExpired : GMAIL_MESSAGES.sendAuthFailed };
  }
  const sig = `${method}|${g.address}|${sealed.iv}`; // a new password / token = a new iv
  const hit = cache.get(key);
  if (hit?.sig === sig) return hit.account;
  drop(key);
  if (encKeyStatus() !== 'set') return { ...base, ok: false, reason: 'no_key', message: GMAIL_MESSAGES.noKey };
  let secret;
  try {
    secret = decryptSecret(sealed, currentKey(), method === 'google' ? googleAad(userId) : gmailAad(userId));
  } catch (err) {
    return { ...base, ok: false, reason: 'decrypt', message: err.message };
  }
  let account;
  if (method === 'google') {
    const transport = gmailTransport({ cacheKey: accessKey(userId), refreshToken: secret, canRead: base.repliesEnabled });
    account = { ...base, ok: true, transport, gmailClient: transport.client };
  } else {
    account = {
      ...base,
      ok: true,
      transport: deps.createTransport({ user: g.address, pass: secret }),
      getAuth: () => ({ user: g.address, pass: secret }),
    };
  }
  cache.set(key, { sig, account });
  return account;
}

function drop(key) {
  const hit = cache.get(key);
  if (hit) hit.account.transport?.close?.();
  cache.delete(key);
  forgetAccessToken(`gmail:${key}`);
}

/** Forget the cached transport (password changed, disconnected, login failed) */
export const resetAccount = (userId) => drop(String(userId));

/**
 * Gmail said no (wrong App Password, or Google access expired / removed — invalid_grant, 401) while sending or reading
 * → the user must connect again; only their own queue pauses (smtp_auth). Nobody else is affected.
 */
export async function markGmailAuthFailed(userId) {
  resetAccount(userId);
  const p = await Profile.findOne({ user: userId }).select('gmail.method gmail.address').lean();
  const message = gmailMethod(p?.gmail) === 'google' ? GMAIL_MESSAGES.googleExpired : GMAIL_MESSAGES.sendAuthFailed;
  await Profile.updateOne({ user: userId, 'gmail.address': { $nin: ['', null] } }, { $set: { 'gmail.status': 'auth_failed', 'gmail.lastError': message } });
  await SendQueue.updateOne({ user: userId }, { $set: { paused: true, pausedReason: 'smtp_auth', pausedUntil: null } }, { upsert: true });
  return message;
}

/** For logs and the UI */
export const accountLabel = (account) => maskEmail(account?.address);

export function __resetAccounts() {
  for (const key of [...cache.keys()]) drop(key);
}
