const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "just now", "5m ago", "3h ago", "2d ago", then "12 Nov" */
export function timeAgo(date, { short = false } = {}) {
  if (!date) return '';
  const d = new Date(date);
  const diff = Date.now() - d.getTime();
  const suffix = short ? '' : ' ago';
  if (diff < 45 * 1000) return 'just now';
  if (diff < HOUR) return `${Math.max(1, Math.round(diff / MIN))}m${suffix}`;
  if (diff < DAY) return `${Math.round(diff / HOUR)}h${suffix}`;
  if (diff < 7 * DAY) return `${Math.round(diff / DAY)}d${suffix}`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** "Fri 20 Nov, 4:32 PM" */
export function formatDateTime(date) {
  if (!date) return '';
  const d = new Date(date);
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day}, ${time}`;
}

/** "Mon 23 Nov" */
export function formatDay(date) {
  if (!date) return '';
  return new Date(date)
    .toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
    .replace(',', '');
}

/** Deadline info for the AI summary card */
export function deadlineInfo(date) {
  if (!date) return null;
  const d = new Date(date);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - startOfToday) / DAY);
  let hint = '';
  if (days < 0) hint = 'overdue';
  else if (days === 0) hint = 'today';
  else if (days === 1) hint = 'tomorrow';
  else hint = `in ${days} days`;
  return { label: `Reply by ${formatDay(d)}`, hint, overdue: days < 0, soon: days <= 1 };
}

/** "21 Nov, 10:42" (24h) */
export function formatSentAt(date) {
  if (!date) return '';
  const d = new Date(date);
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${day}, ${time}`;
}

/** 45 → "45 min", 90 → "1.5 hours", 1200 → "20 hours" */
export function humanizeMinutes(min) {
  if (!Number.isFinite(min) || min <= 0) return '0 min';
  if (min < 60) return `${Math.max(1, Math.round(min))} min`;
  const h = min / 60;
  const rounded = h >= 10 ? Math.round(h) : Math.round(h * 10) / 10;
  return `${rounded} ${rounded === 1 ? 'hour' : 'hours'}`;
}

/** ms → "2:41" or "1:02:41" */
export function formatClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
