// Text for the real send queue (GET /jobs/queue-status) — send bar, sidebar, queued rows.
import { humanizeMinutes } from './timeAgo.js';

const hhmm = (d) => new Date(d).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/** "21 Nov, 4:42 PM" */
export const formatSentTime = (d) =>
  d ? `${new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${hhmm(d)}` : '';

/** Why the queue is paused, and what to do — Hinglish */
export function pausedText(status) {
  const until = status?.pausedUntil ? `~${hhmm(status.pausedUntil)}` : 'thodi der';
  switch (status?.pausedReason) {
    case 'manual':
      return { title: 'Paused', help: 'Resume dabao — queue wahin se aage chalega' };
    case 'daily_limit':
      return { title: `Aaj ki limit (${status.dailyLimit}) poori`, help: `${until} ke baad apne aap chalega` };
    case 'smtp_auth':
      return { title: 'Gmail App Password galat hai', help: 'backend/.env me SMTP_PASS theek karo, backend restart karo, phir Resume' };
    case 'gmail_limit':
      return { title: 'Gmail ne sending rok di (limit)', help: `${until} ke baad apne aap chalega — tab tak kuch mat karo` };
    case 'no_resume':
      return { title: 'Resume nahi mila', help: 'Profile me resume upload karo, phir Resume' };
    default:
      return { title: 'Paused', help: '' };
  }
}

/** Why sending is OFF (SMTP), and what to do */
export function offText(status) {
  switch (status?.smtpReason) {
    case 'auth':
      return 'Gmail login fail — backend/.env me SMTP_USER / SMTP_PASS (App Password) check karo, backend restart karo';
    case 'throttled':
      return 'Gmail ne thodi der ke liye login roka (bahut attempts) — kuch minute me apne aap phir try hoga';
    case 'network':
      return 'Gmail se connect nahi ho paya — internet check karo (thodi der me phir try hoga)';
    case 'no_test_to':
      return 'TEST mode me SEND_TEST_TO zaroori hai — backend/.env me daalo, backend restart karo';
    default:
      return 'Gmail sending OFF — backend/.env me SMTP_USER / SMTP_PASS daalo (check: node backend/scripts/check-env.mjs)';
  }
}

/**
 * senderEmail ≠ SMTP_USER → where company replies land. Same words as the send dialog (backend).
 * `status`: GET /jobs/queue-status · `replyTo`: masked Reply-To in use, or null → { tone, text } | null
 */
export function replyRoutingText(status, { mismatch = status?.senderMismatch, replyTo = status?.replyTo } = {}) {
  if (!status || !mismatch) return null;
  if (replyTo) return { tone: 'warning', text: `Reply-To ON: companies ke reply ${replyTo} par jayenge — wo app me NAHI dikhenge` };
  return { tone: 'info', text: `Companies ke reply SMTP_USER (${status.from}) par aayenge — app wahi inbox padhta hai` };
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
  return { key: 'idle', label: 'Khaali' };
}

/** "#3 queue me · ~6 min" for the 3rd queued row */
export function queuedRowText(position, status, now = Date.now()) {
  const head = `#${position} queue me`;
  if (!status) return head;
  if (!status.sendingEnabled) return `${head} · sending OFF`;
  if (status.paused) return `${head} · paused`;
  if (position > status.remainingToday) return `${head} · kal (daily limit)`;
  const first = status.nextSendAt ? new Date(status.nextSendAt).getTime() : now;
  const at = Math.max(first, now) + (position - 1) * status.gapSeconds * 1000;
  const min = (at - now) / 60_000;
  return `${head} · ${min < 1 ? 'abhi' : `~${humanizeMinutes(min)}`}`;
}

/** "~1h 12m" until a time */
export function untilText(target, now = Date.now()) {
  const min = (new Date(target).getTime() - now) / 60_000;
  return min < 1 ? 'abhi' : humanizeMinutes(min);
}
