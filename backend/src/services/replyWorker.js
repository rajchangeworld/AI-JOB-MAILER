// Replies inbox: every REPLY_POLL_MINUTES, read new mail (INBOX + Spam) over IMAP and keep ONLY messages that belong
// to one of our sent emails. Inboxes read:
//   - each user's OWN Gmail (connected in Profile), for what they sent from it — cursor per user + account
//   - the SMTP_USER Gmail (backend/.env), shared, for everything that went out from it (users without their own
//     Gmail, and older sends) — one cursor for that account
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
import { Profile } from '../models/Profile.js';
import { Thread } from '../models/Thread.js';
import { markGmailAuthFailed, sendingAccount } from './mailAccount.js';
import { getMetadata, getRawMessage, listMessageIds } from './gmailApi.js';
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

// Swappable for unit tests: fake IMAP, fake clock, fake Groq, captured logs. `connect({ user, pass })` logs in to one
// Gmail account (the user's own, or SMTP_USER).
const realDeps = {
  connect: ({ user, pass }) => (env.IMAP_FAKE ? fakeImap() : connectImap({ host: env.IMAP_HOST, port: env.IMAP_PORT, user, pass })),
  now: () => Date.now(),
  log: (line) => console.log(line),
  classify: (input) => classifyReply(input),
  aiEnabled: () => env.AI_ENABLED,
};
const deps = { ...realDeps };
export function __setReplyDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

const envAccount = () => (env.IMAP_FAKE ? 'fake' : String(env.SMTP.user || '').toLowerCase());
const envInboxReady = () => Boolean(env.SMTP.user && env.SMTP.pass) || env.IMAP_FAKE;
const pollMs = () => env.REPLY_POLL_MINUTES * 60_000;
const ENV_KEY = 'env';

let started = false;
let skipEnvInbox = false; // SMTP_USER's password is wrong (startup check) → don't log in with it
let timer = null;
let running = null; // the check in progress (shared by the timer and "Check now")
// `error` = the SMTP_USER inbox; `errors` = per user, for their own Gmail (status codes only, never server text)
const status = { lastCheckAt: null, lastStartAt: 0, nextCheckAt: null, error: null, errors: new Map(), envRetryAt: 0 };

// ---------------------------------------------------------------- one check

const JOB_FIELDS = '_id user company role email subject sentAt sentMode sentFrom messageId messageIdAlt status';

/**
 * What a reply in ONE inbox could point at: emails sent from that account (original sends + replies sent from the
 * app). `jobFilter` / `msgFilter` pick them.
 */
async function loadIndex(jobFilter, msgFilter) {
  const jobs = await Job.find({ ...jobFilter, messageId: { $nin: ['', null] }, sentAt: { $exists: true } }).select(JOB_FIELDS).lean();
  const index = buildIndex(jobs);
  const outs = await Message.find({ ...msgFilter, direction: 'out', kind: 'reply' }).select('messageId messageIdAlt thread').populate('thread', 'job').lean();
  const byId = new Map(jobs.map((j) => [String(j._id), j]));
  const missing = outs.map((m) => m.thread?.job).filter((id) => id && !byId.has(String(id)));
  if (missing.length) for (const j of await Job.find({ _id: { $in: missing } }).select(JOB_FIELDS).lean()) byId.set(String(j._id), j);
  for (const m of outs) {
    const job = m.thread && byId.get(String(m.thread.job));
    if (job) index.byMessageId.set(String(m.messageId).toLowerCase(), job);
    if (job && m.messageIdAlt) index.byMessageId.set(String(m.messageIdAlt).toLowerCase(), job);
  }
  return { index, count: jobs.length + outs.length };
}

/**
 * The inboxes to read this time → [{ kind, key, user, account, auth | api, jobFilter, msgFilter }]
 *   user's own Gmail: their emails sent from it (cursor: user + account) — kind 'imap' (App Password) or
 *     'gmail_api' (Connect with Google, only when gmail.readonly was granted)
 *   SMTP_USER: every email sent from it or before `sentFrom` existed (cursor: account only, user = null)
 */
async function inboxes() {
  const out = [];
  const envOn = envInboxReady() && !skipEnvInbox && status.envRetryAt <= deps.now();
  const envAddr = String(env.SMTP.user || '').toLowerCase();
  const own = await Profile.find({ 'gmail.address': { $nin: ['', null] }, 'gmail.status': { $ne: 'auth_failed' } })
    .select('user gmail.address gmail.method gmail.repliesEnabled')
    .lean();
  for (const p of own) {
    const google = p.gmail.method === 'google';
    if (google && !p.gmail.repliesEnabled) continue; // gmail.readonly not granted → replies off for this Gmail
    // their Gmail IS the SMTP_USER inbox → the shared scan below reads it already (one login, not two)
    if (!google && envOn && !env.IMAP_FAKE && p.gmail.address === envAddr) continue;
    const acct = await sendingAccount(p.user);
    if (acct.source !== 'profile' || !acct.ok) {
      if (acct.message) status.errors.set(String(p.user), acct.reason || 'error');
      continue;
    }
    out.push({
      kind: google ? 'gmail_api' : 'imap',
      api: acct.gmailClient,
      key: String(p.user),
      user: p.user,
      account: acct.address,
      auth: acct.getAuth,
      jobFilter: { user: p.user, sentFrom: acct.address },
      msgFilter: { user: p.user, from: acct.address },
    });
  }
  if (envOn) {
    const addr = envAddr;
    out.push({
      kind: 'imap',
      key: ENV_KEY,
      user: null,
      account: envAccount(),
      auth: () => ({ user: env.SMTP.user, pass: env.SMTP.pass }),
      jobFilter: { sentFrom: { $in: ['', null, addr] } },
      msgFilter: { from: { $in: ['', null, addr] } },
    });
  }
  return out;
}

const isDelayNotice = (source) => /^Action:\s*delayed/im.test(source) && !/^Action:\s*failed/im.test(source);

/**
 * One pass over INBOX + Spam of every inbox. Returns counts only; a failing inbox doesn't stop the others.
 * → { scanned, matched, ignored, stored, byCategory, newByUser: Map<userId, n>, failed: [{ key, code }] }
 */
async function runCheck() {
  const counts = { scanned: 0, matched: 0, ignored: 0, stored: 0, duplicates: 0, newByUser: new Map(), newThreads: [], failed: [], inboxes: 0 };
  for (const box of await inboxes()) {
    const { index, count } = await loadIndex(box.jobFilter, box.msgFilter);
    if (!count) {
      status.errors.delete(box.key); // nothing sent from it yet → nothing could match: don't even log in
      if (box.key === ENV_KEY) status.error = null;
      continue;
    }
    counts.inboxes++;
    try {
      if (box.kind === 'gmail_api') await checkGmailApi(box, index, counts);
      else await checkInbox(box, index, counts);
      if (box.key === ENV_KEY) {
        if (status.error) deps.log('[replies] Gmail check ok again');
        status.error = null;
      } else status.errors.delete(box.key);
    } catch (err) {
      const googleAuth = Boolean(err?.google && err.code === 'EAUTH'); // invalid_grant / 401 / scope removed
      const code = googleAuth ? 'Google access expired' : err?.google || err?.code === 'EGMAILAPI' ? `Gmail API ${err.responseCode || err.code}` : imapErrorCode(err);
      const auth = Boolean(err?.authenticationFailed) || googleAuth;
      counts.failed.push({ key: box.key, code, auth });
      if (box.key === ENV_KEY) {
        if (status.error !== code) deps.log(`[replies] Gmail check failed — ${code}`); // status code only, never server text
        status.error = code;
        // a wrong password: don't hammer Gmail (it locks the account for a while)
        if (err?.authenticationFailed) status.envRetryAt = deps.now() + AUTH_RETRY_MS;
      } else {
        if (status.errors.get(box.key) !== code) deps.log(`[replies] user ${box.key} · own Gmail check failed — ${code}`);
        status.errors.set(box.key, code);
        if (auth) await markGmailAuthFailed(box.user); // → "connect your Gmail again" in Profile; their queue pauses
      }
    }
  }
  if (!counts.inboxes && !counts.failed.length) counts.skipped = 'nothing sent yet';
  return counts;
}

async function checkInbox(box, index, counts) {
  const imap = await deps.connect(box.auth());
  try {
    for (const mailbox of await imap.mailboxes()) await scanMailbox(imap, mailbox, index, counts, box);
  } finally {
    await imap.close().catch(() => {});
  }
}

async function scanMailbox(imap, box, index, counts, inbox) {
  const mb = await imap.open(box.path);
  const key = { user: inbox.user, account: inbox.account, mailbox: box.path }; // a new account → its own cursor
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
    await storeCandidate(c, index, counts, {
      fetchSource: () => imap.source(c.uid),
      mailbox: box.name,
      uid: c.uid,
      fallbackId: `<imap-${box.name.toLowerCase()}-${mb.uidValidity}-${c.uid}@ajm.local>`,
    });
  }

  const lastUid = Math.max(fresh ? 0 : state.lastUid || 0, ...uids, (mb.uidNext || 1) - 1);
  await ImapState.updateOne(key, { $set: { uidValidity: mb.uidValidity, lastUid, lastCheckAt: new Date(deps.now()) } }, { upsert: true });
}

/** One header match → (full message fetched only now) → stored. Same for IMAP and the Gmail API. */
async function storeCandidate(c, index, counts, { fetchSource, mailbox, uid, fallbackId, gmailId = '' }) {
  // already stored (UIDVALIDITY rescan / a message seen in both INBOX and Spam)?
  if (c.hit.job && c.h.messageId && (await Message.exists({ user: c.hit.job.user, messageId: c.h.messageId }))) {
    counts.duplicates++;
    return;
  }
  const source = await fetchSource();
  if (!source) return;
  let job = c.hit.job;
  let bounce = false;
  if (c.hit.how === 'bounce?') {
    const raw = source.toString('utf8');
    job = job || matchBounce(raw, index);
    if (!job || isDelayNotice(raw)) {
      counts.ignored++; // someone else's bounce, or only a "still trying" delay notice
      return;
    }
    bounce = true;
  }
  const parsed = await parseFull(source);
  if (!parsed.messageId) parsed.messageId = fallbackId;
  counts.matched++;
  const stored = await storeInbound(job, parsed, { uid, mailbox, bounce, gmailId });
  if (!stored) {
    counts.duplicates++;
    return;
  }
  counts.stored++;
  const u = String(job.user);
  counts.newByUser.set(u, (counts.newByUser.get(u) || 0) + 1);
  deps.log(`[replies] job ${job._id} · ${bounce ? 'bounce' : 'reply'} stored (${mailbox}, matched by ${bounce ? 'bounce' : c.hit.how})`);
}

const GMAIL_LABELS = [
  { id: 'INBOX', name: 'INBOX' },
  { id: 'SPAM', name: 'Spam' },
];

/**
 * "Connect with Google" + gmail.readonly: the same two steps through the Gmail API, READ-ONLY (only GET requests).
 * messages.list (INBOX + SPAM, newer than the last check) → messages.get format=metadata (the 5 headers) → only for
 * a match messages.get format=raw (the RFC 822 source, parsed exactly like an IMAP message).
 * Cursor per user + account: the newest internalDate seen (ImapState, mailbox 'gmail-api').
 */
async function checkGmailApi(box, index, counts) {
  const key = { user: box.user, account: box.account, mailbox: 'gmail-api' };
  const state = await ImapState.findOne(key).lean();
  const last = state?.lastInternalDate || 0;
  // a minute of overlap: a message that arrived during the last check isn't missed (stored ones are skipped)
  const query = last ? `after:${Math.floor(last / 1000) - 60}` : `newer_than:${FIRST_RUN_DAYS}d`;
  let newest = last;
  for (const label of GMAIL_LABELS) {
    const ids = await listMessageIds(box.api, { labelId: label.id, query });
    for (const id of ids) {
      const meta = await getMetadata(box.api, id);
      counts.scanned++;
      newest = Math.max(newest, meta.internalDate || 0);
      const h = parseHeaderLines(meta.headers);
      if (!h.date && meta.internalDate) h.date = new Date(meta.internalDate);
      const hit = matchHeaders(h, index);
      if (!hit) {
        counts.ignored++; // not ours: forgotten right here
        continue;
      }
      await storeCandidate({ h, hit }, index, counts, {
        fetchSource: () => getRawMessage(box.api, id),
        mailbox: label.name,
        fallbackId: `<gmail-${id}@ajm.local>`,
        gmailId: id,
      });
    }
  }
  await ImapState.updateOne(
    key,
    { $set: { uidValidity: 'gmail-api', lastInternalDate: newest, lastCheckAt: new Date(deps.now()) } },
    { upsert: true },
  );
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
    from: job.sentFrom || String(env.SMTP.user || '').toLowerCase(),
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
async function storeInbound(job, parsed, { uid, mailbox, bounce, gmailId = '' }) {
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
      gmailId,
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
    } catch (err) {
      deps.log(`[replies] check failed (${err?.code || 'error'})`);
      schedule(pollMs());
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
  const own = await Profile.exists({ user: userId, 'gmail.address': { $nin: ['', null] } });
  if (!own && !envInboxReady()) throw new ApiError(503, 'Replies OFF — connect your Gmail in Profile');
  status.envRetryAt = 0; // a manual check tries SMTP_USER again too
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
    throw new ApiError(502, 'Gmail check failed — it will retry on its own shortly');
  }
  // this user's inbox failed → say so (the code only)
  const mine = r.failed.find((f) => f.key === String(userId)) || (own ? null : r.failed.find((f) => f.key === ENV_KEY));
  if (mine) {
    const what = mine.auth && mine.key !== ENV_KEY ? ' — connect your Gmail again in Profile' : ' — it will retry on its own shortly';
    throw new ApiError(502, `Gmail check failed (${mine.code})${what}`);
  }
  return { newReplies: r.newByUser.get(String(userId)) || 0, checkedAt: status.lastCheckAt };
}

/** For the Replies page. With `userId`: the error of the inbox this user is read from (their own Gmail or SMTP_USER). */
export function getReplyStatus(userId) {
  const ownError = userId ? status.errors.get(String(userId)) : null;
  const error = ownError || status.error;
  return {
    enabled: true,
    lastCheckAt: status.lastCheckAt,
    nextCheckAt: started ? status.nextCheckAt : null,
    pollMinutes: env.REPLY_POLL_MINUTES,
    checking: Boolean(running),
    ...(error && { error }),
  };
}

/**
 * Starts polling. The first check waits `firstDelayMs` (nodemon restarts shouldn't each log in to Gmail).
 * `skipEnv`: SMTP_USER's password is known to be wrong → only users' own Gmail accounts are read.
 */
export function startReplyWorker({ firstDelayMs = 30_000, skipEnv = false } = {}) {
  started = true;
  skipEnvInbox = skipEnv;
  schedule(firstDelayMs);
  return {
    enabled: true,
    pollMinutes: env.REPLY_POLL_MINUTES,
    envInbox: envInboxReady() && !skipEnv,
  };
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
  skipEnvInbox = false;
  status.errors.clear();
  Object.assign(status, { lastCheckAt: null, lastStartAt: 0, nextCheckAt: null, error: null, envRetryAt: 0 });
}

