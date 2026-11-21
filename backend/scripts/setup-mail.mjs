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
    console.log('\nCtrl+C — backend/.env restored from the backup. Nothing changed.');
  } else {
    console.log('\nCtrl+C — nothing was saved.');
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
  '✗ An App Password is 16 letters (spaces in between are fine). Your normal Gmail password will not work here.',
  '  To create one:',
  '    1. Google Account → Security → turn 2-Step Verification ON',
  `    2. Open ${APP_PASSWORD_URL} → app name "AI Job Mailer" → Create`,
  '    3. Paste the 16 letters it shows (like "abcd efgh ijkl mnop") here',
].join('\n');

function checkUser(raw) {
  const v = normEmail(raw);
  return isEmail(v) ? { ok: true, value: v } : { ok: false, help: '✗ That does not look like a valid email address — e.g. yourname@gmail.com' };
}
function checkPassword(raw) {
  const v = normalizeAppPassword(raw);
  return v ? { ok: true, value: v } : { ok: false, help: PASSWORD_HELP };
}
const checkTestTo = (smtpUser) => (raw) => {
  const v = normEmail(raw);
  if (!isEmail(v)) return { ok: false, help: '✗ That does not look like a valid email address' };
  if (v === smtpUser) {
    return {
      ok: false,
      help: '⚠ The test inbox must be DIFFERENT from your Gmail address (SMTP_USER) — otherwise test emails only show up in "Sent", not in the Inbox. Use another email.',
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
    console.log('Run this script in a terminal (so the password can be typed hidden): npm run setup-mail --prefix backend');
    process.exit(1);
  }
  if (!fs.existsSync(ENV_PATH)) {
    console.log('backend/.env not found — first copy backend/.env.example to backend/.env and fill in the other settings.');
    process.exit(1);
  }
  console.log('Gmail sending setup — values go into backend/.env; the password is never shown on screen.');
  console.log('SEND_MODE is always written as "test": all emails go to your test inbox, not to companies.\n');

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

  console.log('\nWhat the app will see (check-env):');
  const seen = appWillSee();
  for (const l of seen.lines) console.log(l);
  if (!seen.ok) console.log('⚠ Fix the ✗ line above (maybe your shell exports a variable with the same name).');

  console.log('\nGmail login test (no email is sent)…');
  let login = await gmailLogin(smtpUser, smtpPass);
  while (!login.ok) {
    console.log(`✗ ${login.text}`);
    if (login.kind === 'auth' || login.kind === 'need_app_password') {
      if (!(await yes('Enter the App Password again? (y/n): '))) break;
      smtpPass = await askUntilValid(askHidden, 'Gmail App Password (16 letters): ', checkPassword);
      const again = applyEnvUpdates({ envPath: ENV_PATH, updates: { SMTP_PASS: smtpPass } });
      fs.rmSync(again.backupPath, { force: true }); // keep only the backup of the ORIGINAL file
      console.log(again.lines.join('\n'));
    } else if (!(await yes('Try again? (y/n): '))) {
      break;
    }
    console.log('Gmail login test…');
    login = await gmailLogin(smtpUser, smtpPass);
  }

  if (login.ok) console.log('Gmail login: OK ✓');
  else console.log(`Settings saved, but the Gmail login still fails — fix it and run "npm run setup-mail --prefix backend" again. Original file: ${path.basename(originalBackup)}`);

  console.log(
    "\nNow restart the backend: Ctrl+C, then npm run backend — the startup log should show 'Gmail sending: on (TEST → x***@...)'.",
  );
}

main().catch((err) => {
  if (err instanceof Cancelled) finishCancelled();
  console.error(`✖ setup-mail: ${err?.code || err?.name || 'error'}`); // never err.message (could echo input)
  if (originalBackup) {
    restoreBackup(ENV_PATH, originalBackup);
    console.error('backend/.env restored from the backup.');
  }
  process.exit(1);
});
