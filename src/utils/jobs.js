import { BUSY_STATUSES, DRAFT_AUTO_RETRIES, FIND_MAX_TRIES, STATUS, UNDELETABLE_STATUSES } from './constants.js';

/** queued / sending / sent rows can't be edited or moved (the backend answers 409) */
export const isLocked = (job) => UNDELETABLE_STATUSES.includes(job.status);

/** queued / sending rows can't be deleted or archived → the reason (tooltip), else '' */
export function busyReason(job) {
  if (!BUSY_STATUSES.includes(job.status)) return '';
  return job.status === 'queued' ? 'Queued to send — Cancel it first' : 'Being sent right now — wait until it is done';
}

/**
 * A scheduled automatic retry → { kind: 'draft' | 'find', at, label } ("Retry 2 of 5"), else null.
 * Groq's daily limit also uses nextRetryAt: then `limit` is true (wait for the reset, no "x of y").
 */
export function retryInfo(job) {
  if (!job.nextRetryAt) return null;
  if (job.status === 'pending' && job.email) {
    const limit = /daily free limit/i.test(job.error || '');
    return { kind: 'draft', at: job.nextRetryAt, limit, label: limit ? '' : `retry ${job.draftAttempts} of ${DRAFT_AUTO_RETRIES}` };
  }
  if (job.status === 'not_found') {
    return { kind: 'find', at: job.nextRetryAt, limit: false, label: `search ${job.findAttempts + 1} of ${FIND_MAX_TRIES}` };
  }
  return null;
}

/** true when version `a` (an updatedAt) is older than `b` — the draft drawer never steps back to it */
export const isOlderVersion = (a, b) => Boolean(a && b) && new Date(a).getTime() < new Date(b).getTime();

/** "This company was already emailed on 20 Nov 2026" date part */
export const sentDate = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** "Sent 20 Nov" / "Draft ready" — the bit in "Already in the list (…)" */
export function existingLabel(status, sentAt) {
  if (status === 'sent' && sentAt) {
    return `Sent ${new Date(sentAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;
  }
  return STATUS[status]?.label || status || '';
}

/** "Already in the list (Sent 20 Nov)" for a preview / skipped row with result 'already_added' */
export function alreadyAddedText(row) {
  const label = existingLabel(row.existingStatus, row.existingSentAt);
  return `Already in the list${label ? ` (${label})` : ''}`;
}

/** "Already in the list — Swiggy (@swiggy.in)" → "Swiggy (@swiggy.in)" */
export const matchOf = (row) => (row.message || '').split(' — ').slice(1).join(' — ').trim();

/**
 * The list after dropping `dragId` before / after `targetId`.
 * Same rule as PATCH /jobs/reorder: locked rows keep their slots, and the movable rows fill the
 * remaining slots in their new visual order.
 */
export function moveJob(list, dragId, targetId, after) {
  const dragged = list.find((j) => j.id === dragId);
  if (!dragged || dragId === targetId) return list;
  const rest = list.filter((j) => j.id !== dragId);
  let at = rest.findIndex((j) => j.id === targetId);
  if (at < 0) return list;
  if (after) at++;
  const visual = [...rest.slice(0, at), dragged, ...rest.slice(at)];

  const movable = visual.filter((j) => !isLocked(j));
  let k = 0;
  return list.map((j) => (isLocked(j) ? j : movable[k++]));
}

/** ids of the movable rows, in list order — the body for PATCH /jobs/reorder */
export const movableIds = (list) => list.filter((j) => !isLocked(j)).map((j) => j.id);
