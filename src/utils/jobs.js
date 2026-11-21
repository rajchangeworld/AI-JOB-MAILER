import { STATUS, UNDELETABLE_STATUSES } from './constants.js';

/** queued / sending / sent rows can't be edited, deleted or moved (the backend answers 409) */
export const isLocked = (job) => UNDELETABLE_STATUSES.includes(job.status);

/** "Sent 20 Nov" / "Draft ready" — the bit in "Pehle se list me hai (…)" */
export function existingLabel(status, sentAt) {
  if (status === 'sent' && sentAt) {
    return `Sent ${new Date(sentAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;
  }
  return STATUS[status]?.label || status || '';
}

/** "Pehle se list me hai (Sent 20 Nov)" for a preview / skipped row with result 'already_added' */
export function alreadyAddedText(row) {
  const label = existingLabel(row.existingStatus, row.existingSentAt);
  return `Pehle se list me hai${label ? ` (${label})` : ''}`;
}

/** "Pehle se list me hai — Swiggy (@swiggy.in)" → "Swiggy (@swiggy.in)" */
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
