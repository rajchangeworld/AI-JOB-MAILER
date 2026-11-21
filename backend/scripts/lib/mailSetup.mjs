// Pure helpers for scripts/setup-mail.mjs (unit-tested in test/setup-mail.test.mjs).
// Nothing here prints anything, and no returned report ever contains a value.
import fs from 'node:fs';

export const MAIL_KEYS = ['SMTP_USER', 'SMTP_PASS', 'SEND_MODE', 'SEND_TEST_TO'];
export const APP_PASSWORD_URL = 'https://myaccount.google.com/apppasswords';

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
export const isEmail = (v) => EMAIL_RE.test(String(v || '').trim()) && String(v).trim().length <= 254;
export const normEmail = (v) => String(v || '').trim().toLowerCase();

/** Gmail shows App Passwords as "abcd efgh ijkl mnop" → "abcdefghijklmnop", or null if it isn't 16 letters */
export function normalizeAppPassword(input) {
  const v = String(input || '').replace(/\s+/g, '').toLowerCase();
  return /^[a-z]{16}$/.test(v) ? v : null;
}

/**
 * Sets KEY=value for `updates` in .env text.
 * - lines that define a key (empty or not, with or without "export ") are replaced in place — all of them
 * - keys that aren't there are appended at the end (after making sure the file ends with a newline)
 * - every other line stays byte-for-byte the same, including its own line ending; a UTF-8 BOM is kept
 * - new lines use the file's line ending (CRLF if the file uses CRLF)
 * `comment` = the line written above appended keys.
 * @returns {{ text: string, replaced: Record<string, number[]>, appended: string[] }}  (line numbers, never values)
 */
export function upsertEnvKeys(text, updates, { comment = '# Gmail sending (npm run setup-mail)' } = {}) {
  let src = String(text ?? '');
  const bom = src.charCodeAt(0) === 0xfeff ? '﻿' : '';
  if (bom) src = src.slice(1);
  const eol = /\r\n/.test(src) ? '\r\n' : '\n';

  // lines WITH their own terminator, so untouched lines are re-emitted exactly
  const parts = src.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g).filter((p, i, a) => p !== '' || i < a.length - 1);
  const replaced = {};
  const out = parts.map((part, i) => {
    const m = /^([^\r\n]*?)(\r\n|\n|\r)?$/.exec(part);
    const line = m[1];
    const ending = m[2] || '';
    const k = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
    if (k && Object.prototype.hasOwnProperty.call(updates, k[3])) {
      (replaced[k[3]] ||= []).push(i + 1);
      return `${k[1]}${k[2] || ''}${k[3]}=${updates[k[3]]}${ending}`;
    }
    return part;
  });

  const appended = Object.keys(updates).filter((key) => !replaced[key]);
  let result = out.join('');
  if (appended.length) {
    if (result && !/[\r\n]$/.test(result)) result += eol; // finish the last line first
    const lines = result.split(/\r\n|\n|\r/); // ends with '' because the file now ends with a line break
    if (result && lines[lines.length - 2].trim() !== '') result += eol; // one blank line before our block
    if (comment) result += `${comment}${eol}`;
    for (const key of appended) result += `${key}=${updates[key]}${eol}`;
  }
  return { text: bom + result, replaced, appended };
}

const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');

/**
 * Backup (mode 600) → write the new .env atomically (temp file + rename, mode 600).
 * @returns {{ backupPath: string, lines: string[] }}  `lines` are safe to print (key names + line numbers only)
 */
export function applyEnvUpdates({ envPath, updates, now = new Date(), comment }) {
  const original = fs.readFileSync(envPath, 'utf8');
  const backupPath = `${envPath}.bak-${stamp(now)}`;
  fs.writeFileSync(backupPath, original, { mode: 0o600 });
  fs.chmodSync(backupPath, 0o600);

  const { text, replaced, appended } = upsertEnvKeys(original, updates, comment === undefined ? {} : { comment });
  const tmp = `${envPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, envPath);
  fs.chmodSync(envPath, 0o600);

  const lines = Object.keys(updates).map((key) =>
    replaced[key] ? `${key}: saved (line ${replaced[key].join(', ')} replaced)` : `${key}: saved (added at the end)`,
  );
  void appended;
  return { backupPath, lines };
}

/** Put the backup back (e.g. after Ctrl+C) */
export function restoreBackup(envPath, backupPath) {
  fs.copyFileSync(backupPath, envPath);
  fs.chmodSync(envPath, 0o600);
}

/** nodemailer verify() error → { kind, text } in plain English. Never includes the raw server text (no user / password echo). */
export function smtpErrorText(err) {
  const code = err?.code || '';
  const rc = Number(err?.responseCode) || 0;
  const msg = `${err?.response || ''} ${err?.message || ''}`;
  if (rc === 534 && /5\.7\.9|application-specific password/i.test(msg)) {
    return {
      kind: 'need_app_password',
      text: `Gmail rejected the normal password — an App Password is needed. Turn on 2-Step Verification, then create one at ${APP_PASSWORD_URL}.`,
    };
  }
  if (rc === 534 && /5\.7\.14|web browser/i.test(msg)) {
    return {
      kind: 'blocked',
      text: 'Google blocked the sign-in (security check) — log in to this Gmail in a browser, answer the security alert with "Yes, it was me", then try again.',
    };
  }
  if (code === 'EAUTH' || rc === 535 || /5\.7\.8|BadCredentials|not accepted/i.test(msg)) {
    return {
      kind: 'auth',
      text: `Gmail login failed — the App Password is wrong, or it belongs to a different Gmail address. If ${APP_PASSWORD_URL} does not open, turn on 2-Step Verification first.`,
    };
  }
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ENOTFOUND', 'EDNS', 'ECONNREFUSED', 'ECONNRESET'].includes(code) || /timeout|getaddrinfo|ECONN/i.test(msg)) {
    return { kind: 'network', text: `Could not reach the Gmail server (${code || 'network'}) — check internet / firewall / VPN (port 465).` };
  }
  return { kind: 'other', text: `Gmail login check failed (${code || rc || 'unknown'}) — try again in a bit.` };
}
