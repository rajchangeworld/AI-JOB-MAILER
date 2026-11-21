// In-process draft queue (single server instance, no Redis).
// pending + email → 'drafting' → AI → 'drafted' (or back to 'pending' with a short error).
import { env } from '../config/env.js';
import { Job } from '../models/Job.js';
import { Profile } from '../models/Profile.js';
import { ApiError } from '../utils/http.js';
import { AiAuthError, AiLimitError } from './groq.js';
import { AI_OFF_MESSAGE, buildDraft, draftErrorMessage, isLimitMessage, limitMessage } from './draft.js';

const queue = []; // [{ id, userId }] waiting, in processing order
const waiting = new Set(); // ids in `queue`
const running = []; // [{ id, userId }] being drafted now
let pausedUntil = null; // ms timestamp while the daily limit is used up
let resumeTimer = null;
let profiles = new Map(); // userId → Promise<profile>, cleared when the queue empties ("once per batch")

const isPaused = () => pausedUntil !== null && pausedUntil > Date.now();
/** When Groq's daily limit is used up: the Date it resets, else null (the email finder checks this too) */
export const aiPausedUntil = () => (isPaused() ? new Date(pausedUntil) : null);
const HAS_EMAIL = { $nin: ['', null] };
const isObjectId = (id) => /^[a-f\d]{24}$/i.test(String(id));
const log = (line) => console.log(line);

// ---------------------------------------------------------------- enqueue

/**
 * Queue a user's rows for drafting. Only rows that are 'pending', have an email and belong to the user
 * are taken. `ids` omitted → all of the user's eligible rows.
 * @returns {Promise<{ started: number, message?: string }>}
 */
export async function enqueue(userId, ids) {
  const filter = { user: userId, status: 'pending', email: HAS_EMAIL };
  if (ids) {
    const valid = [...new Set(ids.map(String))].filter(isObjectId);
    if (!valid.length) return { started: 0 };
    filter._id = { $in: valid };
  }
  if (!env.AI_ENABLED) {
    await Job.updateMany(filter, { $set: { error: AI_OFF_MESSAGE } });
    return { started: 0, message: AI_OFF_MESSAGE };
  }
  if (isPaused()) {
    const message = limitMessage(pausedUntil);
    await Job.updateMany(filter, { $set: { error: message } });
    return { started: 0, message };
  }

  const rows = await Job.find(filter).select('_id').sort({ order: 1, _id: 1 }).lean();
  if (!rows.length) return { started: 0 };
  await Job.updateMany(
    { _id: { $in: rows.map((r) => r._id) }, status: 'pending' },
    { $set: { status: 'drafting', error: '' } },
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
  while (running.length < env.DRAFT_CONCURRENCY && queue.length && !isPaused()) {
    const item = queue.shift();
    waiting.delete(item.id);
    running.push(item);
    draftOne(item)
      .catch((err) => console.error(`✖ draft worker: ${err.message}`))
      .finally(() => {
        running.splice(running.indexOf(item), 1);
        if (!queue.length && !running.length) profiles = new Map();
        pump();
      });
  }
}

function profileFor(userId) {
  // .exec() → a real Promise; awaiting the same Mongoose Query twice throws "Query was already executed"
  if (!profiles.has(userId)) profiles.set(userId, Profile.findOne({ user: userId }).lean().exec());
  return profiles.get(userId);
}

/** Save only if nobody touched the row since it was read — an edit or delete wins */
async function settle(job, set) {
  const r = await Job.updateOne(
    { _id: job._id, user: job.user, status: 'drafting', updatedAt: job.updatedAt },
    { $set: set },
  );
  return r.modifiedCount > 0;
}

async function draftOne({ id, userId }) {
  const job = await Job.findOne({ _id: id, user: userId });
  if (!job || job.status !== 'drafting') return; // deleted or changed while it waited
  if (!job.email) {
    await settle(job, { status: 'pending' });
    return;
  }
  try {
    const draft = await buildDraft(job, await profileFor(userId));
    const saved = await settle(job, {
      subject: draft.subject,
      body: draft.body,
      status: 'drafted',
      error: '',
      draftedAt: new Date(),
      draftModel: draft.model,
      draftStale: false,
    });
    log(
      `[draft] job ${id} ${saved ? 'drafted' : 'discarded (row changed meanwhile)'} · ${draft.words} words · ` +
        `${draft.usage.total} tokens · ${draft.attempts} ${draft.attempts === 1 ? 'try' : 'tries'}`,
    );
  } catch (err) {
    await settle(job, { status: 'pending', error: draftErrorMessage(err) });
    log(`[draft] job ${id} failed · ${err.code || err.name}`);
    if (err instanceof AiLimitError) pauseUntil(err.resetAt);
    else if (err instanceof AiAuthError) await drain(draftErrorMessage(err)); // every call would fail the same way
  }
}

/** Everything still waiting → back to 'pending' with `error` */
async function drain(error) {
  const items = queue.splice(0);
  waiting.clear();
  if (items.length) {
    await Job.updateMany({ _id: { $in: items.map((i) => i.id) }, status: 'drafting' }, { $set: { status: 'pending', error } });
  }
}

/** Groq's daily quota was hit somewhere else (e.g. the email finder) → pause drafting too */
export const pauseDrafts = (resetAt) => pauseUntil(resetAt);

/** Daily quota used up: stop, park the queue, and pick everything up again after the reset */
function pauseUntil(resetAt) {
  pausedUntil = new Date(resetAt).getTime();
  drain(limitMessage(resetAt)).catch((err) => console.error(`✖ draft worker: ${err.message}`));
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(resumeAfterLimit, Math.max(0, pausedUntil - Date.now()) + 5000);
  resumeTimer.unref?.();
  log(`[draft] daily AI limit reached — paused until ${new Date(pausedUntil).toISOString()}`);
}

async function resumeAfterLimit() {
  pausedUntil = null;
  resumeTimer = null;
  try {
    const users = await Job.distinct('user', { status: 'pending', email: HAS_EMAIL });
    let started = 0;
    for (const userId of users) started += (await enqueue(userId)).started;
    log(`[draft] limit reset — ${started} rows queued again`);
  } catch (err) {
    console.error(`✖ draft worker resume: ${err.message}`);
  }
}

// ---------------------------------------------------------------- startup

/**
 * After a crash / restart: rows stuck in 'drafting' go back to the queue. With AI on, rows that were
 * parked by "AI off" or the daily limit are queued again too (the key / quota may be back).
 */
export async function startDraftWorker() {
  const stuck = await Job.find({ status: 'drafting' }).select('_id user').lean();
  if (stuck.length) {
    await Job.updateMany({ _id: { $in: stuck.map((j) => j._id) }, status: 'drafting' }, { $set: { status: 'pending' } });
  }
  let parked = [];
  if (env.AI_ENABLED) {
    parked = (
      await Job.find({ status: 'pending', email: HAS_EMAIL, error: { $ne: '' } })
        .select('_id user error')
        .lean()
    ).filter((j) => j.error === AI_OFF_MESSAGE || isLimitMessage(j.error));
  }
  const byUser = new Map();
  for (const j of [...stuck, ...parked]) {
    const u = String(j.user);
    if (!byUser.has(u)) byUser.set(u, []);
    byUser.get(u).push(String(j._id));
  }
  let started = 0;
  for (const [userId, ids] of byUser) started += (await enqueue(userId, ids)).started;
  return { recovered: stuck.length, requeued: started };
}

// ---------------------------------------------------------------- regenerate now

/** Drafts one row right away (not queued). Used by POST /jobs/:id/regenerate. Returns the updated doc. */
export async function draftNow(job) {
  if (!env.AI_ENABLED) throw new ApiError(503, AI_OFF_MESSAGE);
  if (isPaused()) throw new ApiError(503, limitMessage(pausedUntil));
  const profile = await Profile.findOne({ user: job.user }).lean();
  let draft;
  try {
    draft = await buildDraft(job, profile);
  } catch (err) {
    if (err instanceof AiLimitError) {
      pauseUntil(err.resetAt);
      throw new ApiError(503, limitMessage(err.resetAt));
    }
    throw new ApiError(err.code === 'RATE_LIMIT' ? 503 : 502, draftErrorMessage(err));
  }
  log(
    `[draft] job ${job.id} regenerated · ${draft.words} words · ${draft.usage.total} tokens · ` +
      `${draft.attempts} ${draft.attempts === 1 ? 'try' : 'tries'}`,
  );
  const updated = await Job.findOneAndUpdate(
    { _id: job._id, user: job.user, status: job.status, updatedAt: job.updatedAt },
    {
      $set: {
        subject: draft.subject,
        body: draft.body,
        status: 'drafted',
        error: '',
        draftedAt: new Date(),
        draftModel: draft.model,
        draftStale: false,
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw ApiError.conflict('The row changed in the meantime — Regenerate again');
  return updated;
}

// ---------------------------------------------------------------- status

/** { enabled, model, busy, queued, pausedUntil, draftsToday } — counts are for `userId` when given */
export async function getAiStatus(userId) {
  const mine = (list) => (userId ? list.filter((i) => i.userId === String(userId)) : list);
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const draftsToday = await Job.countDocuments({
    ...(userId && { user: userId }),
    draftedAt: { $gte: startOfDay },
  });
  return {
    enabled: env.AI_ENABLED,
    model: env.GROQ_MODEL,
    busy: mine(running).length > 0,
    queued: mine(queue).length + mine(running).length,
    pausedUntil: isPaused() ? new Date(pausedUntil).toISOString() : null,
    draftsToday,
  };
}

/** Test helper: forget all in-memory state */
export function __resetDraftWorker() {
  queue.length = 0;
  waiting.clear();
  running.length = 0;
  pausedUntil = null;
  clearTimeout(resumeTimer);
  resumeTimer = null;
  profiles = new Map();
}
