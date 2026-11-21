// Text for the real send queue (GET /jobs/queue-status) — send bar, sidebar, queued rows.
import { humanizeMinutes } from './timeAgo.js';

const hhmm = (d) => new Date(d).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/** "21 Nov, 4:42 PM" */
export const formatSentTime = (d) =>
  d ? `${new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${hhmm(d)}` : '';

/** Why the queue is paused, and what to do */
export function pausedText(status) {
  const until = status?.pausedUntil ? `~${hhmm(status.pausedUntil)}` : 'a while';
  switch (status?.pausedReason) {
    case 'manual':
      return { title: 'Paused', help: 'Press Resume — the queue continues where it stopped' };
    case 'daily_limit':
      return { title: `Daily limit (${status.dailyLimit}) reached`, help: `Resumes on its own after ${until}` };
    case 'smtp_auth':
      return { title: 'Gmail App Password is wrong', help: 'Fix SMTP_PASS in backend/.env, restart the backend, then Resume' };
    case 'gmail_limit':
      return { title: 'Gmail paused sending (limit)', help: `Resumes on its own after ${until} — nothing to do until then` };
    case 'no_resume':
      return { title: 'Resume not found', help: 'Upload a resume in Profile, then Resume' };
    default:
      return { title: 'Paused', help: '' };
  }
}

/** Why sending is OFF (SMTP), and what to do */
export function offText(status) {
  switch (status?.smtpReason) {
    case 'auth':
      return 'Gmail login failed — check SMTP_USER / SMTP_PASS (App Password) in backend/.env, then restart the backend';
    case 'throttled':
      return 'Gmail blocked login for a while (too many attempts) — it will retry on its own in a few minutes';
    case 'network':
      return 'Could not connect to Gmail — check the internet (it will retry shortly)';
    case 'no_test_to':
      return 'TEST mode needs SEND_TEST_TO — set it in backend/.env, then restart the backend';
    default:
      return 'Gmail sending OFF — set SMTP_USER / SMTP_PASS in backend/.env (check: node backend/scripts/check-env.mjs)';
  }
}

/**
 * senderEmail ≠ SMTP_USER → where company replies land. Same words as the send dialog (backend).
 * `status`: GET /jobs/queue-status · `replyTo`: masked Reply-To in use, or null → { tone, text } | null
 */
export function replyRoutingText(status, { mismatch = status?.senderMismatch, replyTo = status?.replyTo } = {}) {
  if (!status || !mismatch) return null;
  if (replyTo) return { tone: 'warning', text: `Reply-To ON: company replies will go to ${replyTo} — they will NOT show in the app` };
  return { tone: 'info', text: `Company replies will come to SMTP_USER (${status.from}) — the app reads that inbox` };
}

/** Sidebar dot + label */
export function queueState(status) {
  if (!status) return { key: 'idle', label: '…' };
  if (!status.sendingEnabled) return { key: 'limit', label: 'OFF' };
  if (status.paused) {
    const limit = status.pausedReason === 'daily_limit' || status.pausedReason === 'gmail_limit';
    return { key: limit ? 'limit' : 'paused', label: limit ? 'Limit' : 'Paused' };
  }
  if (status.queued + status.sending > 0) return { key: 'running', label: 'Running' };
  return { key: 'idle', label: 'Empty' };
}

/** "#3 in the queue · ~6 min" for the 3rd queued row */
export function queuedRowText(position, status, now = Date.now()) {
  const head = `#${position} in the queue`;
  if (!status) return head;
  if (!status.sendingEnabled) return `${head} · sending OFF`;
  if (status.paused) return `${head} · paused`;
  if (position > status.remainingToday) return `${head} · tomorrow (daily limit)`;
  const first = status.nextSendAt ? new Date(status.nextSendAt).getTime() : now;
  const at = Math.max(first, now) + (position - 1) * status.gapSeconds * 1000;
  const min = (at - now) / 60_000;
  return `${head} · ${min < 1 ? 'now' : `~${humanizeMinutes(min)}`}`;
}

/** "~1h 12m" until a time */
export function untilText(target, now = Date.now()) {
  const min = (new Date(target).getTime() - now) / 60_000;
  return min < 1 ? 'now' : humanizeMinutes(min);
}
