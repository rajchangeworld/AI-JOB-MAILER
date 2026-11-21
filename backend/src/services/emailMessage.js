// Builds one application email from a drafted row + the user's profile.
// TEST mode: To = SEND_TEST_TO and the subject says who it would really have gone to.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';

/** Absolute path of the profile's resume PDF, or null */
export const resumeFile = (profile) =>
  profile?.resume?.fileName ? path.join(env.UPLOAD_DIR, path.basename(profile.resume.fileName)) : null;
export const hasResume = (profile) => {
  const f = resumeFile(profile);
  return Boolean(f && fs.existsSync(f));
};

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// https://…, www.…, and bare profile links like github.com/name or linkedin.com/in/name
const LINK = /\b(https?:\/\/[^\s<>()]+|www\.[^\s<>()]+|(?:github|gitlab|linkedin|behance|dribbble)\.com\/[^\s<>()]+)/gi;

/** Plain text → simple HTML: escaped, links clickable, line breaks kept. No images, no tracking, no unsubscribe. */
export function bodyToHtml(text) {
  const html = String(text || '')
    .split(LINK)
    .map((part, i) => {
      if (i % 2 === 0) return escapeHtml(part);
      const url = part.replace(/[.,;:!?)]+$/, ''); // "github.com/x." → link without the full stop
      const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
      return `<a href="${escapeHtml(href)}">${escapeHtml(url)}</a>${escapeHtml(part.slice(url.length))}`;
    })
    .join('')
    .replace(/\r?\n/g, '<br>\n');
  return `<div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.55; color: #222222;">${html}</div>`;
}

/** Gmail only sends as the logged-in account: is the profile's senderEmail a different address? */
export const senderMismatch = (profile) => {
  const sender = String(profile?.senderEmail || '').trim().toLowerCase();
  return Boolean(sender && env.SMTP.user && sender !== env.SMTP.user.toLowerCase());
};

/**
 * Reply-To for my emails, or null. Default: NONE — replies must come back to SMTP_USER, the only inbox the Replies
 * feature reads. Only when the user opts in (Profile → "Use my Profile email as Reply-To") and senderEmail differs.
 */
export const replyToFor = (profile) =>
  profile?.replyToProfileEmail && senderMismatch(profile) ? profile.senderEmail.trim().toLowerCase() : null;

/** → nodemailer message: from, to, replyTo?, subject, text, html, attachments, messageId */
export function buildMessage({ job, profile, mode = env.SEND_MODE }) {
  const test = mode === 'test';
  const fromAddress = env.SMTP.user;
  return {
    from: { name: profile.fullName || fromAddress, address: fromAddress },
    to: test ? env.SEND_TEST_TO : job.email,
    ...(replyToFor(profile) && { replyTo: replyToFor(profile) }),
    subject: test ? `[TEST → ${job.email}] ${job.subject}` : job.subject,
    text: job.body,
    html: bodyToHtml(job.body),
    attachments: [
      { filename: profile.resume?.originalName || 'resume.pdf', path: resumeFile(profile), contentType: 'application/pdf' },
    ],
    // generated here and stored, so replies can be matched later (In-Reply-To / References)
    messageId: `<${crypto.randomUUID()}@${fromAddress.split('@')[1] || 'localhost'}>`,
  };
}
