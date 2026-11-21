// Parsing + matching for the replies inbox. Pure functions (unit-tested).
// PRIVACY: decide from HEADERS whether a message can be ours; only candidates are fetched in full, and only real
// matches are ever stored or sent to AI.
import { parseAddressHeader, simpleParser } from 'mailparser';

const ID_RE = /<[^<>\s]+@[^<>\s]+>/g;
const BOUNCE_SENDER = /^(mailer-daemon|postmaster)@/i;
const DAY = 24 * 60 * 60_000;
export const FALLBACK_WINDOW_DAYS = 60;

/** "<a@b> <c@d>" / ["<a@b>", …] / undefined → ['<a@b>', '<c@d>'] (lowercased) */
export function idsOf(value) {
  const text = Array.isArray(value) ? value.join(' ') : String(value || '');
  return [...new Set((text.match(ID_RE) || []).map((id) => id.toLowerCase()))];
}

/** Raw header lines (IMAP HEADER.FIELDS fetch) → { messageId, inReplyTo, references, from, fromName, date } */
export function parseHeaderLines(raw) {
  const unfolded = String(raw || '').replace(/\r?\n[ \t]+/g, ' ');
  const h = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) {
      const name = line.slice(0, i).trim().toLowerCase();
      if (!(name in h)) h[name] = line.slice(i + 1).trim();
    }
  }
  const from = h.from ? parseAddressHeader(h.from)?.value?.[0] : null;
  const date = h.date ? new Date(h.date) : null;
  return {
    messageId: idsOf(h['message-id'])[0] || '',
    inReplyTo: idsOf(h['in-reply-to']),
    references: idsOf(h.references),
    from: String(from?.address || '').toLowerCase(),
    fromName: String(from?.name || ''),
    date: date && !Number.isNaN(date.getTime()) ? date : null,
  };
}

export const isBounceSender = (address) => BOUNCE_SENDER.test(String(address || ''));

/**
 * Index of our sent jobs: messageId → job, and (LIVE sends only) recipient email → [jobs].
 * `jobs`: [{ _id, user, messageId, email, sentAt, sentMode, … }]
 */
export function buildIndex(jobs) {
  const byMessageId = new Map();
  const byEmail = new Map();
  for (const j of jobs) {
    if (j.messageId) byMessageId.set(String(j.messageId).toLowerCase(), j);
    if (j.messageIdAlt) byMessageId.set(String(j.messageIdAlt).toLowerCase(), j); // Gmail API replaced our Message-ID
    if (j.sentMode === 'live' && j.email && j.sentAt) {
      const e = String(j.email).toLowerCase();
      if (!byEmail.has(e)) byEmail.set(e, []);
      byEmail.get(e).push(j);
    }
  }
  return { byMessageId, byEmail };
}

/**
 * Step 1, headers only. → { how: 'reply' | 'bounce?' | 'fallback', job? } or null (= not ours: ignore it completely)
 *   a) In-Reply-To / References contains one of our messageIds
 *   b) from mailer-daemon / postmaster → maybe a bounce of ours (confirmed from the source in step 2;
 *      `job` is already set when its In-Reply-To points at our email)
 *   c) From = the recipient of a LIVE send, newer than that send, within 60 days
 */
export function matchHeaders(h, index) {
  if (h.messageId && index.byMessageId.has(h.messageId)) return null; // our own outgoing email, not a reply
  let byRef = null;
  for (const id of [...h.inReplyTo, ...h.references]) {
    byRef = index.byMessageId.get(id);
    if (byRef) break;
  }
  // Gmail's bounce notices also carry In-Reply-To → check the sender first, so a bounce is never taken for a reply
  if (isBounceSender(h.from)) return { how: 'bounce?', job: byRef || undefined };
  if (byRef) return { how: 'reply', job: byRef };
  const candidates = index.byEmail.get(h.from);
  if (candidates && h.date) {
    const job = candidates
      .filter((j) => h.date > j.sentAt && h.date - j.sentAt <= FALLBACK_WINDOW_DAYS * DAY)
      .sort((a, b) => b.sentAt - a.sentAt)[0];
    if (job) return { how: 'fallback', job };
  }
  return null;
}

/** Step 2 for bounces: the job whose messageId appears in the bounced message (or its headers), else null */
export function matchBounce(source, index) {
  for (const id of idsOf(Buffer.isBuffer(source) ? source.toString('utf8') : source)) {
    const job = index.byMessageId.get(id);
    if (job) return job;
  }
  return null;
}

/**
 * Drop quoted history: "On … wrote:" (Gmail, may wrap over 2 lines), "> " lines, Outlook "From: / Sent: / To:"
 * header blocks, "-----Original Message-----", and the "____" divider. Keeps the reply on top.
 */
export function stripQuoted(text) {
  let t = String(text || '').replace(/\r\n?/g, '\n');
  const cuts = [
    /^On .{0,200}?\n?.{0,200}wrote:\s*$/m, // Gmail / Apple Mail
    /^-{2,}\s*Original Message\s*-{2,}\s*$/im,
    /^_{8,}\s*$/m, // Outlook divider
    /^From: .+\n(?:Sent|Date): .+\n(?:To|Subject): /m, // Outlook header block
    /^-{2,}\s*Forwarded message\s*-{2,}\s*$/im,
  ];
  let cut = t.length;
  for (const re of cuts) {
    const m = re.exec(t);
    if (m && m.index < cut) cut = m.index;
  }
  t = t.slice(0, cut);
  t = t
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t;
}

/** Full message (only for matched candidates) → fields we store */
export async function parseFull(source) {
  const m = await simpleParser(source);
  const from = m.from?.value?.[0] || {};
  return {
    messageId: idsOf(m.messageId)[0] || '',
    inReplyTo: idsOf(m.inReplyTo),
    references: idsOf(m.references),
    from: String(from.address || '').toLowerCase(),
    fromName: String(from.name || ''),
    to: String(m.to?.value?.[0]?.address || '').toLowerCase(),
    replyTo: String(m.replyTo?.value?.[0]?.address || '').toLowerCase(),
    subject: String(m.subject || ''),
    date: m.date instanceof Date && !Number.isNaN(m.date.getTime()) ? m.date : new Date(),
    text: stripQuoted(m.text || (m.html ? m.html.replace(/<[^>]+>/g, ' ') : '')),
  };
}
