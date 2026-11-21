// A fake auth + profile backend that runs in the browser (used when VITE_MOCK_AUTH=true).
// It answers the same URLs, status codes and error shapes as the real backend, and returns real
// `Response` objects, so client.js (Bearer header, refresh + retry) behaves exactly as in production.
//
// Storage: users + the "refresh cookie" (session) live in localStorage, so reloading keeps you
// logged in. Access tokens live in memory only and expire (default 15 min).
// Dev knob: localStorage.setItem('ajm.mock.accessTtlSec', '20') to watch the refresh + retry flow.

import { isEmail, passwordError, profileErrors, resumeFileError } from '../utils/validation.js';

const USERS_KEY = 'ajm.mock.users';
const SESSION_KEY = 'ajm.mock.session'; // stands in for the httpOnly refresh cookie
const RESET_KEY = 'ajm.mock.resetTokens';
const SESSION_DAYS = 30;
const RESET_TTL_MS = 30 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const nowIso = () => new Date().toISOString();
const randomToken = (n = 24) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

// ---------------------------------------------------------------- storage helpers
function read(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota / private mode — the mock just won't survive a reload */
  }
}
const users = () => read(USERS_KEY, []);
const saveUsers = (list) => write(USERS_KEY, list);
const findUser = (pred) => users().find(pred);
function updateUser(id, patch) {
  const list = users();
  const i = list.findIndex((u) => u.id === id);
  if (i < 0) return null;
  list[i] = { ...list[i], ...patch };
  saveUsers(list);
  return list[i];
}

// Mock only — NOT real security. Just avoids storing passwords in plain text.
function hash(password, salt) {
  let h = 5381;
  for (const ch of `${salt}:${password}`) h = ((h << 5) + h + ch.charCodeAt(0)) | 0;
  return `${salt}$${(h >>> 0).toString(36)}`;
}
const checkPassword = (user, password) => hash(password, user.passwordHash.split('$')[0]) === user.passwordHash;

// ---------------------------------------------------------------- tokens
const accessTokens = new Map(); // token → { userId, exp }
const accessTtlMs = () => (Number(read('ajm.mock.accessTtlSec', 0)) || 15 * 60) * 1000;

function issueAccessToken(user) {
  const token = `mock.${randomToken(16)}`;
  accessTokens.set(token, { userId: user.id, exp: Date.now() + accessTtlMs() });
  return token;
}
function startSession(user) {
  write(SESSION_KEY, {
    userId: user.id,
    tokenVersion: user.tokenVersion || 0,
    expiresAt: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000,
  });
  return issueAccessToken(user);
}

const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  profileCompleted: Boolean(u.profileCompleted),
  createdAt: u.createdAt,
});

// ---------------------------------------------------------------- resume files (memory only)
const resumes = new Map(); // userId → Blob. localStorage can't hold a 5 MB PDF.

/** A tiny valid one-page PDF, shown when the uploaded file isn't in memory anymore (after a reload). */
function placeholderPdf(name, fileName) {
  const esc = (s) => String(s).replace(/[\\()]/g, (c) => `\\${c}`);
  const text = `BT /F1 20 Tf 72 720 Td (${esc(name)} - resume) Tj ET
BT /F1 12 Tf 72 690 Td (Mock mode: the file "${esc(fileName)}" was uploaded earlier.) Tj ET
BT /F1 12 Tf 72 672 Td (Uploaded files are kept in memory only, so this placeholder is shown after a reload.) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => (pdf += `${String(off).padStart(10, '0')} 00000 n \n`));
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Blob([pdf], { type: 'application/pdf' });
}

// ---------------------------------------------------------------- responses
const json = (status, data) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const fail = (status, message, details) => json(status, details ? { message, details } : { message });
const unauthorized = (code, message = 'Not authenticated') => fail(401, message, { code });

/** Bearer → user, or a 401 Response */
function authenticate(headers) {
  const auth = headers?.Authorization || headers?.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return { error: unauthorized('NO_TOKEN') };
  const entry = accessTokens.get(token);
  if (!entry) return { error: unauthorized('TOKEN_INVALID', 'Invalid token') };
  if (entry.exp < Date.now()) return { error: unauthorized('TOKEN_EXPIRED', 'Token expired') };
  const user = findUser((u) => u.id === entry.userId);
  if (!user) return { error: unauthorized('TOKEN_INVALID', 'User no longer exists') };
  return { user };
}

// ---------------------------------------------------------------- routes
async function signup({ name, email, password }) {
  const errors = {};
  if (!String(name || '').trim()) errors.name = 'Full name is required';
  if (!isEmail(email)) errors.email = 'Enter a valid email address';
  const pwErr = passwordError(password);
  if (pwErr) errors.password = pwErr;
  if (Object.keys(errors).length) return fail(400, 'Please fix the highlighted fields', errors);

  const normalized = String(email).trim().toLowerCase();
  if (findUser((u) => u.email === normalized)) return fail(409, 'This email is already registered');

  const user = {
    id: `usr_${randomToken(6)}`,
    name: String(name).trim(),
    email: normalized,
    passwordHash: hash(password, randomToken(4)),
    tokenVersion: 0,
    profileCompleted: false,
    profile: null,
    createdAt: nowIso(),
    failedLogins: [],
  };
  saveUsers([...users(), user]);
  return json(201, { user: publicUser(user), accessToken: startSession(user) });
}

async function login({ email, password }) {
  const normalized = String(email || '')
    .trim()
    .toLowerCase();
  if (!normalized || !password) {
    return fail(400, 'Please fix the highlighted fields', {
      ...(!normalized && { email: 'Email is required' }),
      ...(!password && { password: 'Password is required' }),
    });
  }
  const user = findUser((u) => u.email === normalized);
  const recent = (user?.failedLogins || []).filter((t) => Date.now() - t < LOGIN_WINDOW_MS);
  if (recent.length >= LOGIN_MAX_FAILS) {
    return fail(429, 'Too many wrong attempts — try again in 10 minutes');
  }
  if (!user || !checkPassword(user, password)) {
    if (user) updateUser(user.id, { failedLogins: [...recent, Date.now()] });
    return fail(401, 'Wrong email or password');
  }
  updateUser(user.id, { failedLogins: [] });
  return json(200, { user: publicUser(user), accessToken: startSession(user) });
}

async function refresh() {
  const session = read(SESSION_KEY, null);
  const user = session && findUser((u) => u.id === session.userId);
  if (!session || !user || session.expiresAt < Date.now() || session.tokenVersion !== (user.tokenVersion || 0)) {
    return unauthorized('REFRESH_INVALID', 'Session expired — please log in');
  }
  return json(200, { user: publicUser(user), accessToken: issueAccessToken(user) });
}

async function logout() {
  write(SESSION_KEY, null);
  return json(200, { ok: true });
}

async function logoutAll(user) {
  updateUser(user.id, { tokenVersion: (user.tokenVersion || 0) + 1 });
  for (const [t, e] of accessTokens) if (e.userId === user.id) accessTokens.delete(t);
  write(SESSION_KEY, null);
  return json(200, { ok: true });
}

async function forgotPassword({ email }) {
  const message = "If an account exists for that email, we've sent a reset link. It's valid for 30 minutes.";
  const user = findUser(
    (u) =>
      u.email ===
      String(email || '')
        .trim()
        .toLowerCase(),
  );
  let devResetUrl;
  if (user) {
    const token = randomToken(20);
    write(RESET_KEY, { ...read(RESET_KEY, {}), [token]: { userId: user.id, expiresAt: Date.now() + RESET_TTL_MS } });
    devResetUrl = `${window.location.origin}/reset-password?token=${token}`;
    console.info('[mock] Password reset link:', devResetUrl); // stands in for the email
  }
  // Same answer whether or not the email exists (no account enumeration).
  // devResetUrl is mock-only so the flow can be tested without an inbox.
  return json(200, { ok: true, message, ...(devResetUrl && { devResetUrl }) });
}

async function resetPassword({ token, password }) {
  const tokens = read(RESET_KEY, {});
  const entry = tokens[token];
  const pwErr = passwordError(password);
  if (pwErr) return fail(400, 'Please fix the highlighted fields', { password: pwErr });
  if (!entry || entry.expiresAt < Date.now()) return fail(400, 'This reset link is invalid or has expired');
  delete tokens[token];
  write(RESET_KEY, tokens);
  const u = findUser((x) => x.id === entry.userId);
  const user = updateUser(u.id, {
    passwordHash: hash(password, randomToken(4)),
    tokenVersion: (u.tokenVersion || 0) + 1, // log out other devices
    failedLogins: [],
  });
  return json(200, { user: publicUser(user), accessToken: startSession(user) });
}

async function changePassword(user, { currentPassword, newPassword }) {
  if (!checkPassword(user, currentPassword || '')) {
    return fail(400, 'Current password is wrong', { currentPassword: 'Current password is wrong' });
  }
  const pwErr = passwordError(newPassword);
  if (pwErr) return fail(400, 'Please fix the highlighted fields', { newPassword: pwErr });
  if (currentPassword === newPassword) {
    return fail(400, 'Please fix the highlighted fields', {
      newPassword: 'Use a different password from the current one',
    });
  }
  const updated = updateUser(user.id, {
    passwordHash: hash(newPassword, randomToken(4)),
    tokenVersion: (user.tokenVersion || 0) + 1,
  });
  return json(200, { ok: true, accessToken: startSession(updated) });
}

const PROFILE_FIELDS = ['fullName', 'senderEmail', 'phone', 'portfolio', 'github', 'linkedin', 'summary'];

async function saveProfile(user, form) {
  const patch = {};
  for (const k of PROFILE_FIELDS) if (form.has(k)) patch[k] = String(form.get(k)).trim();
  for (const k of ['dailyLimit', 'gapMinutes']) if (form.has(k)) patch[k] = Number(form.get(k));
  for (const k of ['skills', 'projects']) {
    if (form.has(k)) {
      try {
        patch[k] = JSON.parse(form.get(k));
      } catch {
        return fail(400, 'Please fix the highlighted fields', { [k]: 'Invalid format' });
      }
    }
  }
  const file = form.get('resume');
  const hasFile = file && typeof file === 'object' && file.size > 0;
  const current = user.profile || {};

  const errors = profileErrors(patch, { requireResume: true, hasResume: hasFile || Boolean(current.resumeName) });
  if (hasFile) {
    const fileErr = resumeFileError(file);
    if (fileErr) errors.resume = fileErr;
  }
  if (!current.fullName && !patch.fullName) errors.fullName = 'Full name is required';
  if (!current.senderEmail && !patch.senderEmail) errors.senderEmail = 'Sender Gmail is required';
  if (Object.keys(errors).length) return fail(400, 'Please fix the highlighted fields', errors);

  const profile = {
    fullName: '',
    senderEmail: '',
    phone: '',
    portfolio: '',
    github: '',
    linkedin: '',
    summary: '',
    skills: [],
    projects: [],
    dailyLimit: 400,
    gapMinutes: 3,
    gmail: MOCK_GMAIL_OFF,
    resumeName: null,
    resumeSize: null,
    resumeUploadedAt: null,
    ...current,
    ...patch,
  };
  if (hasFile) {
    resumes.set(user.id, file);
    Object.assign(profile, { resumeName: file.name, resumeSize: file.size, resumeUploadedAt: nowIso() });
  }
  const profileCompleted = Boolean(profile.fullName && profile.senderEmail && profile.resumeName);
  updateUser(user.id, { profile, profileCompleted });
  return json(200, { profile, profileCompleted });
}

// ---------------------------------------------------------------- Sending Gmail (mock: no real login, no password kept)
const MOCK_GMAIL_OFF = { connected: false, email: '', status: '', connectedAt: null, error: '', keyReady: true, keyStatus: 'set' };

function connectGmail(user, body) {
  const current = user.profile?.gmail || MOCK_GMAIL_OFF;
  const email = String(body.email || '').trim().toLowerCase() || current.address || '';
  const pass = String(body.appPassword || '').replace(/\s+/g, '');
  const errors = {};
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) errors.email = 'Enter a valid email address';
  if (!/^[A-Za-z0-9]{16}$/.test(pass)) errors.appPassword = 'App Password = 16 letters (spaces are fine)';
  if (Object.keys(errors).length) return fail(400, 'Please fix the highlighted fields', errors);
  const [local, domain] = email.split('@');
  const gmail = { ...MOCK_GMAIL_OFF, connected: true, email: `${local[0]}***@${domain}`, address: email, status: 'connected', connectedAt: nowIso() };
  const profile = { ...(user.profile || {}), senderEmail: email, gmail };
  updateUser(user.id, { profile });
  return json(200, { profile: { ...profile, gmail: { ...gmail, address: undefined } } });
}

function disconnectGmail(user) {
  const profile = { ...(user.profile || {}), gmail: MOCK_GMAIL_OFF };
  updateUser(user.id, { profile });
  return json(200, { profile });
}

// ---------------------------------------------------------------- router
/** fetch-compatible: mockAuthFetch(url, init) → Promise<Response> */
export async function mockAuthFetch(url, init = {}) {
  await sleep(rand(250, 600));
  const path = new URL(url, 'http://mock').pathname.replace(/^\/mock-api/, '');
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body || '{}') : {};
  const route = `${method} ${path}`;

  switch (route) {
    case 'POST /auth/signup':
      return signup(body);
    case 'POST /auth/login':
      return login(body);
    case 'POST /auth/refresh':
      return refresh();
    case 'POST /auth/logout':
      return logout();
    case 'POST /auth/forgot-password':
      return forgotPassword(body);
    case 'POST /auth/reset-password':
      return resetPassword(body);
    case 'GET /auth/providers':
      return json(200, { google: false }); // mock auth: no Google
    default:
      break;
  }

  // everything below needs a valid Bearer token
  const { user, error } = authenticate(init.headers);
  if (error) return error;

  switch (route) {
    case 'POST /auth/logout-all':
      return logoutAll(user);
    case 'GET /auth/me':
      return json(200, { user: publicUser(user) });
    case 'POST /auth/change-password':
      return changePassword(user, body);
    case 'GET /profile':
      return json(200, { profile: user.profile, profileCompleted: Boolean(user.profileCompleted) });
    case 'POST /profile':
      return saveProfile(user, init.body);
    case 'POST /profile/gmail':
      return connectGmail(user, body);
    case 'DELETE /profile/gmail':
      return disconnectGmail(user);
    case 'GET /profile/gmail/google/start':
      return fail(503, 'Google login is not set up yet (mock auth)');
    case 'GET /profile/resume': {
      if (!user.profile?.resumeName) return fail(404, 'No resume uploaded yet');
      const blob = resumes.get(user.id) || placeholderPdf(user.profile.fullName || user.name, user.profile.resumeName);
      return new Response(blob, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }
    default:
      return fail(404, `Mock backend has no route for ${route}`);
  }
}
