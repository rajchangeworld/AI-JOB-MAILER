// Checks backend/.env WITHOUT printing any value (or any part of one).
//   node backend/scripts/check-env.mjs        (from the frontend folder — any folder works)
// Uses the same parser as the app (src/config/envFile.js), so "will load" here = what the server sees.
// Exit code 0 when GROQ_API_KEY and TAVILY_API_KEY will both load, else 1.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvText } from '../src/config/envFile.js';
import { encKeyStatus } from '../src/utils/secretBox.js';
import { isClientId, isClientSecret, parseFallbackUsers } from './lib/googleSetup.mjs';

const BACKEND_DIR = process.env.CHECK_ENV_BACKEND_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = path.resolve(BACKEND_DIR, '.env');
const FRONTEND_ENVS = ['.env', '.env.local'].map((f) => path.resolve(BACKEND_DIR, '..', f));

const REQUIRED = ['GROQ_API_KEY', 'TAVILY_API_KEY'];
const OPTIONAL = ['SMTP_USER', 'SMTP_PASS', 'SEND_MODE', 'SEND_TEST_TO', 'SMTP_ENC_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SMTP_FALLBACK_USERS'];
const EXPECTED = [...REQUIRED, ...OPTIONAL];
const PREFIX = { GROQ_API_KEY: 'gsk_', TAVILY_API_KEY: 'tvly-' }; // public key formats, not secrets
const STEM = {
  GROQ_API_KEY: /groq/i,
  TAVILY_API_KEY: /tav[il]{1,3}y/i,
  SMTP_USER: /smtp.?user/i,
  SMTP_PASS: /smtp.?pass/i,
  SEND_MODE: /send.?mode/i,
  SEND_TEST_TO: /send.?test/i,
  SMTP_ENC_KEY: /enc.?key/i,
  GOOGLE_CLIENT_ID: /google.?client.?id/i,
  GOOGLE_CLIENT_SECRET: /google.?(client.?)?secret/i,
  SMTP_FALLBACK_USERS: /fallback/i,
};
// What each optional key is for (shown when it won't load)
const PURPOSE = {
  SMTP_USER: 'needed for sending: your Gmail address',
  SMTP_PASS: 'needed for sending: a 16-character Gmail App Password',
  SEND_MODE: 'missing = TEST mode (safe default)',
  SEND_TEST_TO: 'needed in TEST mode: where test emails go',
  SMTP_ENC_KEY: 'needed to connect a Gmail in Profile — run: npm run gen-key --prefix backend',
  GOOGLE_CLIENT_ID: '"Continue with Google" + "Connect with Google" — run: npm run setup-google --prefix backend',
  GOOGLE_CLIENT_SECRET: '"Continue with Google" + "Connect with Google" — run: npm run setup-google --prefix backend',
  SMTP_FALLBACK_USERS: 'who may send from SMTP_USER without their own Gmail — run: npm run setup-google --prefix backend',
};

const warnings = [];
const warn = (msg) => warnings.push(msg);

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

/** The expected key this name was probably meant to be (typo, wrong case, missing part), or null */
function lookalike(name) {
  if (EXPECTED.includes(name)) return null;
  const squashed = name.replace(/[\s_.-]+/g, '').toUpperCase();
  for (const exp of EXPECTED) {
    if (editDistance(name, exp) <= 2) return exp;
    if (name.toUpperCase() === exp) return exp; // wrong case
    if (squashed === exp.replace(/_/g, '')) return exp; // spaces / missing underscores
    if (STEM[exp].test(name)) return exp; // e.g. TAVILY_KEY, GROQ_KEY
  }
  return null;
}

const pad = (s, n) => String(s).padEnd(n);

// ---------------------------------------------------------------- backend/.env
console.log(`backend/.env → ${ENV_PATH}`);
let text = null;
try {
  text = fs.readFileSync(ENV_PATH, 'utf8');
} catch {
  console.log('  ✖ file not found');
}

const hints = {}; // expected key → reason it was found in a broken form
const note = (key, reason) => {
  if (!hints[key]) hints[key] = reason;
};
let parsed = null;
if (text !== null) {
  parsed = parseEnvText(text);
  const rawLines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  console.log(`  ${parsed.lines.length} lines${parsed.hasBom ? ' · UTF-8 BOM (handled)' : ''}${parsed.hasCrlf ? ' · Windows line endings (handled)' : ''}\n`);

  for (const l of parsed.lines) {
    const raw = rawLines[l.line - 1].trim();
    let desc;
    if (l.kind === 'blank') desc = '(blank)';
    else if (l.kind === 'comment') {
      desc = 'comment';
      const m = /^#\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(raw);
      const target = m && (EXPECTED.includes(m[1]) ? m[1] : lookalike(m[1]));
      if (target) {
        desc += `  ← commented-out ${target}`;
        note(target, `line ${l.line} is commented out — remove the # at the start`);
      }
    } else if (l.kind === 'invalid') {
      desc = 'not KEY=VALUE';
      const eq = raw.indexOf('=');
      const left = eq > 0 ? raw.slice(0, eq).replace(/^export\s+/, '').trim() : '';
      const target = left && lookalike(left);
      if (eq > 0 && /\s/.test(left)) {
        desc += `  ← spaces in the key name${target ? ` (looks like ${target})` : ''}`;
        warn(`line ${l.line}: spaces in the key name${target ? ` — should be ${target}` : ''}`);
        if (target) note(target, `line ${l.line} looks like ${target} but has spaces in the name — write it as ${target}=…`);
      } else if (eq < 0) {
        const starts = EXPECTED.find((k) => raw.startsWith(k));
        desc += starts ? `  ← ${starts} without "="` : '  ← no "=" on this line';
        if (starts) note(starts, `line ${l.line} has ${starts} but no "=" — write ${starts}=…`);
      }
    } else {
      desc = `${pad(l.key, 22)} ${l.kind === 'value' ? 'has value' : 'EMPTY'}`;
      const target = lookalike(l.key);
      if (target) {
        desc += `  ← typo? should be ${target}`;
        warn(`line ${l.line}: "${l.key}" looks like a typo of ${target}`);
        note(target, `line ${l.line} says ${l.key} — rename it to ${target}`);
      }
      if (/\s/.test(rawLines[l.line - 1].split('=')[0].replace(/^\s*export\s+/, '').trim())) {
        warn(`line ${l.line}: spaces in the key name`);
      }
    }
    console.log(`  ${pad(l.line, 4)} ${desc}`);
  }

  for (const [key, lines] of Object.entries(parsed.occurrences)) {
    if (lines.length > 1) {
      const used = [...parsed.lines].reverse().find((x) => x.key === key && x.kind === 'value');
      warn(`${key} appears ${lines.length} times (lines ${lines.join(', ')}) — the app uses the last NON-EMPTY one${used ? ` (line ${used.line})` : ' (but all are empty)'}`);
    }
  }
  if (!parsed.endsWithNewline) warn('no newline at the end of the file — a line appended later would join the last line');
}

// ---------------------------------------------------------------- wrong file?
for (const f of FRONTEND_ENVS) {
  let t;
  try {
    t = fs.readFileSync(f, 'utf8');
  } catch {
    continue;
  }
  const p = parseEnvText(t);
  for (const l of p.lines) {
    if (l.key && /^(TAVILY_|GROQ_|GOOGLE_|SMTP_(USER|PASS|ENC_KEY|FALLBACK_USERS)|SEND_(MODE|TEST_TO))/i.test(l.key)) {
      warn(`${path.basename(f)} in the FRONTEND folder has ${l.key} on line ${l.line} — wrong file, the backend never reads it; move it to backend/.env`);
      const target = EXPECTED.includes(l.key) ? l.key : lookalike(l.key);
      if (target) note(target, `it's in the frontend folder's ${path.basename(f)} (line ${l.line}) — move that line to backend/.env`);
    }
  }
}

// ---------------------------------------------------------------- edited .env.example by mistake?
{
  const example = path.resolve(BACKEND_DIR, '.env.example');
  let t = null;
  try {
    t = fs.readFileSync(example, 'utf8');
  } catch {
    /* no example file */
  }
  if (t !== null) {
    const p = parseEnvText(t);
    for (const key of EXPECTED.filter((k) => k !== 'SEND_MODE')) {
      const used = [...p.lines].reverse().find((x) => x.key === key && x.kind === 'value');
      if (used) {
        warn(`backend/.env.example has a VALUE for ${key} (line ${used.line}) — the app never reads .env.example; put it in backend/.env (and keep .env.example empty)`);
        note(key, `it has a value in backend/.env.example (line ${used.line}), not in backend/.env — move it to backend/.env`);
      }
    }
  }
}

// ---------------------------------------------------------------- shell environment
for (const k of EXPECTED) {
  if (k in process.env) {
    warn(`your shell exports ${k} (${String(process.env[k]).trim() ? 'with a value' : 'EMPTY'}) — the app uses the shell's ${k}, not the file's`);
  }
}

if (warnings.length) {
  console.log('\nWarnings:');
  for (const w of warnings) console.log(`  ⚠ ${w}`);
}

// ---------------------------------------------------------------- verdict
console.log('\nWhat the app will see:');
let ok = true;
for (const key of EXPECTED) {
  const required = REQUIRED.includes(key);
  let line;
  let loads = false;
  if (key in process.env) {
    loads = Boolean(String(process.env[key]).trim());
    line = loads
      ? 'will load ✓ (from your shell environment — the .env line is ignored for this key)'
      : `✗ won't load — your shell exports an EMPTY ${key}, which overrides the file. Run: unset ${key}  (and remove it from ~/.zshrc or ~/.bash_profile)`;
  } else if (!parsed) {
    line = `✗ won't load — backend/.env not found at ${ENV_PATH}`;
  } else if (parsed.values[key]) {
    loads = true;
    const used = [...parsed.lines].reverse().find((x) => x.key === key && x.kind === 'value');
    const value = parsed.values[key];
    const fmt =
      PREFIX[key] && !value.startsWith(PREFIX[key])
        ? `  ⚠ but it doesn't start with "${PREFIX[key]}" like a real ${key.split('_')[0]} key — check you pasted the right key`
        : /\s/.test(value)
          ? '  ⚠ but the value contains spaces — keys never do; re-paste it'
          : '';
    line = `will load ✓ (line ${used.line})${fmt}`;
    if (key === 'SEND_MODE') {
      const mode = value.trim().toLowerCase();
      line += mode === 'live' ? ' → LIVE mode: emails go to the companies' : mode === 'test' ? ' → TEST mode' : ` → ⚠ isn't "test" or "live", so TEST mode is used`;
    }
    if (key === 'SEND_TEST_TO' && !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[a-z]{2,}$/i.test(value.trim())) {
      line += ' ⚠ but it is not a valid email address';
    }
    if (key === 'GOOGLE_CLIENT_ID' && !isClientId(value)) line += ' ⚠ but it does not end with .apps.googleusercontent.com';
    if (key === 'GOOGLE_CLIENT_SECRET' && !isClientSecret(value)) line += ' ⚠ but it does not look like a client secret';
    if (key === 'SMTP_FALLBACK_USERS') {
      const { emails, bad } = parseFallbackUsers(value);
      line += ` → ${emails.length} app account(s) may send from SMTP_USER${bad.length ? ` ⚠ ${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} not an email` : ''}`;
    }
    if (key === 'SMTP_ENC_KEY') {
      line += encKeyStatus(value) === 'set' ? ' → Gmail can be connected in Profile' : ' ⚠ but it is not a valid key (32 bytes, base64) — delete the line and run: npm run gen-key --prefix backend';
    }
  } else if (key in parsed.values) {
    line = `✗ won't load — every ${key} line is EMPTY (line ${parsed.occurrences[key].join(', ')}): put the value right after the "="`;
  } else if (hints[key]) {
    line = `✗ won't load — ${hints[key]}`;
  } else {
    line =
      key === 'SMTP_ENC_KEY'
        ? "✗ won't load — no SMTP_ENC_KEY line in backend/.env. Run: npm run gen-key --prefix backend"
        : /^(GOOGLE_|SMTP_FALLBACK)/.test(key)
          ? `✗ won't load — no ${key} line in backend/.env. Run: npm run setup-google --prefix backend`
          : `✗ won't load — no ${key} line in backend/.env. Add: ${key}=${PREFIX[key] || ''}…`;
  }
  if (required && !loads) ok = false;
  console.log(`  ${pad(`${key}:`, 16)} ${line}${required || loads ? '' : `   (${PURPOSE[key]})`}`);
}
console.log(
  ok
    ? '\n✓ AI drafts and the email finder have their keys. Start the backend: it must say "Email finder: on".'
    : '\n✖ Fix the ✗ lines above, save backend/.env, then run this again.',
);
process.exit(ok ? 0 : 1);
