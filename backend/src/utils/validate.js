import { ApiError } from './http.js';

export const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i;
export const normalizeEmail = (email) => String(email ?? '').trim().toLowerCase();
export const isEmail = (email) => EMAIL_RE.test(String(email ?? '').trim()) && String(email).length <= 254;

/** 8–128 characters, at least 1 letter and 1 number. Returns an error message or ''. */
export function passwordError(password) {
  if (typeof password !== 'string' || !password) return 'Password is required';
  if (password.length < 8) return 'At least 8 characters';
  if (password.length > 128) return 'At most 128 characters';
  if (!/[a-z]/i.test(password)) return 'Add at least 1 letter';
  if (!/\d/.test(password)) return 'Add at least 1 number';
  return '';
}

/** Throws a 400 with field details if `errors` has any entries */
export function throwIfErrors(errors) {
  const clean = Object.fromEntries(Object.entries(errors).filter(([, v]) => v));
  if (Object.keys(clean).length) throw ApiError.fields(clean);
}

export function validateSignup({ name, email, password } = {}) {
  const errors = {};
  const n = String(name ?? '').trim();
  if (n.length < 2) errors.name = 'Enter your full name (at least 2 characters)';
  else if (n.length > 80) errors.name = 'Name is too long (max 80 characters)';
  if (!isEmail(email)) errors.email = 'Enter a valid email address';
  errors.password = passwordError(password);
  throwIfErrors(errors);
  return { name: n, email: normalizeEmail(email), password };
}

// ---------------------------------------------------------------- profile

const TEXT_LIMITS = {
  fullName: 80,
  senderEmail: 254,
  phone: 30,
  portfolio: 300,
  github: 300,
  linkedin: 300,
  summary: 1500,
};
const URL_FIELDS = ['portfolio', 'github', 'linkedin'];
const looksLikeUrl = (v) => /^(https?:\/\/)?[^\s.]+\.[^\s]{2,}$/i.test(v);

/** skills arrive as a JSON string; fall back to "a, b, c" */
export function parseSkills(raw) {
  let list;
  if (Array.isArray(raw)) list = raw;
  else {
    const text = String(raw ?? '').trim();
    try {
      list = JSON.parse(text);
    } catch {
      list = text.split(',');
    }
    if (!Array.isArray(list)) list = String(list).split(',');
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item ?? '').trim().slice(0, 50);
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase());
      out.push(s);
    }
  }
  return out.slice(0, 50);
}

/** projects arrive as a JSON string [{ name, description }]; fall back to "Name - description, …" */
export function parseProjects(raw) {
  let list;
  if (Array.isArray(raw)) list = raw;
  else {
    const text = String(raw ?? '').trim();
    try {
      list = JSON.parse(text);
    } catch {
      list = text ? text.split(',').map((s) => {
        const [name, ...rest] = s.split(/\s+[-–]\s+/);
        return { name, description: rest.join(' - ') };
      }) : [];
    }
  }
  if (!Array.isArray(list)) return null;
  return list
    .map((p) => (typeof p === 'string' ? { name: p, description: '' } : p || {}))
    .map((p) => ({
      name: String(p.name ?? '').trim().slice(0, 80),
      description: String(p.description ?? '').trim().slice(0, 300),
    }))
    .filter((p) => p.name)
    .slice(0, 20);
}

/**
 * Validates the fields present in a (multipart) body. Only sent fields are returned,
 * so a partial update changes nothing else.
 * @returns {{ updates: object, errors: object }}
 */
export function parseProfileBody(body = {}) {
  const updates = {};
  const errors = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  for (const [key, max] of Object.entries(TEXT_LIMITS)) {
    if (!has(key)) continue;
    const value = String(body[key] ?? '').trim();
    if (value.length > max) errors[key] = `Too long (max ${max} characters)`;
    updates[key] = value;
  }
  if (has('fullName') && !updates.fullName) errors.fullName = 'Full name is required';
  if (has('senderEmail')) {
    updates.senderEmail = normalizeEmail(updates.senderEmail);
    if (!updates.senderEmail) errors.senderEmail = 'Sender Gmail is required';
    else if (!isEmail(updates.senderEmail)) errors.senderEmail = 'Enter a valid email address';
  }
  for (const key of URL_FIELDS) {
    if (updates[key] && !looksLikeUrl(updates[key])) errors[key] = 'Enter a valid link, like github.com/your-name';
  }

  if (has('skills')) updates.skills = parseSkills(body.skills);
  if (has('projects')) {
    const projects = parseProjects(body.projects);
    if (projects === null) errors.projects = 'Projects must be a list of { name, description }';
    else updates.projects = projects;
  }

  if (has('dailyLimit')) {
    const n = Number(body.dailyLimit);
    if (!Number.isInteger(n) || n < 1 || n > 500) {
      errors.dailyLimit = 'Daily limit must be a whole number between 1 and 500';
    } else updates.dailyLimit = n;
  }
  if (has('replyToProfileEmail')) {
    const v = String(body.replyToProfileEmail).trim().toLowerCase();
    if (['true', '1', 'on'].includes(v)) updates.replyToProfileEmail = true;
    else if (['false', '0', 'off', ''].includes(v)) updates.replyToProfileEmail = false;
    else errors.replyToProfileEmail = 'Must be true or false';
  }
  if (has('gapMinutes')) {
    const n = Number(body.gapMinutes);
    if (!Number.isInteger(n) || n < 1 || n > 30) errors.gapMinutes = 'Gap must be a whole number of minutes, 1–30';
    else updates.gapMinutes = n;
  }

  return { updates, errors };
}
