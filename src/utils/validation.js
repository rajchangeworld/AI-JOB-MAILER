import { DAILY_LIMIT_MAX, EMAIL_RE, GAP_MAX, GAP_MIN, RESUME_MAX_BYTES } from './constants.js';
import { formatBytes } from './format.js';

export const isEmail = (v) => EMAIL_RE.test(String(v || '').trim());

/** Signup / reset rule: 8+ characters, 1 letter, 1 number. Returns an error string or ''. */
export function passwordError(pw) {
  const p = String(pw || '');
  if (!p) return 'Password is required';
  if (p.length < 8) return 'At least 8 characters';
  if (p.length > 128) return 'At most 128 characters';
  if (!/[a-z]/i.test(p)) return 'Add at least 1 letter';
  if (!/\d/.test(p)) return 'Add at least 1 number';
  return '';
}

/** { level: 0-3, label: '' | 'weak' | 'okay' | 'strong' } */
export function passwordStrength(pw) {
  const p = String(pw || '');
  if (!p) return { level: 0, label: '' };
  if (passwordError(p)) return { level: 1, label: 'weak' };
  let bonus = 0;
  if (p.length >= 12) bonus++;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p)) bonus++;
  if (/[^a-z0-9]/i.test(p)) bonus++;
  return bonus >= 2 ? { level: 3, label: 'strong' } : { level: 2, label: 'okay' };
}

export const looksLikeUrl = (v) => !v || /^(https?:\/\/)?[^\s.]+\.[^\s]{2,}$/i.test(String(v).trim());

export function resumeFileError(file) {
  if (!file) return '';
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  if (!isPdf) return 'Only PDF files are allowed';
  if (file.size > RESUME_MAX_BYTES) return `File is ${formatBytes(file.size)} — max size is 5 MB`;
  return '';
}

/** Profile field checks. Only the keys present in `form` are validated. */
export function profileErrors(form, { requireResume = false, hasResume = false } = {}) {
  const e = {};
  const has = (k) => form[k] !== undefined;
  if (has('fullName') && !String(form.fullName).trim()) e.fullName = 'Full name is required';
  if (has('senderEmail')) {
    if (!String(form.senderEmail).trim()) e.senderEmail = 'Sender Gmail is required';
    else if (!isEmail(form.senderEmail)) e.senderEmail = 'Enter a valid email address';
  }
  for (const k of ['portfolio', 'github', 'linkedin']) {
    if (has(k) && !looksLikeUrl(form[k])) e[k] = 'Enter a valid link, like github.com/your-name';
  }
  if (has('dailyLimit')) {
    const n = Number(form.dailyLimit);
    if (!Number.isInteger(n) || n < 1 || n > DAILY_LIMIT_MAX) {
      e.dailyLimit = `Enter a whole number between 1 and ${DAILY_LIMIT_MAX} (Gmail's hard cap)`;
    }
  }
  if (has('gapMinutes')) {
    const n = Number(form.gapMinutes);
    if (!Number.isInteger(n) || n < GAP_MIN || n > GAP_MAX)
      e.gapMinutes = `Enter whole minutes between ${GAP_MIN} and ${GAP_MAX}`;
  }
  if (requireResume && !hasResume) e.resume = 'Upload your resume (PDF)';
  return e;
}
