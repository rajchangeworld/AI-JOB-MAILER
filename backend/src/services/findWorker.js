// In-process email-finder queue (same pattern as draftWorker). Single server instance.
// pending + no email → 'finding' → findEmail() → found: email saved, 'pending' → draftWorker
//                                             → not_found / skipped (with a reason) / back to 'pending' on errors
// not_found → automatic retry in 30s (`nextRetryAt`, run by the retry worker), each time with searches the row
// hasn't run yet: at most FIND_MAX_TRIES searches and FIND_TOTAL_CREDITS Tavily credits per company, and none
// while the month's Tavily budget is low. "Find again" (manual) always runs one more search.
import { EventEmitter } from 'node:events';
import { env } from '../config/env.js';
import { FIND_MAX_TRIES, FIND_TOTAL_CREDITS, Job, RETRY_DELAY_MS } from '../models/Job.js';
import { creditsThisMonth, firstOfNextMonth } from '../models/AiUsage.js';
import { TavilyAuthError, TavilyError, TavilyLimitError } from './tavily.js';
import { AiError } from './groq.js';
import { findEmail } from './emailFinder.js';
import { enqueue as enqueueDraft } from './draftWorker.js';

export const FINDER_OFF_MESSAGE = 'Email finder is off — set TAVILY_API_KEY in backend/.env';
export const TAVILY_LIMIT_MESSAGE = 'Tavily monthly free limit used up — add the email yourself or wait for next month';
const NO_CREDITS_LEFT = `No public HR email found · the automatic searches used their ${FIND_TOTAL_CREDITS} Tavily credits`;
const AUTH_MESSAGE = 'Problem finding the email: TAVILY_API_KEY is wrong — check backend/.env';
/** Below this many Tavily credits left this month: no automatic retries (manual "Find again" still works) */
export const LOW_MONTHLY_CREDITS = 50;

/** Emits 'result' { jobId, userId, result } after every company (tests / debugging) */
export const findEvents = new EventEmitter();

const queue = [];
const waiting = new Set();
const running = [];
let pausedUntil = null; // ms timestamp while the monthly Tavily budget is used up
let resumeTimer = null;

const NO_EMAIL = { $in: ['', null] };
const isPaused = () => pausedUntil !== null && pausedUntil > Date.now();
const isObjectId = (id) => /^[a-f\d]{24}$/i.test(String(id));
const log = (line) => console.log(line);
const budgetLeft = async () => env.TAVILY_MONTHLY_CREDITS - (await creditsThisMonth('tavily'));

// ---------------------------------------------------------------- enqueue

/**
 * Queue a user's 'pending' rows that have NO email. `ids` omitted → all of them. → { started, message? }
 * `manual` = "Find again": one search with its own credit cap, no automatic retry after it.
 */
export async function enqueue(userId, ids, { manual = false } = {}) {
  const filter = { user: userId, status: 'pending', email: NO_EMAIL };
  if (ids) {
    const valid = [...new Set(ids.map(String))].filter(isObjectId);
    if (!valid.length) return { started: 0 };
    filter._id = { $in: valid };
  }
  const park = async (message) => {
    await Job.updateMany(filter, { $set: { error: message, nextRetryAt: null } });
    return { started: 0, message };
  };
  if (!env.FINDER_ENABLED) return park(FINDER_OFF_MESSAGE);
  if (isPaused()) return park(TAVILY_LIMIT_MESSAGE);
  if ((await budgetLeft()) < env.FIND_MAX_CREDITS) {
    pause(firstOfNextMonth());
    return park(TAVILY_LIMIT_MESSAGE);
  }

  const rows = await Job.find(filter).select('_id').sort({ order: 1, _id: 1 }).lean();
  if (!rows.length) return { started: 0 };
  await Job.updateMany(
    { _id: { $in: rows.map((r) => r._id) }, status: 'pending' },
    { $set: { status: 'finding', error: '', nextRetryAt: null, findManual: manual } },
  );
  for (const r of rows) {
    const id = String(r._id);
    if (!waiting.has(id)) {
      waiting.add(id);
      queue.push({ id, userId: String(userId) });
    }
  }
  pump();
  return { started: rows.length };
}

function pump() {
  while (running.length < env.FIND_CONCURRENCY && queue.length && !isPaused()) {
    const item = queue.shift();
    waiting.delete(item.id);
    running.push(item);
    findOne(item)
      .catch((err) => console.error(`✖ find worker: ${err.message}`))
      .finally(() => {
        running.splice(running.indexOf(item), 1);
        pump();
      });
  }
}

/** Save only if nobody touched the row since it was read — an edit or delete wins */
async function settle(job, set) {
  const r = await Job.updateOne(
    { _id: job._id, user: job.user, status: 'finding', updatedAt: job.updatedAt },
    { $set: { ...set, findCheckedAt: new Date() } },
  );
  return r.modifiedCount > 0;
}

const shortError = (err) =>
  `Problem finding the email: ${err instanceof TavilyError || err instanceof AiError ? err.message : 'something went wrong'} — try again`;

/** not_found → when to search again automatically (null = no more automatic tries) + a note for the row */
export function nextFindRetry({ manual, attempts, creditsUsed, monthlyLeft }, now = Date.now()) {
  if (manual || attempts >= FIND_MAX_TRIES) return { nextRetryAt: null, note: '' };
  if (FIND_TOTAL_CREDITS - creditsUsed < 1) return { nextRetryAt: null, note: ` · stopped: ${FIND_TOTAL_CREDITS} Tavily credits used for this company` };
  if (monthlyLeft < LOW_MONTHLY_CREDITS) {
    return { nextRetryAt: null, note: ` · auto-retry off: only ${Math.max(0, monthlyLeft)} Tavily credits left this month` };
  }
  return { nextRetryAt: new Date(now + RETRY_DELAY_MS), note: '' };
}

/** The per-row search history after one try */
const historyFields = (job, trace, attempts) => ({
  findAttempts: attempts,
  findCredits: (job.findCredits || 0) + (trace?.credits || 0),
  findQueries: [...new Set([...(job.findQueries || []), ...(trace?.queries || [])])],
  findDomain: trace?.domain || job.findDomain || '',
  findManual: false,
});

async function findOne({ id, userId }) {
  const job = await Job.findOne({ _id: id, user: userId });
  if (!job || job.status !== 'finding') return; // deleted or edited while it waited
  if (job.email) {
    // an email was typed meanwhile → draft instead
    if (await settle(job, { status: 'pending', error: '' })) await enqueueDraft(userId, [id]);
    return;
  }
  if ((await budgetLeft()) < env.FIND_MAX_CREDITS) {
    await settle(job, { status: 'pending', error: TAVILY_LIMIT_MESSAGE });
    pause(firstOfNextMonth());
    return;
  }

  const manual = Boolean(job.findManual);
  const attempts = (job.findAttempts || 0) + 1;
  // automatic tries share FIND_TOTAL_CREDITS; a manual "Find again" gets the normal per-search cap
  const maxCredits = manual ? env.FIND_MAX_CREDITS : Math.min(env.FIND_MAX_CREDITS, FIND_TOTAL_CREDITS - (job.findCredits || 0));
  if (maxCredits < 1) {
    await settle(job, { status: 'not_found', error: `${NO_CREDITS_LEFT} — use Find again or add the email yourself`, nextRetryAt: null, findManual: false });
    return;
  }

  let result;
  try {
    result = await findEmail(job, { maxCredits, usedQueries: job.findQueries || [], knownDomain: job.findDomain || '' });
  } catch (err) {
    const history = historyFields(job, err.trace, attempts);
    if (err instanceof TavilyLimitError) {
      await settle(job, { status: 'pending', error: TAVILY_LIMIT_MESSAGE, ...history });
      pause(err.resetAt);
    } else if (err instanceof TavilyAuthError) {
      await settle(job, { status: 'pending', error: AUTH_MESSAGE, ...history });
      await drain(AUTH_MESSAGE); // every search would fail the same way
    } else {
      await settle(job, { status: 'pending', error: shortError(err), ...history });
    }
    log(`[find] job ${id} · error ${err.code || err.name}`);
    findEvents.emit('result', { jobId: id, userId, error: err });
    return;
  }

  const t = result.trace;
  const history = historyFields(job, t, attempts);
  let saved = false;
  let retry = { nextRetryAt: null, note: '' };
  if (result.status === 'found') {
    saved = await settle(job, {
      email: result.email,
      emailSource: result.sourceUrl || '',
      emailConfidence: result.confidence,
      emailFoundAt: new Date(),
      status: 'pending',
      error: '',
      nextRetryAt: null,
      ...history,
    });
    if (saved) await enqueueDraft(userId, [id]); // hand over to the drafter
  } else if (result.status === 'not_found') {
    retry = nextFindRetry({ manual, attempts, creditsUsed: history.findCredits, monthlyLeft: await budgetLeft() });
    saved = await settle(job, { status: 'not_found', error: `${result.error}${retry.note}`, nextRetryAt: retry.nextRetryAt, ...history });
  } else {
    saved = await settle(job, { status: result.status, error: result.error, nextRetryAt: null, ...history });
  }
  log(
    `[find] job ${id} · ${result.status}${result.confidence ? ` (${result.confidence})` : ''}${saved ? '' : ' · discarded (row changed)'} · ` +
      `try ${attempts}${manual ? ' (manual)' : ''} · ${t.credits} Tavily credits (${history.findCredits} for this company) · ` +
      `Groq ${t.groq.calls} calls / ${t.groq.tokens} tokens${retry.nextRetryAt ? ' · retry in 30s' : ''}`,
  );
  findEvents.emit('result', { jobId: id, userId, result, saved });
}

async function drain(error) {
  const items = queue.splice(0);
  waiting.clear();
  if (items.length) {
    await Job.updateMany({ _id: { $in: items.map((i) => i.id) }, status: 'finding' }, { $set: { status: 'pending', error } });
  }
}

/** Monthly Tavily credits used up: stop until `resetAt` (the 1st of next month), then pick up the parked rows */
function pause(resetAt) {
  pausedUntil = new Date(resetAt).getTime();
  drain(TAVILY_LIMIT_MESSAGE).catch((err) => console.error(`✖ find worker: ${err.message}`));
  scheduleResume();
  log(`[find] Tavily monthly limit reached — paused until ${new Date(pausedUntil).toISOString()}`);
}

function scheduleResume() {
  clearTimeout(resumeTimer);
  // setTimeout can't wait longer than ~24.8 days → check at most once a day
  const wait = Math.min(Math.max(0, pausedUntil - Date.now()) + 5000, 24 * 60 * 60_000);
  resumeTimer = setTimeout(() => (isPaused() ? scheduleResume() : resume()), wait);
  resumeTimer.unref?.();
}

async function resume() {
  pausedUntil = null;
  resumeTimer = null;
  try {
    const parked = await Job.find({ status: 'pending', email: NO_EMAIL, error: TAVILY_LIMIT_MESSAGE }).select('_id user').lean();
    let started = 0;
    for (const [userId, ids] of groupByUser(parked)) started += (await enqueue(userId, ids)).started;
    log(`[find] new month — ${started} rows queued again`);
  } catch (err) {
    console.error(`✖ find worker resume: ${err.message}`);
  }
}

function groupByUser(rows) {
  const map = new Map();
  for (const r of rows) {
    const u = String(r.user);
    if (!map.has(u)) map.set(u, []);
    map.get(u).push(String(r._id));
  }
  return map;
}

/** Retry worker: a not_found row whose `nextRetryAt` came → search again (automatic try) */
export async function retryNotFound(userId, id) {
  const r = await Job.updateOne({ _id: id, user: userId, status: 'not_found', email: NO_EMAIL }, { $set: { status: 'pending', error: '' } });
  if (!r.modifiedCount) return { started: 0 };
  return enqueue(userId, [String(id)]);
}

// ---------------------------------------------------------------- startup

/** Rows stuck in 'finding' (crash / restart) go back to the queue; with the finder on, parked rows too */
export async function startFindWorker() {
  const stuck = await Job.find({ status: 'finding' }).select('_id user').lean();
  if (stuck.length) {
    await Job.updateMany({ _id: { $in: stuck.map((j) => j._id) }, status: 'finding' }, { $set: { status: 'pending' } });
  }
  let parked = [];
  if (env.FINDER_ENABLED) {
    parked = await Job.find({ status: 'pending', email: NO_EMAIL, error: { $in: [FINDER_OFF_MESSAGE, TAVILY_LIMIT_MESSAGE] } })
      .select('_id user')
      .lean();
  }
  let started = 0;
  for (const [userId, ids] of groupByUser([...stuck, ...parked])) started += (await enqueue(userId, ids)).started;
  return { recovered: stuck.length, requeued: started };
}

// ---------------------------------------------------------------- status

/** { enabled, busy, queued, pausedUntil, creditsUsedThisMonth, monthlyBudget, foundToday, notFoundToday } */
export async function getFinderStatus(userId) {
  const mine = (list) => (userId ? list.filter((i) => i.userId === String(userId)) : list);
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const scope = userId ? { user: userId } : {};
  const [creditsUsedThisMonth, foundToday, notFoundToday] = await Promise.all([
    creditsThisMonth('tavily'),
    Job.countDocuments({ ...scope, emailFoundAt: { $gte: startOfDay } }),
    Job.countDocuments({ ...scope, status: 'not_found', findCheckedAt: { $gte: startOfDay } }),
  ]);
  return {
    enabled: env.FINDER_ENABLED,
    busy: mine(running).length > 0,
    queued: mine(queue).length + mine(running).length,
    pausedUntil: isPaused() ? new Date(pausedUntil).toISOString() : null,
    creditsUsedThisMonth,
    monthlyBudget: env.TAVILY_MONTHLY_CREDITS,
    foundToday,
    notFoundToday,
  };
}

export function __resetFindWorker() {
  queue.length = 0;
  waiting.clear();
  running.length = 0;
  pausedUntil = null;
  clearTimeout(resumeTimer);
  resumeTimer = null;
}
