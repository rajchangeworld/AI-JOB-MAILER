// Automatic retries, timed by `nextRetryAt` in the DB (so a restart doesn't lose them):
//   status 'pending' (+ email) → draft again      status 'not_found' → search again
// Every few seconds: rows whose time has come are claimed (nextRetryAt → null) and handed to their worker.
// Never sends anything.
import { Job } from '../models/Job.js';
import { enqueue as enqueueDraft } from './draftWorker.js';
import { retryNotFound } from './findWorker.js';

const TICK_MS = 2000;
let timer = null;
let busy = false;

/** One pass. `now` is injectable for tests. → { drafts, finds } started */
export async function runDueRetries(now = new Date()) {
  if (busy) return { drafts: 0, finds: 0 };
  busy = true;
  try {
    const due = await Job.find({ nextRetryAt: { $type: 'date', $lte: now }, status: { $in: ['pending', 'not_found'] } })
      .select('_id user status email nextRetryAt')
      .sort({ nextRetryAt: 1 })
      .limit(100)
      .lean();
    let drafts = 0;
    let finds = 0;
    for (const j of due) {
      // claim it: only if nobody changed the row since (an edit, "Try again", a delete …)
      const claim = await Job.updateOne({ _id: j._id, status: j.status, nextRetryAt: j.nextRetryAt }, { $set: { nextRetryAt: null } });
      if (!claim.modifiedCount) continue;
      if (j.status === 'pending' && j.email) drafts += (await enqueueDraft(j.user, [String(j._id)], { auto: true })).started;
      else if (j.status === 'not_found' && !j.email) finds += (await retryNotFound(j.user, j._id)).started;
    }
    return { drafts, finds };
  } finally {
    busy = false;
  }
}

export function startRetryWorker() {
  if (!timer) {
    timer = setInterval(() => runDueRetries().catch((err) => console.error(`✖ retry worker: ${err.message}`)), TICK_MS);
    timer.unref?.();
  }
  // rows waiting for a retry right now (for the startup log)
  return Job.countDocuments({ nextRetryAt: { $type: 'date' } });
}

export function stopRetryWorker() {
  clearInterval(timer);
  timer = null;
}
