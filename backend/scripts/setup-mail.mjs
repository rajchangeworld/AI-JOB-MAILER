// Interactive: saves your Gmail sending settings into backend/.env without showing secrets on screen.
//   npm run setup-mail --prefix backend      (from the frontend folder)
// Writes SMTP_USER, SMTP_PASS (App Password, typed hidden), SEND_MODE=test (never live), SEND_TEST_TO.
// Makes a backup first (backend/.env.bak-<time>), replaces existing lines in place, keeps every other line.
// Then checks what the app will load and tests the Gmail login (verify — no email is sent).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import { parseEnvText } from '../src/config/envFile.js';
import {
  APP_PASSWORD_URL,
  MAIL_KEYS,
  applyEnvUpdates,
  isEmail,
  normEmail,
  normalizeAppPassword,
  restoreBackup,
  smtpErrorText,
} from './lib/mailSetup.mjs';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = path.resolve(BACKEND_DIR, '.env');
const CHECK_ENV = path.resolve(BACKEND_DIR, 'scripts', 'check-env.mjs');

class Cancelled extends Error {}
let originalBackup = null; // set once backend/.env has been changed — Ctrl+C after that restores it

function finishCancelled() {
  if (originalBackup) {
    restoreBackup(ENV_PATH, originalBackup);
    console.log('\nCtrl+C — backend/.env pehle jaisa restore kar diya (backup se). Kuch nahi badla.');
  } else {
    console.log('\nCtrl+C — kuch save nahi hua.');
  }
  process.exit(130);
}
process.on('SIGINT', finishCancelled); // Ctrl+C while no prompt is open (e.g. during the Gmail check)

// ---------------------------------------------------------------- prompts

function askVisible(question) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Cancelled());
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** Hidden input: nothing you type is echoed — one "*" per character */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    stdout.write(question);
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
        reject(new Cancelled());
      } else if (key.name === 'return' || key.name === 'enter') {
        done();
        resolve(value);
      } else if (key.name === 'backspace' || key.name === 'delete') {
        if (value) {
          value = value.slice(0, -1);
          stdout.write('\b \b');
        }
      } else if (str && !key.ctrl && !key.meta && str >= ' ') {
        value += str;
        stdout.write('*'.repeat(str.length));
      }
    }
    stdin.on('keypress', onKey);
  });
}

async function askUntilValid(ask, question, check) {
  for (;;) {
    const r = check(await ask(question));
    if (r.ok) return r.value;
    console.log(r.help);
  }
}

const yes = async (q) => /^(y|yes|haan|ha|h)$/i.test((await askVisible(q)).trim());

// ---------------------------------------------------------------- checks

const PASSWORD_HELP = [
  '✗ App Password 16 letters ka hota hai (beech ke spaces chal jayenge). Normal Gmail password yahan nahi chalega.',
  '  Banane ke liye:',
  '    1. Google Account → Security → 2-Step Verification ON karo',
  `    2. ${APP_PASSWORD_URL} kholo → app name "AI Job Mailer" → Create`,
  '    3. Jo 16 letters dikhen (jaise "abcd efgh ijkl mnop") wo yahan paste karo',
].join('\n');

function checkUser(raw) {
  const v = normEmail(raw);
  return isEmail(v) ? { ok: true, value: v } : { ok: false, help: '✗ Ye valid email address nahi lagta — jaise yourname@gmail.com' };
}
function checkPassword(raw) {
  const v = normalizeAppPassword(raw);
  return v ? { ok: true, value: v } : { ok: false, help: PASSWORD_HELP };
}
const checkTestTo = (smtpUser) => (raw) => {
  const v = normEmail(raw);
  if (!isEmail(v)) return { ok: false, help: '✗ Ye valid email address nahi lagta' };
  if (v === smtpUser) {
    return {
      ok: false,
      help: '⚠ Test inbox aapke Gmail address (SMTP_USER) se ALAG hona chahiye — warna test emails sirf "Sent" me dikhenge, Inbox me nahi. Koi doosra email daalo.',
    };
  }
  return { ok: true, value: v };
};

/** Same logic as check-env (it IS check-env): the "What the app will see" lines for the 4 keys. No values. */
function appWillSee() {
  const r = spawnSync(process.execPath, [CHECK_ENV], { encoding: 'utf8', env: process.env });
  const lines = (r.stdout || '').split('\n').filter((l) => MAIL_KEYS.some((k) => l.trim().startsWith(`${k}:`)));
  return { lines, ok: lines.length === MAIL_KEYS.length && lines.every((l) => l.includes('will load ✓')) };
}

/** Gmail login with the new values — transporter.verify() logs in and quits, it sends NO email */
async function gmailLogin(user, pass) {
  const file = parseEnvText(fs.readFileSync(ENV_PATH, 'utf8')).values;
  const host = process.env.SMTP_HOST || file.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || file.SMTP_PORT || 465);
  const t = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  try {
    await t.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, ...smtpErrorText(err) };
  } finally {
    t.close();
  }
}

// ---------------------------------------------------------------- main

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('Ye script terminal me chalao (password chhupa ke type karne ke liye): npm run setup-mail --prefix backend');
    process.exit(1);
  }
  if (!fs.existsSync(ENV_PATH)) {
    console.log('backend/.env nahi mili — pehle backend/.env.example ko backend/.env me copy karke baaki settings bharo.');
    process.exit(1);
  }
  console.log('Gmail sending setup — values backend/.env me jayengi; screen par password nahi dikhega.');
  console.log('SEND_MODE hamesha "test" likha jayega: saare emails aapke test inbox par jayenge, companies ko nahi.\n');

  const smtpUser = await askUntilValid(askVisible, 'Gmail address (SMTP_USER): ', checkUser);
  let smtpPass = await askUntilValid(askHidden, 'Gmail App Password (16 letters): ', checkPassword);
  const testTo = await askUntilValid(askVisible, 'Test inbox for TEST mode (SEND_TEST_TO): ', checkTestTo(smtpUser));

  const first = applyEnvUpdates({
    envPath: ENV_PATH,
    updates: { SMTP_USER: smtpUser, SMTP_PASS: smtpPass, SEND_MODE: 'test', SEND_TEST_TO: testTo },
  });
  originalBackup = first.backupPath;
  console.log(`\nBackup: ${path.relative(path.resolve(BACKEND_DIR, '..'), first.backupPath)} (chmod 600)`);
  for (const l of first.lines) console.log(l);

  console.log('\nApp ko kya dikhega (check-env):');
  const seen = appWillSee();
  for (const l of seen.lines) console.log(l);
  if (!seen.ok) console.log('⚠ Upar wali ✗ line theek karo (shayad shell me same naam ka variable export hai).');

  console.log('\nGmail login test (koi email nahi jayega)…');
  let login = await gmailLogin(smtpUser, smtpPass);
  while (!login.ok) {
    console.log(`✗ ${login.text}`);
    if (login.kind === 'auth' || login.kind === 'need_app_password') {
      if (!(await yes('App Password dobara daalna hai? (y/n): '))) break;
      smtpPass = await askUntilValid(askHidden, 'Gmail App Password (16 letters): ', checkPassword);
      const again = applyEnvUpdates({ envPath: ENV_PATH, updates: { SMTP_PASS: smtpPass } });
      fs.rmSync(again.backupPath, { force: true }); // keep only the backup of the ORIGINAL file
      console.log(again.lines.join('\n'));
    } else if (!(await yes('Dobara try karein? (y/n): '))) {
      break;
    }
    console.log('Gmail login test…');
    login = await gmailLogin(smtpUser, smtpPass);
  }

  if (login.ok) console.log('Gmail login: OK ✓');
  else console.log(`Settings save ho gayi, par Gmail login abhi fail hai — theek karke "npm run setup-mail --prefix backend" phir chalao. Original file: ${path.basename(originalBackup)}`);

  console.log(
    "\nAb backend restart karo: Ctrl+C, phir npm run backend — startup me 'Gmail sending: on (TEST → x***@...)' dikhna chahiye.",
  );
}

main().catch((err) => {
  if (err instanceof Cancelled) finishCancelled();
  console.error(`✖ setup-mail: ${err?.code || err?.name || 'error'}`); // never err.message (could echo input)
  if (originalBackup) {
    restoreBackup(ENV_PATH, originalBackup);
    console.error('backend/.env restore kar diya (backup se).');
  }
  process.exit(1);
});
