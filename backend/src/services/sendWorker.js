// In-process send queue (single server instance). Ticks every 5s.
// Per user: drafted rows the user queued go out top-to-bottom (by `order`), one every gapMinutes, at most
// dailyLimit per rolling 24h. TEST mode sends everything to SEND_TEST_TO. Never re-sends a row that was
// mid-send when the server stopped.
// Each user sends from their OWN Gmail (connected in Profile, per-user transport — services/mailAccount.js), or from
// SMTP_USER (backend/.env) when they haven't connected one. A wrong password pauses only that user.
import { env } from '../config/env.js';
import { Job } from '../models/Job.js';
import { Message } from '../models/Message.js';
import { SendLog } from '../models/SendLog.js';
import { Profile } from '../models/Profile.js';
import { SendQueue, queueFor } from '../models/SendQueue.js';
import { maskEmail, sendRaw, verifySmtp } from '../utils/mailer.js';
import { GMAIL_MESSAGES, markGmailAuthFailed, resetAccount, sendingAccount } from './mailAccount.js';
import { ApiError } from '../utils/http.js';
import { emailDomain } from '../utils/normalizeCompany.js';
import { isEmail } from '../utils/validate.js';
import { buildMessage, hasResume } from './emailMessage.js';

const TICK_MS = 5000;
const DAY = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 2;

export const SEND_MESSAGES = {
  smtpAuth: 'Gmail App Password is wrong — check backend/.env',
  gmailAuth: GMAIL_MESSAGES.sendAuthFailed, // the user's own Gmail (Profile)
  recipient: 'This email address does not exist',
  crashed: 'The server stopped while this email was being sent — check the Gmail Sent folder, then Retry or leave it',
  noResume: 'Upload a resume in Profile first',
  noEmail: 'No email address — add one with Edit',
  noDraft: 'Draft is empty — Regenerate it',
  duplicate: (company) => `This company already got an email (${company}) — one email per company`,
  sendingOff: 'Gmail sending is OFF — connect your Gmail in Profile (or check SMTP_USER / SMTP_PASS: node backend/scripts/check-env.mjs)',
  noTestTo: 'TEST mode needs SEND_TEST_TO — set it in backend/.env',
};

// Swappable for unit tests: fake clock, fake SMTP. `send(message, account)`: the account's own transport, or the
// SMTP_USER one; `verify()` checks the SMTP_USER login only (a connected Gmail was checked when it was connected).
const realDeps = {
  now: () => Date.now(),
  send: (message, account) => (account?.transport ? account.transport.sendMail(message) : sendRaw(message)),
  verify: () => verifySmtp(),
  log: (line) => console.log(line),
  kick: () => setImmediate(() => tick().catch((err) => console.error(`✖ send worker: ${err.message}`))), // run a tick now
};
const deps = { ...realDeps };
export function __setSendDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

let smtp = { ok: false, reason: 'unchecked' }; // can SMTP_USER (backend/.env) send? (verify() at startup / resume)
let lastVerifyAt = 0;
let timer = null;
let ticking = false;
const busyUsers = new Set();

export const smtpState = () => smtp;

async function checkSmtp() {
  lastVerifyAt = deps.now();
  const v = await deps.verify();
  if (v.ok && env.SEND_MODE === 'test' && !env.SEND_TEST_TO_VALID) smtp = { ok: false, reason: 'no_test_to' };
  else smtp = v.ok ? { ok: true } : { ok: false, reason: v.reason, message: v.message, detail: v.detail || '' };
  return smtp;
}

export const gapMs = (profile) =>
  env.SEND_GAP_SECONDS_OVERRIDE ? env.SEND_GAP_SECONDS_OVERRIDE * 1000 : (profile?.gapMinutes || 3) * 60_000;
const dailyLimitOf = (profile) => profile?.dailyLimit || 400;

/**
 * Everything that left Gmail in the last 24h, oldest first → [{ sentAt }]: application emails (also ones that
 * bounced later, and sent rows deleted since — SendLog) + replies written in the Replies inbox. TEST and LIVE sends
 * both count — they go out through the same Gmail account, so switching modes never resets the daily limit.
 */
const SENT_MODES = { $in: ['test', 'live'] };
async function sentInWindow(userId, now) {
  const since = new Date(now - DAY);
  const [jobs, replies, deleted] = await Promise.all([
    Job.find({ user: userId, sentMode: SENT_MODES, sentAt: { $gt: since } }).select('sentAt').lean(),
    Message.find({ user: userId, direction: 'out', kind: 'reply', sentMode: SENT_MODES, date: { $gt: since } }).select('date').lean(),
    SendLog.find({ user: userId, sentAt: { $gt: since } }).select('sentAt').lean(),
  ]);
  return [...jobs, ...deleted.map((d) => ({ sentAt: d.sentAt })), ...replies.map((m) => ({ sentAt: m.date }))]
    .map((x) => ({ sentAt: x.sentAt }))
    .sort((a, b) => a.sentAt - b.sentAt);
}

/**
 * The account this user sends from right now, and whether it can send:
 * → { source: 'profile' | 'env', address, ok, reason?, message?, transport? }
 */
export async function accountFor(userId) {
  const acct = await sendingAccount(userId);
  if (acct.source === 'none') return acct; // no Gmail connected and not allowed to use SMTP_USER
  if (env.SEND_MODE === 'test' && !env.SEND_TEST_TO_VALID) return { ...acct, ok: false, reason: 'no_test_to', message: SEND_MESSAGES.noTestTo };
  if (acct.source === 'profile') return acct;
  if (smtp.ok) return { ...acct, ok: true };
  return { ...acct, ok: false, reason: smtp.reason === 'unchecked' ? 'missing' : smtp.reason, message: smtp.reason === 'auth' ? SEND_MESSAGES.smtpAuth : SEND_MESSAGES.sendingOff };
}

/** Why this user can't send → 409 when they must connect a Gmail first, else 503 (a login / server problem) */
export const sendBlocked = (acct) =>
  acct.reason === 'no_gmail' ? ApiError.conflict(acct.message) : new ApiError(503, acct.message || SEND_MESSAGES.sendingOff);

/** "Send again" copy the user confirmed: the only kind of row allowed to email a company that already got one */
const confirmedCopy = (job) => Boolean(job.allowDuplicate && job.dupConfirmedAt);

const setQueue = (userId, set) => SendQueue.findOneAndUpdate({ user: userId }, { $set: set }, { upsert: true, returnDocument: 'after' });
const pauseUser = (userId, reason, until = null) => setQueue(userId, { paused: true, pausedReason: reason, pausedUntil: until });

// ---------------------------------------------------------------- SMTP errors

/** 'auth' | 'gmail_limit' | 'recipient' | 'transient' */
export function classifySmtpError(err) {
  const code = err?.code || '';
  const rc = Number(err?.responseCode) || 0;
  const text = `${err?.response || ''} ${err?.message || ''}`;
  if (code === 'EAUTH' || rc === 535 || rc === 534 || /5\.7\.8|5\.7\.9|Username and Password not accepted|BadCredentials|Application-specific password required/i.test(text)) return 'auth';
  if (/5\.4\.5|daily user sending (quota|limit)|sending limit exceeded|too many (messages|emails)/i.test(text) || (rc === 421 && /4\.7\.\d/.test(text)) || /\b4\.7\.(0|28)\b.*(rate|limit|unusual)/i.test(text)) return 'gmail_limit';
  if (rc === 553 || /5\.1\.1|5\.1\.0|mailbox unavailable|does not exist|no such user|user unknown|address rejected/i.test(text) || (code === 'EENVELOPE' && rc >= 500)) return 'recipient';
  return 'transient';
}
const shortDetail = (err) => `${err?.code || ''} ${err?.responseCode || ''} ${String(err?.response || err?.message || '').slice(0, 160)}`.trim();

// ---------------------------------------------------------------- worker

export async function startSendWorker({ interval = true } = {}) {
  // a row that was mid-send when the server stopped may or may not have gone out → never resend it
  const stuck = await Job.updateMany(
    { status: 'sending' },
    { $set: { status: 'failed', error: SEND_MESSAGES.crashed, lastSendError: 'server stopped during the send' } },
  );
  await checkSmtp();
  if (interval && !timer) {
    timer = setInterval(() => tick().catch((err) => console.error(`✖ send worker: ${err.message}`)), TICK_MS);
    timer.unref?.();
  }
  return { recovered: stuck.modifiedCount, smtp };
}

export function stopSendWorker() {
  clearInterval(timer);
  timer = null;
}

export async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    // SMTP_USER down for a moment → check it again (users with their own Gmail are not affected)
    if (!smtp.ok && ['network', 'throttled'].includes(smtp.reason) && deps.now() - lastVerifyAt > 60_000) await checkSmtp();
    const users = await Job.distinct('user', { status: 'queued' });
    for (const u of users) await processUser(String(u));
  } finally {
    ticking = false;
  }
}

async function recheck(job) {
  if (!job.email || !isEmail(job.email)) return SEND_MESSAGES.noEmail;
  if (!String(job.subject || '').trim() || !String(job.body || '').trim()) return SEND_MESSAGES.noDraft;
  const dom = emailDomain(job.email);
  const sentLive = await Job.find({ user: job.user, _id: { $ne: job._id }, status: 'sent', sentMode: 'live' })
    .select('company companyKey email')
    .lean();
  // a confirmed "Send again" copy may follow its own company's sent emails — never another company's
  const others = confirmedCopy(job) ? sentLive.filter((o) => o.companyKey !== job.companyKey) : sentLive;
  const dup = others.find((o) => o.email === job.email || o.companyKey === job.companyKey || (dom && emailDomain(o.email) === dom));
  return dup ? SEND_MESSAGES.duplicate(dup.company) : null;
}

async function processUser(userId) {
  if (busyUsers.has(userId)) return;
  busyUsers.add(userId);
  try {
    const now = deps.now();
    const q = await queueFor(userId);
    if (q.paused) {
      const timed = ['daily_limit', 'gmail_limit'].includes(q.pausedReason) && q.pausedUntil && q.pausedUntil.getTime() <= now;
      if (!timed) return; // manual / smtp_auth / no_resume wait for the user
      await setQueue(userId, { paused: false, pausedReason: null, pausedUntil: null });
      deps.log(`[send] user ${userId} · ${q.pausedReason} over — resuming`);
    }
    if (q.nextSendAt && q.nextSendAt.getTime() > now) return; // gap not over yet

    const acct = await accountFor(userId);
    if (!acct.ok) return; // this user's Gmail can't send right now → their rows wait (the queue status says why)
    const profile = await Profile.findOne({ user: userId }).lean();
    if (!hasResume(profile)) {
      await pauseUser(userId, 'no_resume');
      return;
    }
    const window = await sentInWindow(userId, now);
    if (window.length >= dailyLimitOf(profile)) {
      await pauseUser(userId, 'daily_limit', new Date(window[0].sentAt.getTime() + DAY));
      deps.log(`[send] user ${userId} · daily limit ${dailyLimitOf(profile)} reached`);
      return;
    }

    // claim the FIRST queued row, atomically (queued → sending)
    const job = await Job.findOneAndUpdate(
      { user: userId, status: 'queued' },
      { $set: { status: 'sending' } },
      { sort: { order: 1, _id: 1 }, returnDocument: 'after' },
    );
    if (!job) return;

    const problem = await recheck(job);
    if (problem) {
      await Job.updateOne({ _id: job._id, status: 'sending' }, { $set: { status: 'skipped', error: problem } });
      deps.log(`[send] job ${job.id} skipped before sending`);
      return; // nothing was sent → no gap; the next row goes on the next tick
    }

    const message = buildMessage({ job, profile, mode: env.SEND_MODE, from: acct.address });
    let info;
    try {
      info = await deps.send(message, acct);
    } catch (err) {
      await handleSendError(job, err, userId, profile, acct);
      return;
    }
    const sentAt = new Date(deps.now());
    await Job.updateOne(
      { _id: job._id, status: 'sending' },
      {
        $set: {
          status: 'sent',
          sentAt,
          sentMode: env.SEND_MODE,
          sentFrom: acct.address, // the inbox its replies come back to
          messageId: info?.messageId || message.messageId, // ours
          gmailId: info?.gmailId || '', // Gmail API: its own id for the sent message
          messageIdAlt: info?.rfcMessageId && info.rfcMessageId !== (info?.messageId || message.messageId) ? info.rfcMessageId : '',
          error: '',
          lastSendError: '',
        },
        $inc: { sendAttempts: 1 },
      },
    );
    await setQueue(userId, { nextSendAt: new Date(sentAt.getTime() + gapMs(profile)) });
    deps.log(`[send] job ${job.id} sent (${env.SEND_MODE}) from ${maskEmail(acct.address)} → ${maskEmail(message.to)}`);
  } finally {
    busyUsers.delete(userId);
  }
}

async function handleSendError(job, err, userId, profile, acct) {
  const kind = classifySmtpError(err);
  const detail = shortDetail(err);
  const now = deps.now();
  const backToQueue = (extra = {}) =>
    Job.updateOne({ _id: job._id, status: 'sending' }, { $set: { status: 'queued', lastSendError: detail, ...extra } });
  deps.log(`[send] job ${job.id} error · ${kind} · ${err?.code || ''} ${err?.responseCode || ''}`.trim());

  if (kind === 'auth') {
    await backToQueue();
    await pauseUser(userId, 'smtp_auth'); // only this user — everyone else keeps sending
    if (acct?.source === 'profile') await markGmailAuthFailed(userId); // their own Gmail: connect it again in Profile
    else smtp = { ok: false, reason: 'auth', message: 'Gmail login failed' }; // SMTP_USER: shared by everyone without their own Gmail
  } else if (kind === 'gmail_limit') {
    await backToQueue();
    await pauseUser(userId, 'gmail_limit', new Date(now + DAY));
  } else if (kind === 'recipient') {
    await Job.updateOne(
      { _id: job._id, status: 'sending' },
      { $set: { status: 'failed', error: SEND_MESSAGES.recipient, lastSendError: detail }, $inc: { sendAttempts: 1 } },
    );
    // nothing went out → carry on with the next row on the next tick
  } else {
    const attempts = (job.sendAttempts || 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await Job.updateOne(
        { _id: job._id, status: 'sending' },
        { $set: { status: 'failed', error: `Email not sent (${err?.code || 'network'}) — Retry`, lastSendError: detail, sendAttempts: attempts } },
      );
    } else {
      await backToQueue({ sendAttempts: attempts });
    }
    await setQueue(userId, { nextSendAt: new Date(now + gapMs(profile)) }); // retry / continue at the next gap
  }
}

// ---------------------------------------------------------------- status / actions (used by the API)

export async function getQueueStatus(userId) {
  const now = deps.now();
  const [q, profile, queued, sending, acct] = await Promise.all([
    queueFor(userId),
    Profile.findOne({ user: userId }).lean(),
    Job.countDocuments({ user: userId, status: 'queued' }),
    Job.countDocuments({ user: userId, status: 'sending' }),
    accountFor(userId),
  ]);
  const window = await sentInWindow(userId, now);
  const dailyLimit = dailyLimitOf(profile);
  const gap = gapMs(profile);
  const remainingToday = Math.max(0, dailyLimit - window.length);
  const timedOut = q.paused && ['daily_limit', 'gmail_limit'].includes(q.pausedReason) && q.pausedUntil && q.pausedUntil.getTime() <= now;
  const paused = q.paused && !timedOut;
  const running = acct.ok && !paused && queued + sending > 0;
  const firstAt = Math.max(now, q.nextSendAt?.getTime() || 0);
  const etaFinish = running && queued && queued <= remainingToday ? new Date(firstAt + (queued - 1) * gap) : null;
  const batchSent = q.batchStartedAt
    ? await Job.countDocuments({ user: userId, status: 'sent', sentMode: env.SEND_MODE, sentAt: { $gte: q.batchStartedAt } })
    : 0;
  return {
    mode: env.SEND_MODE,
    testTo: env.SEND_MODE === 'test' ? maskEmail(env.SEND_TEST_TO) : null,
    sendingEnabled: acct.ok,
    smtpReason: acct.ok ? null : acct.reason,
    smtpMessage: acct.ok ? null : acct.message || null,
    from: maskEmail(acct.address), // the account emails go out from (masked)
    fromSource: acct.source, // 'profile' = the user's own Gmail, 'env' = SMTP_USER, 'none' = must connect one
    fromMethod: acct.source === 'profile' ? acct.method : acct.source === 'env' ? 'smtp_user' : null,
    needsGmail: acct.reason === 'no_gmail', // → "Connect your Gmail" (send bar, banner)
    senderWarning: acct.source === 'env' && acct.ok ? GMAIL_MESSAGES.fallback(maskEmail(acct.address)) : null,
    hasResume: hasResume(profile),
    running,
    paused,
    pausedReason: paused ? q.pausedReason : null,
    pausedUntil: paused ? q.pausedUntil : null,
    nextSendAt: queued ? new Date(firstAt) : null,
    queued,
    sending,
    sentLast24h: window.length,
    dailyLimit,
    gapMinutes: Math.round((gap / 60_000) * 100) / 100,
    gapSeconds: Math.round(gap / 1000),
    remainingToday,
    etaFinish,
    batchSent,
    batchTotal: batchSent + queued + sending,
  };
}

const sendableFilter = (userId) => ({ user: userId, status: 'drafted', email: { $nin: ['', null] }, subject: { $nin: ['', null] }, body: { $nin: ['', null] } });

/** What "Send all drafts" would do — for the confirm dialog */
export async function previewSend(userId, { includeLow = false } = {}) {
  const [drafted, sendable, notFound, status] = await Promise.all([
    Job.countDocuments({ user: userId, status: 'drafted' }),
    Job.find(sendableFilter(userId)).select('company emailConfidence draftStale allowDuplicate dupConfirmedAt').lean(),
    Job.countDocuments({ user: userId, status: 'not_found' }),
    getQueueStatus(userId),
  ]);
  const lowConfidence = sendable.filter((j) => j.emailConfidence === 'low').length;
  const willQueue = includeLow ? sendable.length : sendable.length - lowConfidence;
  const going = sendable.filter((j) => includeLow || j.emailConfidence !== 'low');
  const stale = going.filter((j) => j.draftStale).length;
  const again = going.filter(confirmedCopy).map((j) => j.company);
  const gap = status.gapSeconds / 60;
  const already = status.queued + status.sending;
  const total = already + willQueue;
  const today = Math.min(total, status.remainingToday);
  const wait = status.nextSendAt ? Math.max(0, (new Date(status.nextSendAt).getTime() - deps.now()) / 60_000) : 0;
  const etaMinutes = today ? Math.round(wait + (today - 1) * gap) : 0;

  const warnings = [];
  if (!status.sendingEnabled) warnings.push(status.smtpMessage || SEND_MESSAGES.sendingOff);
  if (status.senderWarning) warnings.push(status.senderWarning);
  if (!status.hasResume) warnings.push(SEND_MESSAGES.noResume);
  if (env.SEND_MODE === 'test') warnings.push(`TEST mode — all emails go to ${status.testTo}, not to companies`);
  if (stale) warnings.push(`${stale} draft${stale === 1 ? '' : 's'}: role/info changed — Regenerate, or send as is`);
  if (again.length) warnings.push(`Send again (you confirmed it): ${again.join(', ')} — already emailed before`);
  if (total > status.remainingToday) warnings.push(`Only ${status.remainingToday} more can go today (daily limit) — the rest go out on their own over the next 24 hours`);
  if (drafted > sendable.length) warnings.push(`${drafted - sendable.length} drafts are missing an email/subject/body — they will be skipped`);
  if (already) warnings.push(`${already} already queued — the new ones go after them`);

  return { drafted, willQueue, lowConfidence, stale, sendAgain: again.length, notFound, remainingToday: status.remainingToday, gapMinutes: status.gapMinutes, etaMinutes, mode: env.SEND_MODE, testTo: status.testTo, warnings };
}

/** drafted → queued (order kept). Unpauses a manual pause. */
export async function startSending(userId, { ids, includeLow = false } = {}) {
  const acct = await accountFor(userId);
  if (!acct.ok) throw sendBlocked(acct);
  const profile = await Profile.findOne({ user: userId }).lean();
  if (!hasResume(profile)) throw ApiError.conflict(SEND_MESSAGES.noResume);

  const filter = sendableFilter(userId);
  if (Array.isArray(ids)) filter._id = { $in: ids.filter((id) => /^[a-f\d]{24}$/i.test(String(id))) };
  if (!includeLow) filter.emailConfidence = { $ne: 'low' };
  const idle = !(await Job.exists({ user: userId, status: { $in: ['queued', 'sending'] } }));
  const now = new Date(deps.now());
  const r = await Job.updateMany(filter, { $set: { status: 'queued', queuedAt: now, error: '', sendAttempts: 0, lastSendError: '' } });

  const q = await queueFor(userId);
  const set = {};
  if (q.paused && ['manual', 'no_resume'].includes(q.pausedReason)) Object.assign(set, { paused: false, pausedReason: null, pausedUntil: null });
  if (idle && r.modifiedCount) set.batchStartedAt = now;
  if (Object.keys(set).length) await setQueue(userId, set);
  if (r.modifiedCount) deps.kick();
  return { queued: r.modifiedCount, status: await getQueueStatus(userId) };
}

export async function pauseQueue(userId) {
  await pauseUser(userId, 'manual');
  return getQueueStatus(userId);
}

const fmtTime = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export async function resumeQueue(userId) {
  const q = await queueFor(userId);
  const now = deps.now();
  if (q.paused) {
    if (q.pausedReason === 'daily_limit') {
      const profile = await Profile.findOne({ user: userId }).lean();
      const window = await sentInWindow(userId, now);
      if (window.length >= dailyLimitOf(profile)) throw ApiError.conflict(`Daily limit still used up — resumes on its own after ~${fmtTime(window[0].sentAt.getTime() + DAY)}`);
    } else if (q.pausedReason === 'gmail_limit' && q.pausedUntil && q.pausedUntil.getTime() > now) {
      throw ApiError.conflict(`Gmail has limited sending — resumes on its own after ~${fmtTime(q.pausedUntil)}`);
    } else if (q.pausedReason === 'smtp_auth') {
      let acct = await accountFor(userId);
      if (!acct.ok && acct.source === 'env' && (await checkSmtp()).ok) acct = await accountFor(userId);
      if (!acct.ok) throw ApiError.conflict(acct.source === 'profile' ? SEND_MESSAGES.gmailAuth : SEND_MESSAGES.smtpAuth);
    } else if (q.pausedReason === 'no_resume') {
      if (!hasResume(await Profile.findOne({ user: userId }).lean())) throw ApiError.conflict(SEND_MESSAGES.noResume);
    }
    await setQueue(userId, { paused: false, pausedReason: null, pausedUntil: null });
  }
  deps.kick();
  return getQueueStatus(userId);
}

/**
 * One email outside the queue — a reply written in the Replies inbox. Same Gmail account as the user's applications
 * (`account` from accountFor), same rolling daily limit (it counts toward it), no gap. → nodemailer info.
 * Errors become short readable ApiErrors.
 */
export async function sendDirect(userId, message, account) {
  const acct = account || (await accountFor(userId));
  if (!acct.ok) throw sendBlocked(acct);
  const now = deps.now();
  const profile = await Profile.findOne({ user: userId }).lean();
  const window = await sentInWindow(userId, now);
  if (window.length >= dailyLimitOf(profile)) {
    throw ApiError.conflict(`Daily limit (${dailyLimitOf(profile)}) used up — send after ~${fmtTime(window[0].sentAt.getTime() + DAY)}`);
  }
  try {
    return await deps.send(message, acct);
  } catch (err) {
    const kind = classifySmtpError(err);
    deps.log(`[send] reply error · ${kind} · ${err?.code || ''} ${err?.responseCode || ''}`.trim());
    if (kind === 'auth') {
      if (acct.source === 'profile') {
        throw new ApiError(503, await markGmailAuthFailed(userId)); // also pauses this user's queue
      }
      smtp = { ok: false, reason: 'auth', message: 'Gmail login failed' };
      throw new ApiError(503, SEND_MESSAGES.smtpAuth);
    }
    if (kind === 'gmail_limit') throw new ApiError(503, 'Gmail has limited sending — send again in a few hours');
    if (kind === 'recipient') throw new ApiError(502, SEND_MESSAGES.recipient);
    throw new ApiError(502, `Reply not sent (${err?.code || 'network'}) — try again`);
  }
}

/** queued → drafted */
export async function cancelQueued(job) {
  const r = await Job.findOneAndUpdate({ _id: job._id, user: job.user, status: 'queued' }, { $set: { status: 'drafted' }, $unset: { queuedAt: 1 } }, { returnDocument: 'after' });
  if (!r) throw ApiError.conflict(job.status === 'sending' ? 'Being sent right now — cannot cancel' : 'Only queued emails can be cancelled');
  return r;
}

/** failed → queued */
export async function retryFailed(job) {
  const r = await Job.findOneAndUpdate(
    { _id: job._id, user: job.user, status: 'failed' },
    { $set: { status: 'queued', queuedAt: new Date(deps.now()), error: '', lastSendError: '', sendAttempts: 0 } },
    { returnDocument: 'after' },
  );
  if (!r) throw ApiError.conflict('Only failed emails can be retried');
  deps.kick();
  return r;
}

/** TEST-sent rows → drafted again (live sends are never touched) */
export async function resetTestSends(userId) {
  const r = await Job.updateMany(
    { user: userId, status: 'sent', sentMode: 'test' },
    { $set: { status: 'drafted', sentMode: '', messageId: '', sendAttempts: 0, error: '' }, $unset: { sentAt: 1, queuedAt: 1 } },
  );
  return { reset: r.modifiedCount };
}

/** A user connected / changed / disconnected their Gmail → their next send builds a fresh transport */
export const accountChanged = (userId) => resetAccount(userId);

export function __resetSendWorker({ smtpOk = true } = {}) {
  stopSendWorker();
  busyUsers.clear();
  ticking = false;
  smtp = smtpOk ? { ok: true } : { ok: false, reason: 'missing' };
}
