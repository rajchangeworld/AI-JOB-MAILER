// Replies inbox: every REPLY_POLL_MINUTES, read new mail in the SMTP_USER Gmail (INBOX + Spam) over IMAP and keep
// ONLY messages that belong to one of our sent emails.
//
// PRIVACY (the #1 rule):
// - read-only: mailboxes are opened with EXAMINE, sources fetched with BODY.PEEK[] — nothing is ever marked read,
//   flagged, moved or deleted in Gmail
// - step 1 looks at a few headers only (Message-ID, In-Reply-To, References, From, Date). A message that doesn't
//   match is dropped right there: not stored, not logged, never fetched in full, never sent to AI
// - logs: counts and job ids only — never subjects, bodies or addresses
// - Groq gets: company, role, my original subject and their reply text (quoted history stripped, ≤ 4,000 chars)
import { env } from '../config/env.js';
import { ImapState } from '../models/ImapState.js';
import { Job } from '../models/Job.js';
import { Message } from '../models/Message.js';
import { Thread } from '../models/Thread.js';
import { ApiError } from '../utils/http.js';
import { aiPausedUntil, pauseDrafts } from './draftWorker.js';
import { AiLimitError } from './groq.js';
import { connectImap, fakeImap, imapErrorCode } from './imapClient.js';
import { classifyReply } from './replyAi.js';
import { buildIndex, matchBounce, matchHeaders, parseFull, parseHeaderLines } from './replyParser.js';
import { roleTitle } from '../utils/role.js';

const DAY = 24 * 60 * 60_000;
export const FIRST_RUN_DAYS = 30;
const CHECK_NOW_GAP_MS = 60_000;
const AUTH_RETRY_MS = 30 * 60_000; // a wrong password: don't hammer Gmail (it locks the account for a while)
const MAX_CLASSIFY_ATTEMPTS = 3;
const MAX_TEXT = 20_000;
export const BOUNCE_ERROR = 'Email bounced — this address does not exist';

// Swappable for unit tests: fake IMAP, fake clock, fake Groq, captured logs
const realDeps = {
  connect: () =>
    env.IMAP_FAKE ? fakeImap() : connectImap({ host: env.IMAP_HOST, port: env.IMAP_PORT, user: env.SMTP.user, pass: env.SMTP.pass }),
  now: () => Date.now(),
  log: (line) => console.log(line),
  classify: (input) => classifyReply(input),
  aiEnabled: () => env.AI_ENABLED,
};
const deps = { ...realDeps };
export function __setReplyDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

const account = () => (env.IMAP_FAKE ? 'fake' : String(env.SMTP.user || '').toLowerCase());
const pollMs = () => env.REPLY_POLL_MINUTES * 60_000;

let started = false;
let timer = null;
let running = null; // the check in progress (shared by the timer and "Check now")
const status = { lastCheckAt: null, lastStartAt: 0, nextCheckAt: null, error: null };

// ---------------------------------------------------------------- one check

/** Everything we sent (any user) that a reply could point at: original sends + replies sent from the app */
async function loadIndex() {
  const jobs = await Job.find({ messageId: { $nin: ['', null] }, sentAt: { $exists: true } })
    .select('_id user company role email subject sentAt sentMode messageId status')
    .lean();
  const index = buildIndex(jobs);
  if (jobs.length) {
    const byId = new Map(jobs.map((j) => [String(j._id), j]));
    const outs = await Message.find({ direction: 'out', kind: 'reply' }).select('messageId thread').populate('thread', 'job').lean();
    for (const m of outs) {
      const job = m.thread && byId.get(String(m.thread.job));
      if (job) index.byMessageId.set(String(m.messageId).toLowerCase(), job);
    }
  }
  return { index, count: jobs.length };
}

const isDelayNotice = (source) => /^Action:\s*delayed/im.test(source) && !/^Action:\s*failed/im.test(source);

/**
 * One pass over INBOX + Spam. Returns counts only.
 * → { scanned, matched, ignored, stored, byCategory, newByUser: Map<userId, n> }
 */
async function runCheck() {
  const counts = { scanned: 0, matched: 0, ignored: 0, stored: 0, duplicates: 0, newByUser: new Map(), newThreads: [] };
  const { index, count } = await loadIndex();
  if (!count) return { ...counts, skipped: 'nothing sent yet' }; // nothing could match → don't even open the inbox

  const imap = await deps.connect();
  try {
    for (const box of await imap.mailboxes()) {
      await scanMailbox(imap, box, index, counts);
    }
  } finally {
    await imap.close().catch(() => {});
  }
  return counts;
}

async function scanMailbox(imap, box, index, counts) {
  const mb = await imap.open(box.path);
  const key = { account: account(), mailbox: box.path };
  const state = await ImapState.findOne(key).lean();
  const fresh = !state || state.uidValidity !== mb.uidValidity; // first run, or Gmail renumbered the mailbox
  const since = new Date(deps.now() - FIRST_RUN_DAYS * DAY);
  let uids = [];
  const nothingNew = !fresh && mb.uidNext > 0 && mb.uidNext - 1 <= (state.lastUid || 0);
  if (mb.exists > 0 && !nothingNew) uids = fresh ? await imap.uidsSince(since) : await imap.uidsAfter(state.lastUid || 0);

  const heads = uids.length ? await imap.headers(uids) : [];
  counts.scanned += heads.length;
  const candidates = [];
  for (const m of heads) {
    const h = parseHeaderLines(m.headers);
    if (!h.date && m.internalDate) h.date = new Date(m.internalDate);
    const hit = matchHeaders(h, index);
    if (!hit) {
      counts.ignored++; // not ours: forgotten right here
      continue;
    }
    candidates.push({ uid: m.uid, h, hit });
  }

  for (const c of candidates) {
    // already stored (UIDVALIDITY rescan / a message seen in both INBOX and Spam)?
    if (c.hit.job && c.h.messageId && (await Message.exists({ user: c.hit.job.user, messageId: c.h.messageId }))) {
      counts.duplicates++;
      continue;
    }
    const source = await imap.source(c.uid);
    if (!source) continue;
    let job = c.hit.job;
    let bounce = false;
    if (c.hit.how === 'bounce?') {
      const raw = source.toString('utf8');
      job = job || matchBounce(raw, index);
      if (!job || isDelayNotice(raw)) {
        counts.ignored++; // someone else's bounce, or only a "still trying" delay notice
        continue;
      }
      bounce = true;
    }
    const parsed = await parseFull(source);
    if (!parsed.messageId) parsed.messageId = `<imap-${box.name.toLowerCase()}-${mb.uidValidity}-${c.uid}@ajm.local>`;
    counts.matched++;
    const stored = await storeInbound(job, parsed, { uid: c.uid, mailbox: box.name, bounce });
    if (!stored) {
      counts.duplicates++;
      continue;
    }
    counts.stored++;
    const u = String(job.user);
    counts.newByUser.set(u, (counts.newByUser.get(u) || 0) + 1);
    deps.log(`[replies] job ${job._id} · ${bounce ? 'bounce' : 'reply'} stored (${box.name}, matched by ${bounce ? 'bounce' : c.hit.how})`);
  }

  const lastUid = Math.max(fresh ? 0 : state.lastUid || 0, ...uids, (mb.uidNext || 1) - 1);
  await ImapState.updateOne(key, { $set: { uidValidity: mb.uidValidity, lastUid, lastCheckAt: new Date(deps.now()) } }, { upsert: true });
}

// ---------------------------------------------------------------- storing a matched message

const isDup = (err) => err?.code === 11000;

/** Thread for the job (created with my original email as its first message) */
async function threadFor(job, parsed, bounce) {
  const existing = await Thread.findOne({ job: job._id });
  if (existing) return existing;
  const thread = await Thread.findOneAndUpdate(
    { job: job._id },
    {
      $setOnInsert: {
        user: job.user,
        job: job._id,
        company: job.company,
        role: roleTitle(job.role),
        fromEmail: bounce ? '' : parsed.from,
        fromName: bounce ? '' : parsed.fromName,
        category: bounce ? 'bounce' : 'unclassified',
        lastMessageAt: parsed.date,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );
  await Message.create({
    thread: thread._id,
    user: job.user,
    direction: 'out',
    kind: 'original',
    from: String(env.SMTP.user || '').toLowerCase(),
    to: job.email,
    subject: job.subject,
    text: (await Job.findById(job._id).select('body').lean())?.body || '',
    date: job.sentAt,
    messageId: String(job.messageId).toLowerCase(),
    sentMode: job.sentMode || '',
  }).catch((err) => {
    if (!isDup(err)) throw err;
  });
  return thread;
}

/** → the stored Message, or null if it was already there */
async function storeInbound(job, parsed, { uid, mailbox, bounce }) {
  const thread = await threadFor(job, parsed, bounce);
  let message;
  try {
    message = await Message.create({
      thread: thread._id,
      user: job.user,
      direction: 'in',
      kind: 'inbound',
      from: parsed.from,
      fromName: parsed.fromName,
      to: parsed.to,
      replyTo: parsed.replyTo || '',
      subject: parsed.subject.slice(0, 500),
      text: (bounce ? parsed.text.slice(0, 1500) : parsed.text).slice(0, MAX_TEXT),
      date: parsed.date,
      messageId: parsed.messageId,
      inReplyTo: parsed.inReplyTo[0] || '',
      references: parsed.references.slice(-30),
      gmailUid: uid,
      mailbox,
      isBounce: bounce,
    });
  } catch (err) {
    if (isDup(err)) return null;
    throw err;
  }

  const newer = !thread.lastMessageAt || parsed.date >= thread.lastMessageAt;
  const set = { unread: true, archived: false };
  if (newer) set.lastMessageAt = parsed.date;
  if (bounce) Object.assign(set, { category: 'bounce', classifyPending: false, summary: 'The email was not delivered — this address does not exist.', nextStep: 'Find the correct company email, edit the row and Retry.' });
  else {
    if (!thread.fromEmail) Object.assign(set, { fromEmail: parsed.from, fromName: parsed.fromName });
    if (newer && thread.category !== 'bounce') Object.assign(set, { category: 'unclassified', classifyPending: true, classifyAttempts: 0 });
  }
  await Thread.updateOne({ _id: thread._id }, { $set: set });

  const jobSet = { hasReply: true, replyThreadId: thread._id, replyCategory: set.category || thread.category };
  if (bounce) Object.assign(jobSet, { status: 'failed', error: BOUNCE_ERROR, bouncedAt: new Date(deps.now()) });
  await Job.updateOne({ _id: job._id }, { $set: jobSet });
  return message;
}

// ---------------------------------------------------------------- AI classification (after IMAP is closed)

/** Classify threads waiting for it. Groq's daily limit → they stay 'unclassified' and are retried later. */
export async function classifyPending() {
  const out = { classified: 0, failed: 0, waiting: 0, byCategory: {} };
  if (!deps.aiEnabled() || aiPausedUntil()) {
    out.waiting = await Thread.countDocuments({ classifyPending: true });
    return out;
  }
  const threads = await Thread.find({ classifyPending: true, classifyAttempts: { $lt: MAX_CLASSIFY_ATTEMPTS } }).sort({ lastMessageAt: 1 }).limit(25);
  for (const t of threads) {
    const [job, last] = await Promise.all([
      Job.findById(t.job).select('company role subject').lean(),
      Message.findOne({ thread: t._id, direction: 'in', isBounce: false }).sort({ date: -1 }).select('text date').lean(),
    ]);
    if (!job || !last) {
      await Thread.updateOne({ _id: t._id }, { $set: { classifyPending: false } });
      continue;
    }
    let r;
    try {
      r = await deps.classify({ company: job.company, role: roleTitle(job.role), mySubject: job.subject, theirReply: last.text });
    } catch (err) {
      if (err instanceof AiLimitError) {
        pauseDrafts(err.resetAt); // one Groq quota for drafts, finder and replies
        out.waiting = await Thread.countDocuments({ classifyPending: true });
        deps.log(`[replies] Groq daily limit — ${out.waiting} repl${out.waiting === 1 ? 'y waits' : 'ies wait'} as unclassified`);
        return out;
      }
      out.failed++;
      await Thread.updateOne({ _id: t._id }, { $inc: { classifyAttempts: 1 } });
      deps.log(`[replies] job ${t.job} · classify failed (${err?.code || 'error'})`);
      continue;
    }
    // a newer reply may have arrived meanwhile: only apply if the thread still waits for this one
    const done = await Thread.updateOne(
      { _id: t._id, classifyPending: true, lastMessageAt: t.lastMessageAt },
      { $set: { category: r.category, summary: r.summary, nextStep: r.nextStep, deadline: r.deadline, classifyPending: false } },
    );
    if (done.modifiedCount) {
      await Job.updateOne({ _id: t.job }, { $set: { replyCategory: r.category } });
      out.classified++;
      out.byCategory[r.category] = (out.byCategory[r.category] || 0) + 1;
      deps.log(`[replies] job ${t.job} · classified ${r.category} · ${r.tokens} tokens`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- scheduling

function schedule(ms) {
  clearTimeout(timer);
  if (!started) return;
  status.nextCheckAt = new Date(deps.now() + ms);
  timer = setTimeout(() => {
    checkOnce().catch(() => {});
  }, ms);
  timer.unref?.();
}

const countsLine = (c, k) =>
  `[replies] check · scanned ${c.scanned} · matched ${c.matched} · ignored ${c.ignored}` +
  `${c.duplicates ? ` · already stored ${c.duplicates}` : ''} · new ${c.stored}` +
  `${k.classified ? ` · classified ${Object.entries(k.byCategory).map(([cat, n]) => `${cat} ${n}`).join(', ')}` : ''}` +
  `${k.waiting ? ` · waiting for AI ${k.waiting}` : ''}`;

/** One full check (IMAP + classification). Concurrent callers share the running check. */
export function checkOnce() {
  if (running) return running;
  running = (async () => {
    status.lastStartAt = deps.now();
    let counts;
    try {
      counts = await runCheck();
      if (status.error) deps.log('[replies] Gmail check ok again');
      status.error = null;
    } catch (err) {
      const code = imapErrorCode(err);
      const changed = status.error !== code;
      status.error = code;
      if (changed) deps.log(`[replies] Gmail check failed — ${code}`); // status code only, never server text
      schedule(err?.authenticationFailed ? AUTH_RETRY_MS : pollMs());
      throw err;
    }
    status.lastCheckAt = new Date(deps.now());
    const k = await classifyPending().catch((err) => {
      deps.log(`[replies] classify step failed (${err?.code || 'error'})`);
      return { classified: 0, byCategory: {}, waiting: 0 };
    });
    if (!counts.skipped && (counts.scanned || counts.stored || k.classified)) deps.log(countsLine(counts, k));
    schedule(pollMs());
    return { ...counts, classify: k };
  })().finally(() => {
    running = null;
  });
  return running;
}

/** "Check now" (POST /replies/check-now): at most once per 60s → { newReplies } for this user */
export async function checkNow(userId) {
  if (!env.REPLIES_ENABLED) throw new ApiError(503, 'Replies OFF — set SMTP_USER / SMTP_PASS in backend/.env');
  if (!running) {
    const wait = status.lastStartAt + CHECK_NOW_GAP_MS - deps.now();
    if (status.lastStartAt && wait > 0) {
      throw new ApiError(429, `Just checked — try again in ${Math.ceil(wait / 1000)}s`, { retryInSeconds: Math.ceil(wait / 1000) });
    }
  }
  let r;
  try {
    r = await checkOnce();
  } catch {
    throw new ApiError(502, `Gmail check failed (${status.error || 'error'}) — it will retry on its own shortly`);
  }
  return { newReplies: r.newByUser.get(String(userId)) || 0, checkedAt: status.lastCheckAt };
}

export function getReplyStatus() {
  return {
    enabled: env.REPLIES_ENABLED,
    lastCheckAt: status.lastCheckAt,
    nextCheckAt: started ? status.nextCheckAt : null,
    pollMinutes: env.REPLY_POLL_MINUTES,
    checking: Boolean(running),
    ...(status.error && { error: status.error }),
  };
}

/** Starts polling. The first check waits `firstDelayMs` (nodemon restarts shouldn't each log in to Gmail). */
export function startReplyWorker({ firstDelayMs = 30_000 } = {}) {
  if (!env.REPLIES_ENABLED) return { enabled: false, reason: 'SMTP_USER / SMTP_PASS missing' };
  started = true;
  schedule(firstDelayMs);
  return { enabled: true, pollMinutes: env.REPLY_POLL_MINUTES };
}

export function stopReplyWorker() {
  started = false;
  clearTimeout(timer);
  timer = null;
  status.nextCheckAt = null;
}

export function __resetReplyWorker() {
  stopReplyWorker();
  running = null;
  Object.assign(status, { lastCheckAt: null, lastStartAt: 0, nextCheckAt: null, error: null });
}

