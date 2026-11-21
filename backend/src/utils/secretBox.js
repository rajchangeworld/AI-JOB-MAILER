// AES-256-GCM for secrets kept in the DB (the Gmail App Passwords users connect in Profile).
// Key: SMTP_ENC_KEY in backend/.env — 32 random bytes, base64 (npm run gen-key --prefix backend writes it).
// Stored as { v, iv, tag, data } (base64). The user id is bound in as AAD, so a value copied to another user's
// profile does not decrypt. Nothing here logs, and no error message contains a key, a password or encrypted data.
import crypto from 'node:crypto';

const ALGO = 'aes-256-gcm';

export class SecretBoxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecretBoxError';
    this.code = 'SECRET_BOX';
  }
}

export const KEY_MISSING_MESSAGE = 'Run npm run gen-key --prefix backend first (it adds SMTP_ENC_KEY to backend/.env), then restart the backend';
export const DECRYPT_FAILED_MESSAGE =
  'Could not decrypt the saved Gmail App Password (SMTP_ENC_KEY changed?) — connect your Gmail again in Profile';

/** SMTP_ENC_KEY text → 32-byte Buffer, or null. Accepts base64 (44 chars) or hex (64 chars). */
export function parseEncKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let buf = null;
  if (/^[0-9a-f]{64}$/i.test(s)) buf = Buffer.from(s, 'hex');
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return buf && buf.length === 32 ? buf : null;
}

/** 'set' | 'missing' | 'invalid' — read live from the environment (never the value) */
export const encKeyStatus = (raw = process.env.SMTP_ENC_KEY) => (!String(raw ?? '').trim() ? 'missing' : parseEncKey(raw) ? 'set' : 'invalid');

/** The current key (Buffer) or null */
export const currentKey = () => parseEncKey(process.env.SMTP_ENC_KEY);

/** A new random key, base64 — for npm run gen-key */
export const newEncKey = () => crypto.randomBytes(32).toString('base64');

/** → { v: 1, iv, tag, data } */
export function encryptSecret(plain, key, aad = '') {
  if (!key || key.length !== 32) throw new SecretBoxError(KEY_MISSING_MESSAGE);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** The plain text, or a SecretBoxError (wrong key, other user, changed data) with a readable message */
export function decryptSecret(box, key, aad = '') {
  if (!key || key.length !== 32) throw new SecretBoxError(KEY_MISSING_MESSAGE);
  try {
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(String(box?.iv), 'base64'));
    if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
    decipher.setAuthTag(Buffer.from(String(box?.tag), 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(String(box?.data), 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new SecretBoxError(DECRYPT_FAILED_MESSAGE);
  }
}
