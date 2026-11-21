// Replies inbox API. Every query is scoped to req.user — a user only sees threads of their own sent emails.
import { env } from '../config/env.js';
import { Job } from '../models/Job.js';
import { Message } from '../models/Message.js';
import { Profile } from '../models/Profile.js';
import { REPLY_CATEGORIES, Thread } from '../models/Thread.js';
import { ApiError } from '../utils/http.js';
import { maskEmail } from '../utils/mailer.js';
import { AI_OFF_MESSAGE, limitMessage } from '../services/draft.js';
import { aiPausedUntil, pauseDrafts } from '../services/draftWorker.js';
import { bodyToHtml, newMessageId } from '../services/emailMessage.js';
import { AiAuthError, AiError, AiLimitError } from '../services/groq.js';
import { draftReply } from '../services/replyAi.js';
import { checkNow as runCheckNow, getReplyStatus } from '../services/replyWorker.js';
import { accountFor, sendBlocked, sendDirect } from '../services/sendWorker.js';
import { GMAIL_MESSAGES } from '../services/mailAccount.js';
import { roleTitle } from '../utils/role.js';

const MAX_BODY = 20_000;
const FILL = /\[fill this\]/i;
const isObjectId = (id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);
const text = (v) => (typeof v === 'string' ? v : '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------- shapes

function messageOut(m) {
  return {
    id: String(m._id),
    from: m.direction === 'out' ? 'me' : 'them',
    fromEmail: m.from,
    fromName: m.fromName || '',
    to: m.to,
    subject: m.subject,
    body: m.text,
    at: m.date,
    kind: m.kind,
    sentMode: m.sentMode || '',
    isBounce: Boolean(m.isBounce),
  };
}

function threadOut(t, messages) {
  return {
    id: String(t._id),
    jobId: String(t.job),
    company: t.company,
    role: roleTitle(t.role),
    fromEmail: t.fromEmail,
    fromName: t.fromName,
    category: t.category,
    unread: t.unread,
    archived: t.archived,
    summary: t.summary,
    nextStep: t.nextStep,
    deadline: t.deadline,
    classifying: Boolean(t.classifyPending),
    canReply: t.category !== 'bounce',
    updatedAt: t.lastMessageAt || t.updatedAt,
    messages: messages.map(messageOut),
  };
}

const unreadCount = (userId) => Thread.countDocuments({ user: userId, unread: true, archived: false });

async function ownThread(req) {
  const t = isObjectId(req.params.id) ? await Thread.findOne({ _id: req.params.id, user: req.user._id }) : null;
  if (!t) throw ApiError.notFound('Conversation not found');
  return t;
}

async function fullThread(t) {
  const messages = await Message.find({ thread: t._id }).sort({ date: 1, _id: 1 }).lean();
  // my original application first, whatever its date says
  messages.sort((a, b) => (a.kind === 'original' ? -1 : b.kind === 'original' ? 1 : 0));
  return threadOut(t, messages);
}

const lastInbound = (threadId) => Message.findOne({ thread: threadId, direction: 'in', isBounce: false }).sort({ date: -1 }).lean();

// ---------------------------------------------------------------- list / read / archive

/** GET /replies?filter=all|unread|archived|<category>&q= → { threads, unread } */
export async function listReplies(req, res) {
  const userId = req.user._id;
  const filter = text(req.query.filter) || 'all';
  const q = text(req.query.q).trim().slice(0, 100);
  const where = { user: userId, archived: filter === 'archived' };
  if (filter === 'unread') where.unread = true;
  else if (REPLY_CATEGORIES.includes(filter)) where.category = filter;
  if (q) {
    const re = new RegExp(escapeRe(q), 'i');
    where.$or = [{ company: re }, { fromEmail: re }, { fromName: re }];
  }
  const threads = await Thread.find(where).sort({ lastMessageAt: -1 }).limit(500).lean();
  // last message of each thread, for the snippet
  const last = await Message.aggregate([
    { $match: { thread: { $in: threads.map((t) => t._id) } } },
    { $sort: { date: -1, _id: -1 } },
    { $group: { _id: '$thread', m: { $first: '$$ROOT' } } },
  ]);
  const lastBy = new Map(last.map((l) => [String(l._id), l.m]));
  res.json({
    threads: threads.map((t) => threadOut(t, lastBy.has(String(t._id)) ? [lastBy.get(String(t._id))] : [])),
    unread: await unreadCount(userId),
  });
}

/** GET /replies/:id → { thread } with every message (my original email first) */
export async function getThread(req, res) {
  res.json({ thread: await fullThread(await ownThread(req)) });
}

/** PATCH /replies/:id/read { read } → { thread, unread } */
export async function markRead(req, res) {
  const t = await ownThread(req);
  t.unread = req.body?.read === false;
  await t.save();
  res.json({ thread: await fullThread(t), unread: await unreadCount(req.user._id) });
}

/** PATCH /replies/:id/archive { archived } → { thread, unread } */
export async function archiveThread(req, res) {
  const t = await ownThread(req);
  t.archived = req.body?.archived !== false;
  await t.save();
  res.json({ thread: await fullThread(t), unread: await unreadCount(req.user._id) });
}

// ---------------------------------------------------------------- AI draft

function aiDraftError(err) {
  if (err instanceof AiLimitError) return new ApiError(503, limitMessage(err.resetAt));
  if (err?.code === 'AI_OFF') return new ApiError(503, AI_OFF_MESSAGE);
  if (err instanceof AiAuthError) return new ApiError(503, 'GROQ_API_KEY is wrong — check backend/.env');
  if (err instanceof AiError) return new ApiError(502, `Could not write the reply draft: ${err.message}`);
  return new ApiError(502, 'Could not write the reply draft — try again');
}

/** POST /replies/:id/ai-draft → { body, needsFill } */
export async function aiDraft(req, res) {
  const t = await ownThread(req);
  if (t.category === 'bounce') throw ApiError.conflict('This email bounced — it cannot be replied to');
  if (!env.AI_ENABLED) throw new ApiError(503, AI_OFF_MESSAGE);
  const paused = aiPausedUntil();
  if (paused) throw new ApiError(503, limitMessage(paused));
  const last = await lastInbound(t._id);
  if (!last) throw ApiError.conflict('There is no reply from them in this conversation');
  const profile = (await Profile.findOne({ user: req.user._id }).lean()) || {};
  try {
    const r = await draftReply({ company: t.company, role: roleTitle(t.role), category: t.category, theirReply: last.text, me: profile });
    res.json(r);
  } catch (err) {
    if (err instanceof AiLimitError) pauseDrafts(err.resetAt);
    throw aiDraftError(err);
  }
}

// ---------------------------------------------------------------- send my reply

const stripRe = (s) => String(s || '').replace(/^\s*((re|fwd?|aw)\s*:\s*)+/i, '').trim();

/**
 * My answer as a nodemailer message. TEST mode → SEND_TEST_TO, and the subject keeps / gets the [TEST → …] tag.
 * Threading: In-Reply-To = their last message, References = my original + their chain + their last message.
 * `from` = the account it goes out from (the user's connected Gmail, or SMTP_USER) — the inbox their answer comes to.
 */
export function buildReplyMessage({ mode, last, job, profile, body, from = env.SMTP.user }) {
  const test = mode === 'test';
  const realTo = last.replyTo || last.from;
  const base = stripRe(last.subject) || job?.subject || 'Application';
  const subject = test && !/\[TEST\b/.test(base) ? `Re: [TEST → ${realTo}] ${base}` : `Re: ${base}`;
  const references = [...new Set([job?.messageId, ...(last.references || []), last.messageId].filter(Boolean))].slice(-20);
  const address = String(from || '').toLowerCase();
  const message = {
    from: { name: profile?.fullName || address, address },
    to: test ? env.SEND_TEST_TO : realTo,
    subject,
    text: body,
    html: bodyToHtml(body),
    inReplyTo: last.messageId,
    references,
    messageId: newMessageId(address),
  };
  return { message, realTo };
}

/** POST /replies/:id/send { body } → { message, thread } */
export async function sendReply(req, res) {
  const userId = req.user._id;
  const t = await ownThread(req);
  const body = text(req.body?.body).replace(/\r\n?/g, '\n').trim();
  if (!body) throw ApiError.badRequest('Reply is empty');
  if (body.length > MAX_BODY) throw ApiError.badRequest(`Reply is too long (max ${MAX_BODY} characters)`);
  if (FILL.test(body)) throw ApiError.badRequest('Replace the [fill this] parts with your info first');
  if (t.category === 'bounce') throw ApiError.conflict('This email bounced — it cannot be replied to');
  const [last, job, profile] = await Promise.all([
    lastInbound(t._id),
    Job.findById(t.job).select('subject messageId').lean(),
    Profile.findOne({ user: userId }).lean(),
  ]);
  if (!last) throw ApiError.conflict('There is no reply from them in this conversation');

  const account = await accountFor(userId); // the same Gmail the application went out from
  if (!account.ok) throw sendBlocked(account); // 409 when no Gmail is connected
  const { message, realTo } = buildReplyMessage({ mode: env.SEND_MODE, last, job, profile, body, from: account.address });

  const info = await sendDirect(userId, message, account); // throws short readable errors (login, limit, …)
  const now = new Date();
  const saved = await Message.create({
    thread: t._id,
    user: userId,
    direction: 'out',
    kind: 'reply',
    from: account.address,
    fromName: profile?.fullName || '',
    to: realTo,
    subject: message.subject,
    text: body,
    date: now,
    messageId: String(info?.messageId || message.messageId).toLowerCase(),
    messageIdAlt: info?.rfcMessageId && info.rfcMessageId !== (info?.messageId || message.messageId) ? String(info.rfcMessageId).toLowerCase() : '',
    gmailId: info?.gmailId || '',
    inReplyTo: last.messageId,
    references: message.references,
    sentMode: env.SEND_MODE,
  });
  t.lastMessageAt = now;
  t.unread = false;
  await t.save();
  console.log(`[replies] job ${t.job} · my reply sent (${env.SEND_MODE}) → ${maskEmail(message.to)}`);
  res.status(201).json({ message: messageOut(saved.toObject()), thread: await fullThread(t) });
}

// ---------------------------------------------------------------- Gmail check

/** The inbox this user's replies are read from (masked) */
async function inboxOf(userId) {
  const account = await accountFor(userId);
  const off = account.source === 'profile' && account.method === 'google' && !account.repliesEnabled;
  return {
    account: maskEmail(account.address),
    accountSource: account.source,
    accountMethod: account.method || null,
    ...(off && { repliesOff: true, note: GMAIL_MESSAGES.repliesOff }), // "Connect with Google" without gmail.readonly
    ...(account.source === 'none' && { repliesOff: true, note: 'Replies off — connect your Gmail in Profile' }),
  };
}

/** POST /replies/check-now → { newReplies, checkedAt, status } (once per 60s) */
export async function checkNow(req, res) {
  const r = await runCheckNow(req.user._id);
  res.json({ ...r, status: { ...getReplyStatus(req.user._id), ...(await inboxOf(req.user._id)) } });
}

/** GET /replies/status → { enabled, lastCheckAt, nextCheckAt, pollMinutes, checking, account, accountSource, error? } */
export async function status(req, res) {
  res.json({ ...getReplyStatus(req.user._id), ...(await inboxOf(req.user._id)) });
}

export const __test = { threadOut, messageOut, stripRe };
