// SMTP transports. The SMTP_USER one (backend/.env) sends password-reset emails, and application emails of users
// who haven't connected their own Gmail in Profile. Per-user Gmail transports: services/mailAccount.js.
import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { maskEmail } from './mask.js';

export { maskEmail };

let transporter = null;
let override = null; // tests: a fake transport

/**
 * SMTP_FAKE=1 (tests only): a local transport that sends nothing. Addresses whose subject says
 * "[TEST → bounce…" or To contains "bounce" are rejected like a non-existent mailbox, "authfail" like a
 * wrong password — so the error paths can be exercised end to end.
 */
const fakeTransport = {
  name: 'fake',
  version: '1.0.0',
  send(mail, done) {
    const { to, subject } = mail.data;
    const target = `${[].concat(to || []).map((t) => (typeof t === 'string' ? t : t.address)).join(',')} ${subject || ''}`;
    if (/authfail/i.test(target)) return done(Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted'), { code: 'EAUTH', responseCode: 535 }));
    if (/bounce/i.test(target)) return done(Object.assign(new Error('550 5.1.1 The email account that you tried to reach does not exist'), { code: 'EENVELOPE', responseCode: 550 }));
    const messageId = mail.message.messageId();
    return done(null, { envelope: mail.message.getEnvelope(), messageId, accepted: [].concat(mail.data.to), rejected: [], response: '250 fake OK' });
  },
  verify: () => Promise.resolve(true),
};

/** A nodemailer transport for one login (SMTP_FAKE=1 → the local fake that sends nothing) */
export function createSmtpTransport({ host, port, user, pass }) {
  return env.SMTP_FAKE
    ? nodemailer.createTransport(fakeTransport)
    : nodemailer.createTransport({
        host,
        port,
        secure: port === 465, // 465 = TLS from the start, 587 = STARTTLS
        auth: { user, pass },
        connectionTimeout: 20_000,
        greetingTimeout: 15_000,
        socketTimeout: 60_000,
      });
}

function getTransporter() {
  if (override) return override;
  if (!transporter) transporter = createSmtpTransport({ host: env.SMTP.host, port: env.SMTP.port, user: env.SMTP.user, pass: env.SMTP.pass });
  return transporter;
}

export function __setMailTransport(t) {
  override = t || null;
}

/**
 * Can we log in to Gmail? → { ok: true } | { ok: false, reason: 'missing' | 'auth' | 'throttled' | 'network', message, detail }
 * `detail` is only the SMTP status ("535 5.7.8") — never the server's text, the user or the password.
 */
export async function verifySmtp() {
  if (!env.MAIL_ENABLED && !env.SMTP_FAKE && !override) return { ok: false, reason: 'missing', message: 'SMTP_USER/SMTP_PASS missing' };
  try {
    await getTransporter().verify();
    return { ok: true };
  } catch (err) {
    const enhanced = String(err?.response || '').match(/\b[245]\.\d\.\d{1,3}\b/)?.[0] || '';
    const detail = [err?.responseCode, enhanced].filter(Boolean).join(' ') || String(err?.code || 'SMTP error');
    // 454 4.7.0 "Too many login attempts" also comes as EAUTH — it is temporary, not a wrong password
    const throttled = err?.responseCode === 454 || enhanced === '4.7.0';
    const auth = !throttled && (err?.code === 'EAUTH' || err?.responseCode === 535 || err?.responseCode === 534);
    return {
      ok: false,
      reason: throttled ? 'throttled' : auth ? 'auth' : 'network',
      message: throttled ? 'Gmail: too many login attempts, try later' : auth ? 'Gmail login failed (SMTP_USER / App Password)' : `SMTP ${err?.code || 'error'}`,
      detail,
    };
  }
}

/** Sends one prepared message (see services/emailMessage.js). Resolves to nodemailer's info. */
export function sendRaw(message) {
  return getTransporter().sendMail(message);
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Sends the reset link. Without SMTP credentials (local dev) the link is printed to the console.
 */
export async function sendPasswordResetEmail({ to, name, link }) {
  if (!env.MAIL_ENABLED) {
    console.log(`\n📧 [dev] Password reset link for ${to}:\n   ${link}\n   (set SMTP_USER / SMTP_PASS to send real emails)\n`);
    return;
  }
  await getTransporter().sendMail({
    from: env.SMTP.from,
    to,
    subject: 'Reset your AI Job Mailer password',
    text: `Hi ${name},\n\nUse this link to set a new password. It is valid for 30 minutes and can be used once:\n${link}\n\nIf you didn't ask for this, you can ignore this email — your password stays the same.\n\n— AI Job Mailer`,
    html: `<p>Hi ${escapeHtml(name)},</p>
<p>Use this link to set a new password. It is valid for <b>30 minutes</b> and can be used once:</p>
<p><a href="${escapeHtml(link)}">Reset my password</a></p>
<p style="color:#666">If you didn't ask for this, you can ignore this email — your password stays the same.</p>
<p>— AI Job Mailer</p>`,
  });
}
