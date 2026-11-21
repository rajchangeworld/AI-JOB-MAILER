// scripts/lib/mailSetup.mjs — the .env editing behind `npm run setup-mail`. Temp files only; never touches
// the real backend/.env and never runs the interactive script.   node test/setup-mail.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvText } from '../src/config/envFile.js';
import { applyEnvUpdates, isEmail, normalizeAppPassword, restoreBackup, smtpErrorText, upsertEnvKeys } from '../scripts/lib/mailSetup.mjs';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-setup-mail-'));
const USER = 'sender.someone@gmail.com';
const PASS = 'qwertyuiopasdfgh';
const TO = 'my.inbox@example.org';
const UPD = { SMTP_USER: USER, SMTP_PASS: PASS, SEND_MODE: 'test', SEND_TEST_TO: TO };
const lines = (t) => t.replace(/^﻿/, '').split(/\r\n|\n|\r/);
const values = (t) => parseEnvText(t).values;

// a file shaped like the real one: SMTP lines present but EMPTY, other keys around them
const REAL_LIKE = [
  '# comment at the top',
  'PORT=5001',
  'MONGO_URI=mongodb://127.0.0.1:27017/app',
  '',
  'SMTP_HOST=smtp.gmail.com',
  'SMTP_PORT=465',
  'SMTP_USER=',
  'SMTP_PASS=',
  'MAIL_FROM=AI Job Mailer <noreply@example.com>',
  '',
  'GROQ_API_KEY=gsk_keepme',
  '',
].join('\n');

console.log('── upsertEnvKeys');
{
  const r = upsertEnvKeys(REAL_LIKE, UPD);
  const before = lines(REAL_LIKE);
  const after = lines(r.text);
  check(after[6] === `SMTP_USER=${USER}` && after[7] === `SMTP_PASS=${PASS}`, 'existing EMPTY SMTP_USER / SMTP_PASS lines replaced in place (same line numbers)');
  check(r.replaced.SMTP_USER[0] === 7 && r.replaced.SMTP_PASS[0] === 8 && r.appended.join() === 'SEND_MODE,SEND_TEST_TO', 'report: replaced lines 7, 8; appended SEND_MODE, SEND_TEST_TO');
  const untouched = before.every((l, i) => i === 6 || i === 7 || after[i] === l);
  check(untouched, 'every other line is byte-for-byte unchanged');
  check(after.slice(-4).join('|') === `# Gmail sending (npm run setup-mail)|SEND_MODE=test|SEND_TEST_TO=${TO}|`, 'missing keys appended at the end under a comment');
  const v = values(r.text);
  check(v.SMTP_USER === USER && v.SMTP_PASS === PASS && v.SEND_MODE === 'test' && v.SEND_TEST_TO === TO && v.GROQ_API_KEY === 'gsk_keepme' && v.MAIL_FROM === 'AI Job Mailer <noreply@example.com>', 'the app\'s loader reads the new values (and the old ones still)');
}
{
  const r = upsertEnvKeys('A=1\nSMTP_USER=old@x.com\nSMTP_PASS=oldoldoldoldoldo\nSEND_MODE=live\nSEND_TEST_TO=a@b.co\nB=2\n', UPD);
  check(r.text === `A=1\nSMTP_USER=${USER}\nSMTP_PASS=${PASS}\nSEND_MODE=test\nSEND_TEST_TO=${TO}\nB=2\n` && !r.appended.length, 'existing NON-empty lines replaced (live → test), nothing appended');
}
{
  const r = upsertEnvKeys('A=1\nB=2', UPD);
  check(r.text === `A=1\nB=2\n\n# Gmail sending (npm run setup-mail)\nSMTP_USER=${USER}\nSMTP_PASS=${PASS}\nSEND_MODE=test\nSEND_TEST_TO=${TO}\n`, 'no final newline → one is added before appending (last line unchanged)');
  const r2 = upsertEnvKeys('A=1\n\n', { SEND_MODE: 'test' });
  check(r2.text === 'A=1\n\n# Gmail sending (npm run setup-mail)\nSEND_MODE=test\n', 'file already ends with a blank line → no extra blank line');
  check(upsertEnvKeys('', { SEND_MODE: 'test' }).text === '# Gmail sending (npm run setup-mail)\nSEND_MODE=test\n', 'empty file → just the new block');
}
{
  const r = upsertEnvKeys('SMTP_PASS=\nX=1\nSMTP_PASS=stillold\n', { SMTP_PASS: PASS });
  check(r.text === `SMTP_PASS=${PASS}\nX=1\nSMTP_PASS=${PASS}\n` && r.replaced.SMTP_PASS.join() === '1,3', 'duplicate lines → all replaced (no stale value left anywhere)');
  const e = upsertEnvKeys('export SMTP_USER=\n  SMTP_PASS = old \n', { SMTP_USER: USER, SMTP_PASS: PASS });
  check(e.text === `export SMTP_USER=${USER}\n  SMTP_PASS=${PASS}\n`, '"export " prefix and indentation kept; spaces around "=" normalized on the replaced line only');
  const c = upsertEnvKeys('# SMTP_PASS=commented\nSMTP_USERNAME=other\nMY_SMTP_USER=x\nSMTP_USER_X=y\n', { SMTP_USER: USER, SMTP_PASS: PASS });
  check(c.text.startsWith('# SMTP_PASS=commented\nSMTP_USERNAME=other\nMY_SMTP_USER=x\nSMTP_USER_X=y\n') && c.appended.join() === 'SMTP_USER,SMTP_PASS', 'commented-out and look-alike keys (SMTP_USERNAME, MY_SMTP_USER) are left alone');
}
{
  const crlf = '﻿PORT=5001\r\nSMTP_USER=\r\nOTHER = keep  # spaces\r\n';
  const r = upsertEnvKeys(crlf, UPD);
  check(r.text.startsWith('﻿'), 'UTF-8 BOM kept');
  check(r.text === `﻿PORT=5001\r\nSMTP_USER=${USER}\r\nOTHER = keep  # spaces\r\n\r\n# Gmail sending (npm run setup-mail)\r\nSMTP_PASS=${PASS}\r\nSEND_MODE=test\r\nSEND_TEST_TO=${TO}\r\n`, 'CRLF file: replaced + new lines use CRLF, other lines untouched');
  check(values(r.text).SMTP_USER === USER && values(r.text).SEND_TEST_TO === TO, 'BOM + CRLF result loads correctly');
}

console.log('\n── applyEnvUpdates (temp files)');
{
  const envPath = path.join(tmp, '.env');
  fs.writeFileSync(envPath, REAL_LIKE, { mode: 0o644 });
  const now = new Date('2026-11-21T12:34:56Z');
  const res = applyEnvUpdates({ envPath, updates: UPD, now });
  check(res.backupPath === `${envPath}.bak-20261121-123456`, 'backup named .env.bak-<timestamp>', path.basename(res.backupPath));
  check(fs.readFileSync(res.backupPath, 'utf8') === REAL_LIKE, 'backup = the original file, exactly');
  check((fs.statSync(res.backupPath).mode & 0o777) === 0o600 && (fs.statSync(envPath).mode & 0o777) === 0o600, 'backup and .env are chmod 600');
  check(!fs.readdirSync(tmp).some((f) => f.includes('.tmp-')), 'atomic write: no temp file left behind');
  check(values(fs.readFileSync(envPath, 'utf8')).SMTP_PASS === PASS, 'new .env has the values');
  const report = JSON.stringify(res);
  check(res.lines.join('|') === 'SMTP_USER: saved (line 7 replaced)|SMTP_PASS: saved (line 8 replaced)|SEND_MODE: saved (added at the end)|SEND_TEST_TO: saved (added at the end)', 'report = key names + line numbers', res.lines.join(' · '));
  check(![USER, PASS, TO, 'test@', 'qwerty'].some((v) => report.includes(v)), 'no value (or part of one) in anything returned for printing');
  restoreBackup(envPath, res.backupPath);
  check(fs.readFileSync(envPath, 'utf8') === REAL_LIKE && (fs.statSync(envPath).mode & 0o777) === 0o600, 'restoreBackup (Ctrl+C) puts the original back exactly');
}

console.log('\n── input checks + Gmail error messages');
{
  check(normalizeAppPassword('abcd efgh ijkl mnop') === 'abcdefghijklmnop' && normalizeAppPassword(' ABCD\tEFGH ijkl\nmnop ') === 'abcdefghijklmnop', 'App Password: spaces / tabs removed, lowercased → 16 letters');
  check([normalizeAppPassword('abcdefghijklmno'), normalizeAppPassword('abcdefghijklmnopq'), normalizeAppPassword('abcd1234efgh5678'), normalizeAppPassword('MyGmailPassword!')].every((x) => x === null), 'App Password: 15 / 17 letters, digits, a normal password → rejected');
  check(isEmail('me@gmail.com') && isEmail('first.last+jobs@company.co.in') && !isEmail('me@gmail') && !isEmail('not an email'), 'email check');
  const secret = 'leaked-secret-123';
  const e = (o) => smtpErrorText(Object.assign(new Error(`Invalid login for ${secret}`), o));
  const auth = e({ code: 'EAUTH', responseCode: 535, response: `535-5.7.8 Username and Password not accepted ${secret}` });
  check(auth.kind === 'auth' && /App Password galat hai/.test(auth.text) && /2-Step Verification/.test(auth.text), '535 5.7.8 → "App Password galat hai" (+ 2-Step Verification hint)');
  check(e({ code: 'EAUTH', responseCode: 534, response: '534-5.7.9 Application-specific password required' }).kind === 'need_app_password', '534 5.7.9 → "App Password chahiye"');
  check(e({ code: 'EAUTH', responseCode: 534, response: '534-5.7.14 Please log in via your web browser' }).kind === 'blocked', '534 5.7.14 → Google security block');
  check(e({ code: 'ETIMEDOUT' }).kind === 'network' && e({ code: 'ENOTFOUND' }).kind === 'network', 'timeout / DNS → network (internet / firewall)');
  const all = [auth, e({ responseCode: 534, response: `5.7.9 ${secret}` }), e({ code: 'ETIMEDOUT' }), e({})].map((x) => x.text).join(' ');
  check(!all.includes(secret), 'messages never echo the server text (which could contain the user or password)');
}
{
  // the interactive script itself: never prints the typed values or raw error messages
  const src = fs.readFileSync(path.join(BACKEND, 'scripts/setup-mail.mjs'), 'utf8');
  const printing = src
    .split('\n')
    .map((l) => l.replace(/\s\/\/ .*$/, '')) // ignore trailing comments
    .filter((l) => /console\.(log|error)\(|stdout\.write\(/.test(l));
  const leaks = printing.filter((l) => /smtpUser|smtpPass|testTo|\bvalue\b(?!\.length)|err\.message|raw\)/.test(l) && !/'\*'\.repeat/.test(l));
  check(leaks.length === 0, 'setup-mail.mjs never prints a typed value or err.message', leaks.join(' | '));
  check(/stdin\.setRawMode\(true\)/.test(src) && /'\*'\.repeat\(str\.length\)/.test(src), 'App Password is read in raw mode and echoed as *');
  check(/SEND_MODE: 'test'/.test(src) && !/SEND_MODE: 'live'/.test(src), 'the script only ever writes SEND_MODE=test');
  const gi = fs.readFileSync(path.join(BACKEND, '.gitignore'), 'utf8');
  check(/^\.env\.bak-\*$/m.test(gi), '.gitignore has .env.bak-*');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass}/${pass + fail} passed (temp files only)`);
process.exit(fail ? 1 : 0);
