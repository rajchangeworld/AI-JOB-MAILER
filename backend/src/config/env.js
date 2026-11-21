// Loads backend/.env, validates it, and exits with a clear message if something is missing or unsafe.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyStatus, loadEnvFile } from './envFile.js';
import { encKeyStatus } from '../utils/secretBox.js';

// backend/ — from this file's location, so it works whatever folder a script is started from
export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const ENV_FILE = path.resolve(ROOT_DIR, '.env');
const loaded = loadEnvFile(ENV_FILE); // last non-empty value per key; shell variables win

/** For the startup log: 'set' / 'empty' / 'missing' + duplicate count per key. Never values. */
export const SECRET_KEYS = [
  'GROQ_API_KEY',
  'TAVILY_API_KEY',
  'SMTP_USER',
  'SMTP_PASS',
  'SEND_MODE',
  'SEND_TEST_TO',
  'SMTP_ENC_KEY',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'SMTP_FALLBACK_USERS',
];
export const envReport = {
  file: ENV_FILE,
  found: loaded.found,
  keys: SECRET_KEYS.map((k) => keyStatus(k, loaded)),
};

function fail(message) {
  console.error(`\n✖ Config error: ${message}\n  Copy .env.example to .env and fill it in (see README).\n`);
  process.exit(1);
}

// An empty value counts as "not set": KEY= in .env (as in .env.example) falls back to the default
const get = (key, fallback = '') => String(process.env[key] ?? '').trim() || String(fallback).trim();

const missing = ['MONGO_URI', 'JWT_ACCESS_SECRET'].filter((k) => !get(k));
if (missing.length) fail(`missing ${missing.join(', ')}`);

const NODE_ENV = get('NODE_ENV', 'development');
const isProd = NODE_ENV === 'production';

const PORT = Number(get('PORT', '5000'));
if (!Number.isInteger(PORT) || PORT <= 0) fail('PORT must be a number');

const JWT_ACCESS_SECRET = get('JWT_ACCESS_SECRET');
if (isProd && (JWT_ACCESS_SECRET.startsWith('change_me') || JWT_ACCESS_SECRET.length < 32)) {
  fail('JWT_ACCESS_SECRET must be a long random value in production (not "change_me…")');
}
if (!isProd && JWT_ACCESS_SECRET.startsWith('change_me')) {
  console.warn('⚠ JWT_ACCESS_SECRET is still the example value — fine for local dev, never for production.');
}

const ACCESS_TOKEN_TTL = get('ACCESS_TOKEN_TTL', '15m');
if (!/^\d+[smhd]?$/.test(ACCESS_TOKEN_TTL)) fail('ACCESS_TOKEN_TTL must look like 15m, 900s, 1h');

const REFRESH_TOKEN_DAYS = Number(get('REFRESH_TOKEN_DAYS', '30'));
if (!(REFRESH_TOKEN_DAYS > 0)) fail('REFRESH_TOKEN_DAYS must be a positive number');

const COOKIE_SAMESITE = get('COOKIE_SAMESITE', 'lax').toLowerCase();
if (!['lax', 'strict', 'none'].includes(COOKIE_SAMESITE)) fail('COOKIE_SAMESITE must be lax, strict or none');

const SMTP_USER = get('SMTP_USER');
const SMTP_PASS = get('SMTP_PASS');

// AI drafts (Groq). All optional: without a key the server runs and drafts stay off.
const GROQ_API_KEY = get('GROQ_API_KEY');
const GROQ_MODEL = get('GROQ_MODEL') || 'openai/gpt-oss-120b';
/** Optional whole-number setting with a default and a range */
function intSetting(key, fallback, min, max) {
  const n = Number(get(key) || String(fallback));
  if (!Number.isInteger(n) || n < min || n > max) fail(`${key} must be a whole number from ${min} to ${max}`);
  return n;
}
const DRAFT_CONCURRENCY = intSetting('DRAFT_CONCURRENCY', 1, 1, 10);

// Email finder (Tavily search + Groq). Needs both keys; without them the server runs and finding stays off.
const TAVILY_API_KEY = get('TAVILY_API_KEY');
const FIND_CONCURRENCY = intSetting('FIND_CONCURRENCY', 1, 1, 5);
const FIND_MAX_CREDITS = intSetting('FIND_MAX_CREDITS', 4, 1, 20); // Tavily credits per company, hard cap
const TAVILY_MONTHLY_CREDITS = intSetting('TAVILY_MONTHLY_CREDITS', 1000, 1, 10_000_000); // free plan budget

// Replies (IMAP, read-only) — same Gmail login as sending
const IMAP_PORT = intSetting('IMAP_PORT', 993, 1, 65535);
const REPLY_POLL_MINUTES = intSetting('REPLY_POLL_MINUTES', 3, 1, 60);

// Google sign-in + "Connect with Google" (OAuth client from Google Cloud). Both empty → the server runs, Google
// buttons are disabled. npm run setup-google --prefix backend writes them.
const GOOGLE_CLIENT_ID = get('GOOGLE_CLIENT_ID');
const GOOGLE_CLIENT_SECRET = get('GOOGLE_CLIENT_SECRET');
// App login emails that may send from SMTP_USER when they haven't connected their own Gmail (the server owner).
// Everyone else must connect a Gmail in Profile. Empty → nobody uses SMTP_USER for applications.
const SMTP_FALLBACK_USERS = [...new Set(get('SMTP_FALLBACK_USERS').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];

// Sending. SAFETY: anything but exactly "live" means TEST mode — every email goes to SEND_TEST_TO instead.
const SEND_MODE_RAW = get('SEND_MODE').toLowerCase();
const SEND_MODE = SEND_MODE_RAW === 'live' ? 'live' : 'test';
const SEND_TEST_TO = get('SEND_TEST_TO').toLowerCase();
const SEND_TEST_TO_VALID = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i.test(SEND_TEST_TO);
// fast gaps for testing — honored ONLY in test mode
const SEND_GAP_SECONDS_OVERRIDE =
  SEND_MODE === 'test' && get('SEND_GAP_SECONDS_OVERRIDE') ? intSetting('SEND_GAP_SECONDS_OVERRIDE', 60, 5, 3600) : null;

export const env = Object.freeze({
  NODE_ENV,
  isProd,
  PORT,
  MONGO_URI: get('MONGO_URI'),
  FRONTEND_URLS: get('FRONTEND_URL', 'http://localhost:5173')
    .split(',')
    .map((u) => u.trim().replace(/\/$/, ''))
    .filter(Boolean),
  JWT_ACCESS_SECRET,
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_DAYS,
  COOKIE_SAMESITE,
  // SameSite=None cookies are rejected by browsers unless Secure
  COOKIE_SECURE: isProd || COOKIE_SAMESITE === 'none',
  SMTP: {
    host: get('SMTP_HOST', 'smtp.gmail.com'),
    port: Number(get('SMTP_PORT', '465')),
    user: SMTP_USER,
    pass: SMTP_PASS,
    from: get('MAIL_FROM') || SMTP_USER,
  },
  MAIL_ENABLED: Boolean(SMTP_USER && SMTP_PASS),
  SEND_MODE,
  SEND_MODE_RAW, // what was written (for the "invalid → test" warning)
  SEND_TEST_TO,
  SEND_TEST_TO_VALID,
  SEND_GAP_SECONDS_OVERRIDE,
  SEND_GAP_OVERRIDE_IGNORED: SEND_MODE === 'live' && Boolean(get('SEND_GAP_SECONDS_OVERRIDE')),
  // tests only: "1" = a local fake transport, nothing leaves this machine
  SMTP_FAKE: get('SMTP_FAKE') === '1',
  IMAP_HOST: get('IMAP_HOST') || 'imap.gmail.com',
  IMAP_PORT,
  REPLY_POLL_MINUTES,
  // tests only: "1" = an empty in-memory mailbox instead of Gmail
  IMAP_FAKE: get('IMAP_FAKE') === '1',
  REPLIES_ENABLED: Boolean(SMTP_USER && SMTP_PASS) || get('IMAP_FAKE') === '1',
  GROQ_API_KEY,
  GROQ_MODEL,
  // OpenAI-compatible endpoint; override only for tests or a proxy
  GROQ_API_URL: get('GROQ_API_URL') || 'https://api.groq.com/openai/v1/chat/completions',
  DRAFT_CONCURRENCY,
  AI_ENABLED: Boolean(GROQ_API_KEY),
  TAVILY_API_KEY,
  TAVILY_API_URL: (get('TAVILY_API_URL') || 'https://api.tavily.com').replace(/\/$/, ''), // override only for tests
  FIND_CONCURRENCY,
  FIND_MAX_CREDITS,
  TAVILY_MONTHLY_CREDITS,
  FINDER_ENABLED: Boolean(TAVILY_API_KEY && GROQ_API_KEY),
  // Gmail App Passwords connected in Profile are encrypted with SMTP_ENC_KEY. Only its status is kept here —
  // the key itself is read where it is used (utils/secretBox.js). Missing → the server runs, Connect is disabled.
  SMTP_ENC_KEY_STATUS: encKeyStatus(get('SMTP_ENC_KEY')),
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_ENABLED: Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
  // Google sends the user back here (login AND "Connect with Google"). In dev it's the FRONTEND origin: Vite proxies
  // /api to the backend, so the session cookie is set on the same origin as everything else.
  GOOGLE_REDIRECT_URI:
    get('GOOGLE_REDIRECT_URI') ||
    `${(get('FRONTEND_URL', 'http://localhost:5173').split(',')[0] || 'http://localhost:5173').trim().replace(/\/$/, '')}/api/auth/google/callback`,
  SMTP_FALLBACK_USERS,
  UPLOAD_DIR: get('UPLOAD_DIR') ? path.resolve(get('UPLOAD_DIR')) : path.join(ROOT_DIR, 'uploads', 'resumes'), // override: tests
});
