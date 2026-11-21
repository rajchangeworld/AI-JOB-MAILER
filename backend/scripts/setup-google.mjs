// Interactive: saves the Google OAuth client + the SMTP_USER fallback list into backend/.env without showing secrets.
//   npm run setup-google --prefix backend      (from the frontend folder)
// Asks for GOOGLE_CLIENT_ID (visible), GOOGLE_CLIENT_SECRET (typed hidden, never printed) and SMTP_FALLBACK_USERS
// (app login emails that may send from SMTP_USER). Enter keeps what is already there.
// Makes a backup first (backend/.env.bak-<time>), replaces existing lines in place, keeps every other line.
// Piped input (not a terminal) is read line by line — the same three answers, in order.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseEnvText } from '../src/config/envFile.js';
import { applyEnvUpdates } from './lib/mailSetup.mjs';
import { GOOGLE_KEYS, isClientId, isClientSecret, parseFallbackUsers, redirectUriFrom } from './lib/googleSetup.mjs';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = process.env.GOOGLE_SETUP_ENV_PATH ? path.resolve(process.env.GOOGLE_SETUP_ENV_PATH) : path.resolve(BACKEND_DIR, '.env');
const interactive = Boolean(process.stdin.isTTY);

// ---------------------------------------------------------------- input
let piped = null; // non-interactive: all answers, read once
async function pipedLine() {
  if (!piped) {
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    piped = data.split(/\r?\n/);
  }
  return piped.length ? piped.shift() : '';
}

function askVisible(question) {
  if (!interactive) {
    process.stdout.write(`${question}\n`);
    return pipedLine();
  }
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('cancelled'));
    });
    rl.question(question, (a) => {
      rl.close();
      resolve(a);
    });
  });
}

/** Nothing typed is shown — one "*" per character */
function askHidden(question) {
  process.stdout.write(question);
  if (!interactive) {
    process.stdout.write('\n');
    return pipedLine();
  }
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    readline.emitKeypressEvents(stdin);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const done = () => {
      stdin.off('keypress', onKey);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      stdout.write('\n');
    };
    function onKey(str, key = {}) {
      if (key.ctrl && (key.name === 'c' || key.name === 'd')) {
        done();
        reject(new Error('cancelled'));
      } else if (key.name === 'return' || key.name === 'enter') {
        done();
        resolve(value);
      } else if (key.name === 'backspace') {
        if (value) {
          value = value.slice(0, -1);
          stdout.write('\b \b');
        }
      } else if (str && !key.ctrl && !key.meta) {
        value += str;
        stdout.write('*'.repeat(str.length));
      }
    }
    stdin.on('keypress', onKey);
  });
}

// ---------------------------------------------------------------- main
async function main() {
  let text;
  try {
    text = fs.readFileSync(ENV_PATH, 'utf8');
  } catch {
    console.error(`✖ backend/.env not found (${ENV_PATH}) — create it first (copy backend/.env.example). Nothing changed.`);
    process.exit(1);
  }
  const values = parseEnvText(text).values;
  const has = (k) => Boolean(String(values[k] || '').trim());
  console.log('Google sign-in + "Connect with Google" — values are saved in backend/.env, never shown.');
  console.log(`Now: ${GOOGLE_KEYS.map((k) => `${k} ${has(k) ? 'set' : 'missing'}`).join(' · ')}`);
  console.log('Press Enter to keep a value that is already set.\n');

  const updates = {};
  for (;;) {
    const id = (await askVisible(`GOOGLE_CLIENT_ID${has('GOOGLE_CLIENT_ID') ? ' [set — Enter keeps it]' : ''}: `)).trim();
    if (!id && has('GOOGLE_CLIENT_ID')) break;
    if (isClientId(id)) {
      updates.GOOGLE_CLIENT_ID = id;
      break;
    }
    console.log('  ✖ That is not a client id — it ends with .apps.googleusercontent.com (Google Cloud → Credentials → OAuth client)');
    if (!interactive) process.exit(1);
  }
  for (;;) {
    const secret = (await askHidden(`GOOGLE_CLIENT_SECRET (hidden)${has('GOOGLE_CLIENT_SECRET') ? ' [set — Enter keeps it]' : ''}: `)).trim();
    if (!secret && has('GOOGLE_CLIENT_SECRET')) break;
    if (isClientSecret(secret)) {
      updates.GOOGLE_CLIENT_SECRET = secret;
      break;
    }
    console.log('  ✖ That does not look like a client secret (no spaces, usually starts with GOCSPX-)');
    if (!interactive) process.exit(1);
  }
  console.log('\nWho may send from the server Gmail (SMTP_USER) without connecting their own Gmail?');
  console.log('Type the APP LOGIN email(s) of the owner, comma-separated. Everyone else must connect a Gmail in Profile.');
  for (;;) {
    const raw = await askVisible(`SMTP_FALLBACK_USERS${has('SMTP_FALLBACK_USERS') ? ' [set — Enter keeps it]' : ''}: `);
    if (!raw.trim() && has('SMTP_FALLBACK_USERS')) break;
    const { emails, bad } = parseFallbackUsers(raw);
    if (emails.length && !bad.length) {
      updates.SMTP_FALLBACK_USERS = emails.join(',');
      break;
    }
    console.log(`  ✖ ${bad.length ? `not an email: ${bad.length} entr${bad.length === 1 ? 'y' : 'ies'}` : 'type at least one email'}`);
    if (!interactive) process.exit(1);
  }

  if (!Object.keys(updates).length) {
    console.log('\nNothing changed.');
  } else {
    const { backupPath, lines } = applyEnvUpdates({
      envPath: ENV_PATH,
      updates,
      comment: '# Google sign-in + Connect with Google + who may use SMTP_USER (npm run setup-google)',
    });
    console.log('\n✓ Saved (values not shown):');
    for (const l of lines) console.log(`  ${l}`);
    console.log(`  Backup of the previous file: ${path.basename(backupPath)}`);
  }

  const redirect = redirectUriFrom(values);
  console.log('\nIn Google Cloud Console (APIs & Services):');
  console.log(`  • Credentials → your OAuth client (Web application) → Authorized redirect URIs: ${redirect}`);
  console.log(`  • Authorized JavaScript origins: ${new URL(redirect).origin}`);
  console.log('  • Library → enable "Gmail API"');
  console.log('  • OAuth consent screen → scopes: openid, email, profile, gmail.send, gmail.readonly');
  console.log('    While the app is in "Testing": add every Gmail that will sign in under Test users (Google then asks to');
  console.log('    reconnect about every 7 days — the app tells you when).');
  console.log('\nThe backend restarts on its own (nodemon watches .env). Check: node backend/scripts/check-env.mjs');
}

main().catch((err) => {
  console.error(err.message === 'cancelled' ? '\nCancelled — nothing saved.' : `✖ ${err.message}`);
  process.exit(1);
});
