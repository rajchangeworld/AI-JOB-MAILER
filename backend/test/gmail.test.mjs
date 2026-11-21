// Per-user Gmail: encryption, npm run gen-key, Profile "Connect & test", per-user sending, per-user replies (IMAP).
// FAKE SMTP / IMAP / Groq / Tavily — no real login, nothing is sent. Throwaway local DB, dropped before AND after.
//   node test/gmail.test.mjs        (TEST_MONGO_URI overrides the DB)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-gmail-test-'));
const TEST_KEY = crypto.randomBytes(32).toString('base64');
// every outside service points at a fake (shell values win over backend/.env)
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_gmail_test';
process.env.UPLOAD_DIR = UPLOADS;
process.env.SEND_MODE = 'test';
process.env.SEND_TEST_TO = 'inbox.owner@example.com';
process.env.SMTP_USER = 'sender.account@gmail.com';
process.env.SMTP_PASS = 'fake-app-password';
process.env.SMTP_ENC_KEY = TEST_KEY;
process.env.GROQ_API_KEY = 'unit-fake-groq';
process.env.GROQ_API_URL = 'http://fake.invalid/groq';
process.env.TAVILY_API_KEY = 'tvly-unit-fake';
process.env.TAVILY_API_URL = 'http://fake.invalid/tavily';
process.env.IMAP_HOST = '127.0.0.1'; // belt and braces: a real IMAP login would hit a closed local port, not Gmail
process.env.IMAP_PORT = '1';
delete process.env.IMAP_FAKE;
delete process.env.SMTP_FAKE;
delete process.env.SEND_GAP_SECONDS_OVERRIDE;

const BACKEND = new URL('..', import.meta.url).pathname;
const SRC = `${BACKEND}src`;
const { env } = await import(`${SRC}/config/env.js`);
if (env.SEND_MODE !== 'test' || env.IMAP_HOST !== '127.0.0.1') {
  console.error('✖ refusing to run: not in TEST mode with a local IMAP host');
  process.exit(1);
}

// every console line, to prove no secret is ever printed
const printed = [];
const origLog = console.log;
for (const k of ['log', 'warn', 'error']) {
  const orig = console[k];
  console[k] = (...a) => {
    printed.push(a.map(String).join(' '));
    if (k !== 'log' || !/^\[(gmail|send|replies)\]/.test(String(a[0]))) orig(...a);
  };
}

const box = await import(`${SRC}/utils/secretBox.js`);
const mailer = await import(`${SRC}/utils/mailer.js`);
const ma = await import(`${SRC}/services/mailAccount.js`);
const sw = await import(`${SRC}/services/sendWorker.js`);
const rw = await import(`${SRC}/services/replyWorker.js`);
const profileCtl = await import(`${SRC}/controllers/profile.controller.js`);
const repliesCtl = await import(`${SRC}/controllers/replies.controller.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { Thread } = await import(`${SRC}/models/Thread.js`);
const { Message } = await import(`${SRC}/models/Message.js`);
const { ImapState } = await import(`${SRC}/models/ImapState.js`);
const { SendQueue } = await import(`${SRC}/models/SendQueue.js`);
const { migrateMail } = await import(`${SRC}/models/migrate.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  origLog(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const MIN = 60_000;
let clock = Date.parse('2026-11-22T10:00:00Z');

// ---------------------------------------------------------------- fake Gmail logins (SMTP transports + IMAP)
const PASSWORDS = { 'riya.a@gmail.com': 'abcdefghijklmnop', 'karan.b@gmail.com': 'qrstuvwxyzabcdef', 'riya.new@gmail.com': 'mnopqrstuvwxyzab' };
const ALL_SECRETS = [...Object.values(PASSWORDS), 'zyxwvutsrqponmlk', TEST_KEY];
const smtpLogin = {}; // address → 'ok' | 'auth' | 'network'
const imapLoginMode = {}; // address → 'ok' | 'auth'
const transports = []; // { user, sent: [] }
const sendFail = {}; // address → error to throw on the next sendMail
const authError = () => Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted SERVER-SECRET-TEXT'), { code: 'EAUTH', responseCode: 535, response: '535-5.7.8 Username and Password not accepted' });
ma.__setMailAccountDeps({
  fallbackAllowed: async () => true, // C (no Gmail) may use SMTP_USER here — the owner-only rule is in google.test.mjs
  createTransport: ({ user, pass: pw }) => {
    const t = {
      user,
      pass: pw,
      sent: [],
      verify: async () => {
        const mode = smtpLogin[user] || (PASSWORDS[user] === pw ? 'ok' : 'auth');
        if (mode === 'auth') throw authError();
        if (mode === 'network') throw Object.assign(new Error('getaddrinfo ENOTFOUND smtp.gmail.com'), { code: 'EDNS' });
        return true;
      },
      sendMail: async (m) => {
        const e = sendFail[user];
        if (e) {
          delete sendFail[user];
          throw e;
        }
        t.sent.push(m);
        return { messageId: m.messageId, accepted: [m.to] };
      },
      close: () => {},
    };
    transports.push(t);
    return t;
  },
  imapLogin: async ({ user, pass: pw }) => {
    if ((imapLoginMode[user] || 'ok') === 'auth' || PASSWORDS[user] !== pw) {
      throw Object.assign(new Error('Invalid credentials (Failure) SERVER-SECRET-TEXT'), { authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' });
    }
  },
});
// SMTP_USER (backend/.env) — the fallback account + password-reset emails
const envSent = [];
mailer.__setMailTransport({
  sendMail: async (m) => {
    envSent.push(m);
    return { messageId: m.messageId || '<reset@x>', accepted: [m.to] };
  },
  verify: async () => true,
});
sw.__setSendDeps({ now: () => clock, verify: async () => ({ ok: true }), log: (l) => printed.push(l), kick: () => {} });

// fake IMAP: one mailbox per Gmail address
const inboxes = {}; // address → [{ uid, source }]
const imapLogins = []; // { user, passOk }
const mailbox = (msgs) => ({
  mailboxes: async () => [{ path: 'INBOX', name: 'INBOX' }],
  open: async () => ({ uidValidity: '7', uidNext: msgs.length + 1, exists: msgs.length, readOnly: true }),
  uidsSince: async () => msgs.map((m) => m.uid),
  uidsAfter: async (last) => msgs.filter((m) => m.uid > last).map((m) => m.uid),
  headers: async (uids) => msgs.filter((m) => uids.includes(m.uid)).map((m) => ({ uid: m.uid, internalDate: new Date(clock), headers: m.source.split('\r\n\r\n')[0] })),
  source: async (uid) => Buffer.from(msgs.find((m) => m.uid === uid).source),
  close: async () => {},
});
const imapAuthFail = new Set();
rw.__setReplyDeps({
  connect: async ({ user, pass: pw }) => {
    imapLogins.push({ user, passOk: user === env.SMTP.user ? pw === env.SMTP.pass : PASSWORDS[user] === pw });
    if (imapAuthFail.has(user)) throw Object.assign(new Error('Invalid credentials SERVER-SECRET-TEXT'), { authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' });
    return mailbox(inboxes[user] || []);
  },
  now: () => clock,
  log: (l) => printed.push(l),
  aiEnabled: () => false,
});
const rfc = ({ from, to, subject, messageId, inReplyTo, body }) =>
  [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date(clock).toUTCString()}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');

// ---------------------------------------------------------------- helpers
const resumeName = 'resume.pdf';
fs.writeFileSync(path.join(UPLOADS, resumeName), '%PDF-1.4\n%%EOF\n');
const mkUser = async (name, extra = {}) => {
  const _id = new mongoose.Types.ObjectId();
  await Profile.create({
    user: _id,
    fullName: name,
    senderEmail: `${name.split(' ')[0].toLowerCase()}@example.com`,
    dailyLimit: 400,
    gapMinutes: 3,
    resume: { originalName: `${name}.pdf`, fileName: resumeName, size: 15, uploadedAt: new Date() },
    ...extra,
  });
  return { _id, name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, profileCompleted: true, save: async () => {} };
};
let order = 0;
const mkJob = (user, company, extra = {}) =>
  Job.create({
    user,
    company,
    companyKey: company.toLowerCase().replace(/\W/g, ''),
    email: `careers@${company.toLowerCase().replace(/\W/g, '')}.com`,
    role: 'Backend Developer',
    status: 'drafted',
    subject: 'Application for Backend Developer',
    body: `Hi ${company} Hiring Team,\n\nHello.`,
    order: ++order,
    ...extra,
  });
async function call(fn, user, { id, body } = {}) {
  const out = { status: 200, body: null };
  const res = {
    status(c) {
      out.status = c;
      return res;
    },
    json(b) {
      out.body = b;
      return res;
    },
  };
  try {
    await fn({ params: { id: id === undefined ? undefined : String(id) }, user, body: body ?? {}, query: {} }, res);
  } catch (e) {
    out.status = e.status || 500;
    out.body = { message: e.message, details: e.details };
  }
  return out;
}
const noSecret = (text) => !ALL_SECRETS.some((s) => String(text).includes(s));
const tick = async () => {
  await sw.tick();
  clock += 1000;
};

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
origLog(`(${mongoose.connection.name} dropped before the run)`);
await Promise.all([Job.init(), Profile.init(), Thread.init(), Message.init(), ImapState.init(), SendQueue.init()]);
sw.__resetSendWorker({ smtpOk: true });

// ================================================================ 1. encryption
origLog('\n── AES-256-GCM (utils/secretBox.js)');
{
  const key = box.parseEncKey(TEST_KEY);
  const hex = crypto.randomBytes(32).toString('hex');
  check(key?.length === 32 && box.parseEncKey(hex)?.length === 32 && box.parseEncKey('short') === null && box.parseEncKey('') === null, 'SMTP_ENC_KEY: 32 bytes as base64 or hex; anything else is rejected');
  check(box.encKeyStatus(TEST_KEY) === 'set' && box.encKeyStatus('') === 'missing' && box.encKeyStatus('not-a-key') === 'invalid', "key status: 'set' / 'missing' / 'invalid'");
  const secret = 'abcdefghijklmnop';
  const a = box.encryptSecret(secret, key, 'gmail:u1');
  const b = box.encryptSecret(secret, key, 'gmail:u1');
  check(a.iv && a.tag && a.data && a.v === 1 && Buffer.from(a.iv, 'base64').length === 12 && Buffer.from(a.tag, 'base64').length === 16, 'stored as { v, iv (12 bytes), authTag (16 bytes), data }');
  check(!JSON.stringify(a).includes(secret) && a.data !== b.data && a.iv !== b.iv, 'the encrypted form never contains the password, and a new iv every time');
  check(box.decryptSecret(a, key, 'gmail:u1') === secret, 'round trip: decrypt(encrypt(x)) = x');
  const wrong = (() => {
    try {
      box.decryptSecret(a, crypto.randomBytes(32), 'gmail:u1');
      return null;
    } catch (e) {
      return e;
    }
  })();
  check(wrong instanceof box.SecretBoxError && wrong.message === box.DECRYPT_FAILED_MESSAGE && /connect your Gmail again/.test(wrong.message) && noSecret(wrong.message), 'wrong key → a clear error ("…SMTP_ENC_KEY changed? — connect your Gmail again"), no secret in it');
  const otherUser = (() => {
    try {
      return box.decryptSecret(a, key, 'gmail:u2');
    } catch (e) {
      return e;
    }
  })();
  check(otherUser instanceof box.SecretBoxError, "another user's id (AAD) → does not decrypt");
  const tampered = { ...a, data: Buffer.from(Buffer.from(a.data, 'base64').map((x, i) => (i === 0 ? x ^ 1 : x))).toString('base64') };
  check((() => {
    try {
      box.decryptSecret(tampered, key, 'gmail:u1');
      return false;
    } catch (e) {
      return e instanceof box.SecretBoxError;
    }
  })(), 'changed data → authTag check fails');
  check((() => {
    try {
      box.encryptSecret(secret, null);
      return false;
    } catch (e) {
      return e.message.includes('npm run gen-key --prefix backend');
    }
  })(), 'no key → "Run npm run gen-key --prefix backend first"');
}

// ================================================================ 2. npm run gen-key + check-env
origLog('\n── npm run gen-key');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-genkey-'));
  const envPath = path.join(dir, '.env');
  const original = 'PORT=5001\nMONGO_URI=mongodb://127.0.0.1:27017/app\nSMTP_ENC_KEY=\nGROQ_API_KEY=gsk_keepme\n';
  fs.writeFileSync(envPath, original, { mode: 0o600 });
  const cleanEnv = { PATH: process.env.PATH, HOME: process.env.HOME, GEN_KEY_ENV_PATH: envPath };
  const run = () => spawnSync('node', ['scripts/gen-key.mjs'], { cwd: BACKEND, encoding: 'utf8', env: cleanEnv });
  const r1 = run();
  const after = fs.readFileSync(envPath, 'utf8');
  const key = /^SMTP_ENC_KEY=(.+)$/m.exec(after)?.[1] || '';
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('.env.bak-'));
  check(r1.status === 0 && box.encKeyStatus(key) === 'set', 'gen-key: writes a valid 32-byte key', r1.stdout.split('\n')[0]);
  check(!`${r1.stdout}${r1.stderr}`.includes(key) && /value is not shown/.test(r1.stdout), 'the key is never printed');
  check(after.split('\n')[2].startsWith('SMTP_ENC_KEY=') && after.split('\n').filter((l, i) => i !== 2).join('\n') === original.split('\n').filter((l, i) => i !== 2).join('\n'), 'the empty SMTP_ENC_KEY= line is filled in place; every other line is unchanged');
  check(backups.length === 1 && fs.readFileSync(path.join(dir, backups[0]), 'utf8') === original, 'backup of the old .env made first');
  check((fs.statSync(envPath).mode & 0o777) === 0o600 && (fs.statSync(path.join(dir, backups[0])).mode & 0o777) === 0o600, '.env and the backup are mode 600');
  const r2 = run();
  check(r2.status === 0 && /already set in backend\/\.env — nothing changed/.test(r2.stdout) && fs.readFileSync(envPath, 'utf8') === after, 'run again: "already set — nothing changed", file identical');
  check(fs.readdirSync(dir).filter((f) => f.startsWith('.env.bak-')).length === 1, '… and no new backup');

  fs.writeFileSync(envPath, 'PORT=5001\n', { mode: 0o600 });
  const r3 = run();
  const appended = fs.readFileSync(envPath, 'utf8');
  check(r3.status === 0 && /^# Encrypts the Gmail App Passwords/m.test(appended) && /\nSMTP_ENC_KEY=\S+\n$/.test(appended), 'no SMTP_ENC_KEY line → appended at the end under a comment');
  fs.writeFileSync(envPath, 'SMTP_ENC_KEY=oops\n', { mode: 0o600 });
  const r4 = run();
  check(r4.status === 1 && /not a valid key/.test(r4.stderr) && fs.readFileSync(envPath, 'utf8') === 'SMTP_ENC_KEY=oops\n', 'an invalid existing value → nothing changed, says what to do');
  fs.rmSync(envPath);
  const r5 = run();
  check(r5.status === 1 && /not found/.test(r5.stderr), 'no backend/.env → clear error, nothing created');

  // check-env: status only
  fs.writeFileSync(envPath, `GROQ_API_KEY=gsk_x\nTAVILY_API_KEY=tvly-x\nSMTP_ENC_KEY=${TEST_KEY}\n`);
  const ce = spawnSync('node', ['scripts/check-env.mjs'], { cwd: BACKEND, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, CHECK_ENV_BACKEND_DIR: dir } });
  const line = ce.stdout.split('\n').find((l) => l.trim().startsWith('SMTP_ENC_KEY:')) || '';
  check(/will load ✓/.test(line) && /Gmail can be connected in Profile/.test(line) && !ce.stdout.includes(TEST_KEY), 'check-env: "SMTP_ENC_KEY: will load ✓" — never the value', line.trim());
  fs.writeFileSync(envPath, 'GROQ_API_KEY=gsk_x\nTAVILY_API_KEY=tvly-x\n');
  const ce2 = spawnSync('node', ['scripts/check-env.mjs'], { cwd: BACKEND, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, CHECK_ENV_BACKEND_DIR: dir } });
  check(/SMTP_ENC_KEY:\s+✗ won't load — no SMTP_ENC_KEY line .* npm run gen-key --prefix backend/.test(ce2.stdout), 'check-env: missing → "Run: npm run gen-key --prefix backend"');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ================================================================ 3. Profile → Sending Gmail
origLog('\n── Profile: Connect & test');
const A = await mkUser('Riya Sharma');
const B = await mkUser('Karan Mehta');
const C = await mkUser('Chetan Rao'); // never connects → SMTP_USER
{
  const g0 = (await call(profileCtl.getProfile, A)).body.profile.gmail;
  check(!g0.connected && g0.keyReady && g0.email === '', 'not connected yet; SMTP_ENC_KEY ready');

  const bad = await call(profileCtl.connectGmail, A, { body: { email: 'not-an-email', appPassword: 'short' } });
  check(bad.status === 400 && bad.body.details.email && /16 letters/.test(bad.body.details.appPassword), 'bad address / not 16 characters → 400 with field errors');

  const ok = await call(profileCtl.connectGmail, A, { body: { email: ' Riya.A@Gmail.com ', appPassword: 'abcd efgh ijkl mnop' } });
  const g = ok.body.profile?.gmail;
  check(ok.status === 200 && g.connected && g.email === 'r***@gmail.com' && g.status === 'connected', 'Connect & test → "Connected ✓ r***@gmail.com"');
  const used = transports.filter((t) => t.user === 'riya.a@gmail.com');
  check(used.length === 1 && used[0].pass === PASSWORDS['riya.a@gmail.com'], 'App Password spaces stripped; SMTP login checked with verify() — nothing sent', `${used[0]?.sent.length} sent`);
  check(used[0].sent.length === 0 && envSent.length === 0, 'no email sent by the check');
  check(ok.body.profile.senderEmail === 'riya.a@gmail.com', 'the connected Gmail becomes the Profile sender (signature) address');
  const raw = await Profile.collection.findOne({ user: A._id });
  check(raw.gmail.passEnc?.data && raw.gmail.passEnc.iv && raw.gmail.passEnc.tag && !JSON.stringify(raw).includes(PASSWORDS['riya.a@gmail.com']), 'DB: only the encrypted form (iv + authTag + data), never the password');
  const json = JSON.stringify(ok.body);
  check(noSecret(json) && !json.includes(raw.gmail.passEnc.data) && !json.includes(raw.gmail.passEnc.iv) && !/passEnc/.test(json), 'API response: no password, no encrypted value');
  const doc = await Profile.findOne({ user: A._id });
  check(doc.gmail.passEnc === undefined && !JSON.stringify(doc).includes(raw.gmail.passEnc.data) && !JSON.stringify(doc.toPublic()).includes(raw.gmail.passEnc.data), 'a normal Profile query never loads it (select: false); toJSON / toPublic leave it out');
  const withPass = await Profile.findOne({ user: A._id }).select('+gmail.passEnc');
  check(!JSON.stringify(withPass).includes(raw.gmail.passEnc.data), '… even a document that loaded it: res.json() drops it (toJSON)');
  const prof = (await call(profileCtl.getProfile, A)).body;
  check(noSecret(JSON.stringify(prof)) && !JSON.stringify(prof).includes(raw.gmail.passEnc.data), 'GET /profile: no password / encrypted value');

  // the sender address follows the Gmail
  const save = await call(profileCtl.saveProfile, A, { body: { senderEmail: 'someone.else@example.com', fullName: 'Riya Sharma' } });
  check(save.status === 200 && save.body.profile.senderEmail === 'riya.a@gmail.com', 'while connected, Profile save keeps senderEmail = the Gmail');

  // failures: nothing is saved, the message says what to do
  smtpLogin['karan.b@gmail.com'] = 'auth';
  const f535 = await call(profileCtl.connectGmail, B, { body: { email: 'karan.b@gmail.com', appPassword: 'qrst uvwx yzab cdef' } });
  check(
    f535.status === 400 && f535.body.message === 'App Password is wrong or was deleted — create a new one (Google Account → Security → 2-Step Verification → App passwords)' && f535.body.details.code === 'GMAIL_AUTH',
    '535 / EAUTH → "App Password is wrong or was deleted — create a new one (… App passwords)"',
  );
  check(!(await Profile.collection.findOne({ user: B._id })).gmail?.address && !/SERVER-SECRET-TEXT/.test(JSON.stringify(f535.body)), "… nothing saved, and Gmail's own text is never passed on");
  smtpLogin['karan.b@gmail.com'] = 'network';
  const fnet = await call(profileCtl.connectGmail, B, { body: { email: 'karan.b@gmail.com', appPassword: 'qrstuvwxyzabcdef' } });
  check(fnet.status === 502 && fnet.body.message === "Couldn't reach Gmail — check your internet connection", 'network error → "Couldn\'t reach Gmail — check your internet connection"');
  delete smtpLogin['karan.b@gmail.com'];
  imapLoginMode['karan.b@gmail.com'] = 'auth';
  const fimap = await call(profileCtl.connectGmail, B, { body: { email: 'karan.b@gmail.com', appPassword: 'qrstuvwxyzabcdef' } });
  check(fimap.status === 400 && fimap.body.details.code === 'GMAIL_AUTH', 'SMTP ok but the IMAP login (imap.gmail.com:993) fails → not connected');
  delete imapLoginMode['karan.b@gmail.com'];
  const okB = await call(profileCtl.connectGmail, B, { body: { email: 'karan.b@gmail.com', appPassword: 'qrstuvwxyzabcdef' } });
  check(okB.status === 200 && okB.body.profile.gmail.email === 'k***@gmail.com', 'B connects their own Gmail');

  // a missing key: the server runs, Connect is refused with the command to run
  const saved = process.env.SMTP_ENC_KEY;
  delete process.env.SMTP_ENC_KEY;
  const noKey = await call(profileCtl.connectGmail, C, { body: { email: 'chetan@gmail.com', appPassword: 'zyxwvutsrqponmlk' } });
  const gNoKey = (await call(profileCtl.getProfile, C)).body.profile.gmail;
  process.env.SMTP_ENC_KEY = saved;
  check(noKey.status === 503 && /npm run gen-key --prefix backend/.test(noKey.body.message) && !gNoKey.keyReady && gNoKey.keyStatus === 'missing', 'SMTP_ENC_KEY missing → Connect refused: "Run npm run gen-key --prefix backend first"; profile says keyReady: false');

  // too many tries in a row → wait (Gmail locks accounts after many failed logins)
  const T = await mkUser('Tina Throttle');
  for (let i = 0; i < 5; i++) await call(profileCtl.connectGmail, T, { body: { email: 'tina@gmail.com', appPassword: 'aaaabbbbccccdddd' } });
  check((await call(profileCtl.connectGmail, T, { body: { email: 'tina@gmail.com', appPassword: 'aaaabbbbccccdddd' } })).status === 429, '6th try within 10 min → 429 "Too many tries"');
}

// ================================================================ 4. sending: each user from their own Gmail
origLog('\n── Sending: per-user Gmail');
{
  const a1 = await mkJob(A._id, 'Acme');
  const b1 = await mkJob(B._id, 'Beta');
  const c1 = await mkJob(C._id, 'Gamma');
  for (const u of [A, B, C]) await sw.startSending(u._id);
  await tick();
  const sentA = transports.filter((t) => t.user === 'riya.a@gmail.com').flatMap((t) => t.sent);
  const sentB = transports.filter((t) => t.user === 'karan.b@gmail.com').flatMap((t) => t.sent);
  check(sentA.length === 1 && sentA[0].from.address === 'riya.a@gmail.com' && sentA[0].from.name === 'Riya Sharma', "A's email: From \"Riya Sharma\" <riya.a@gmail.com>, through A's own login");
  check(sentB.length === 1 && sentB[0].from.address === 'karan.b@gmail.com', "B's email: from B's own Gmail — two users, two accounts");
  check(envSent.length === 1 && envSent[0].from.address === 'sender.account@gmail.com', 'C (no Gmail connected) → SMTP_USER, the old way');
  check(/@gmail\.com>$/.test(sentA[0].messageId) && (await Job.findById(a1._id).lean()).messageId === sentA[0].messageId, 'Message-ID domain from the connected Gmail, stored for reply matching');
  check((await Job.findById(a1._id).lean()).sentFrom === 'riya.a@gmail.com' && (await Job.findById(c1._id).lean()).sentFrom === 'sender.account@gmail.com', 'each sent row remembers which account it went from');
  void b1;

  const qa = await sw.getQueueStatus(A._id);
  const qc = await sw.getQueueStatus(C._id);
  check(qa.from === 'r***@gmail.com' && qa.fromSource === 'profile' && qa.senderWarning === null, 'queue status A: "From: r***@gmail.com", no warning');
  check(qc.fromSource === 'env' && qc.senderWarning === 'Emails will go from s***@gmail.com for now — connect your Gmail in Profile', 'queue status C: "Emails will go from s***@gmail.com for now — connect your Gmail in Profile"');
  await mkJob(C._id, 'Gamma Two');
  check((await sw.previewSend(C._id)).warnings.includes(qc.senderWarning) && !(await sw.previewSend(A._id)).warnings.some((w) => /Emails will go from/.test(w)), 'send dialog shows that warning only to users without their own Gmail');

  // 535 for A only: A pauses, B keeps sending
  const a2 = await mkJob(A._id, 'Acme Two');
  const b2 = await mkJob(B._id, 'Beta Two');
  await sw.startSending(A._id);
  await sw.startSending(B._id);
  sendFail['riya.a@gmail.com'] = authError();
  clock += 4 * MIN;
  await tick();
  const qa2 = await sw.getQueueStatus(A._id);
  check((await Job.findById(a2._id).lean()).status === 'queued' && qa2.paused && qa2.pausedReason === 'smtp_auth', "535 while sending A's email → only A's queue pauses (smtp_auth), the row waits");
  check((await Profile.findOne({ user: A._id }).lean()).gmail.status === 'auth_failed' && qa2.sendingEnabled === false && qa2.smtpMessage === 'Gmail login failed — connect your Gmail again in Profile', 'A: "Gmail login failed — connect your Gmail again in Profile"');
  check((await Job.findById(b2._id).lean()).status === 'sent' && !(await sw.getQueueStatus(B._id)).paused, 'B is not affected: sent');
  check(!(await Job.findById(a2._id).lean()).sentAt && !envSent.some((m) => m.subject.includes('acmetwo')), "A's row did NOT fall back to SMTP_USER (wrong account)");
  const resumeA = await sw.resumeQueue(A._id).catch((e) => e);
  check(resumeA.status === 409 && resumeA.message === 'Gmail login failed — connect your Gmail again in Profile', 'Resume before reconnecting → 409 with the same message');
  check((await sw.startSending(A._id).catch((e) => e)).status === 503, '"Send all drafts" for A → 503 until reconnected');

  // reconnect (Change password) → a fresh transport
  const before = transports.length;
  const re = await call(profileCtl.connectGmail, A, { body: { appPassword: PASSWORDS['riya.a@gmail.com'] } });
  check(re.status === 200 && re.body.profile.gmail.status === 'connected' && re.body.profile.gmail.email === 'r***@gmail.com', 'Change password (address kept) → connected again');
  await sw.resumeQueue(A._id);
  clock += 4 * MIN;
  await tick();
  check((await Job.findById(a2._id).lean()).status === 'sent' && transports.length > before + 1, 'Resume → sent through a new transport (cache reset)');
}

// ================================================================ 5. replies: each user's own inbox
origLog('\n── Replies: IMAP per user');
{
  const aJob = await Job.findOne({ user: A._id, company: 'Acme' }).lean();
  const cJob = await Job.findOne({ user: C._id, company: 'Gamma' }).lean();
  inboxes['riya.a@gmail.com'] = [
    { uid: 1, source: rfc({ from: 'HR <hr@acme.com>', to: 'riya.a@gmail.com', subject: 'Re: Application', messageId: '<r1@acme.com>', inReplyTo: aJob.messageId, body: 'Can we talk on Monday?' }) },
    { uid: 2, source: rfc({ from: 'Friend <friend@example.com>', to: 'riya.a@gmail.com', subject: 'Dinner', messageId: '<x@example.com>', body: 'PRIVATE' }) },
  ];
  inboxes['sender.account@gmail.com'] = [
    { uid: 5, source: rfc({ from: 'Jobs <jobs@gamma.com>', to: 'sender.account@gmail.com', subject: 'Re: Application', messageId: '<g1@gamma.com>', inReplyTo: cJob.messageId, body: 'Please share your CTC.' }) },
  ];
  imapLogins.length = 0;
  const r = await rw.checkOnce();
  const users = imapLogins.map((l) => l.user).sort();
  check(users.join() === 'karan.b@gmail.com,riya.a@gmail.com,sender.account@gmail.com' && imapLogins.every((l) => l.passOk), "each connected Gmail is read with its OWN login (decrypted in memory); C's replies from the SMTP_USER inbox");
  const tA = await Thread.findOne({ job: aJob._id }).lean();
  const tC = await Thread.findOne({ job: cJob._id }).lean();
  check(tA && String(tA.user) === String(A._id) && tC && String(tC.user) === String(C._id) && r.stored === 2, "A's reply stored for A, C's for C");
  check((await Message.countDocuments({ text: /PRIVATE/ })) === 0, 'mail that is not a reply to us is ignored (not stored)');
  const states = await ImapState.find().lean();
  const key = (s) => `${s.user ? String(s.user) : 'shared'}|${s.account}|${s.mailbox}`;
  check(
    states.some((s) => key(s) === `${A._id}|riya.a@gmail.com|INBOX`) && states.some((s) => key(s) === 'shared|sender.account@gmail.com|INBOX'),
    'IMAP cursor per user + account (the shared SMTP_USER inbox: user = null)',
    states.map(key).join(' · '),
  );
  const orig = await Message.findOne({ thread: tA._id, kind: 'original' }).lean();
  check(orig.from === 'riya.a@gmail.com', "the thread's first message (my application) shows the account it went from");

  // reply from the app → the same connected Gmail, with threading headers
  const before = transports.flatMap((t) => (t.user === 'riya.a@gmail.com' ? t.sent : [])).length;
  const sent = await call(repliesCtl.sendReply, A, { id: tA._id, body: { body: 'Monday 11 AM works for me.' } });
  const viaA = transports.filter((t) => t.user === 'riya.a@gmail.com').flatMap((t) => t.sent);
  const m = viaA.at(-1);
  check(sent.status === 201 && viaA.length === before + 1 && m.from.address === 'riya.a@gmail.com', 'my reply goes out through A\'s Gmail (From = riya.a@gmail.com)');
  check(m.inReplyTo === '<r1@acme.com>' && m.references.includes(aJob.messageId) && m.references.includes('<r1@acme.com>') && /^Re: /.test(m.subject), 'threading headers: In-Reply-To + References');
  check((await Message.findOne({ thread: tA._id, kind: 'reply' }).lean()).from === 'riya.a@gmail.com', 'stored with from = the connected Gmail');
  const st = await call(repliesCtl.status, A);
  check(st.body.account === 'r***@gmail.com' && st.body.accountSource === 'profile' && (await call(repliesCtl.status, C)).body.accountSource === 'env', 'Replies status: which inbox is read (masked)');

  // a new account → its own cursor
  PASSWORDS['riya.new@gmail.com'] = 'mnopqrstuvwxyzab';
  await call(profileCtl.connectGmail, A, { body: { email: 'riya.new@gmail.com', appPassword: 'mnop qrst uvwx yzab' } });
  await mkJob(A._id, 'Newco', { status: 'sent', sentMode: 'test', sentAt: new Date(clock), messageId: '<n1@gmail.com>', sentFrom: 'riya.new@gmail.com' });
  inboxes['riya.new@gmail.com'] = [];
  await rw.checkOnce();
  const states2 = await ImapState.find({ user: A._id }).lean();
  check(states2.some((s) => s.account === 'riya.new@gmail.com') && states2.some((s) => s.account === 'riya.a@gmail.com'), 'account changed → the new account gets its own cursor (the old one is kept apart)');

  // B's password stops working for IMAP → B must reconnect; A and SMTP_USER still read
  imapAuthFail.add('karan.b@gmail.com');
  imapLogins.length = 0;
  const r2 = await rw.checkOnce();
  check(r2.failed.some((f) => f.key === String(B._id)) && imapLogins.some((l) => l.user === 'riya.new@gmail.com') && imapLogins.some((l) => l.user === 'sender.account@gmail.com'), "B's IMAP login fails → only B's inbox fails, the others are read");
  check((await Profile.findOne({ user: B._id }).lean()).gmail.status === 'auth_failed' && rw.getReplyStatus(B._id).error === 'login failed (AUTHENTICATIONFAILED)', 'B: marked "connect your Gmail again"; status shows the code only');
  imapLogins.length = 0;
  await rw.checkOnce();
  check(!imapLogins.some((l) => l.user === 'karan.b@gmail.com'), "a failed Gmail isn't tried again until it is reconnected (Gmail would lock it)");

  // someone connects the SAME Gmail that SMTP_USER is → that inbox is read once per check, not twice
  const S = await mkUser('Sam Same');
  PASSWORDS['sender.account@gmail.com'] = 'samesamesamesame';
  await call(profileCtl.connectGmail, S, { body: { email: 'sender.account@gmail.com', appPassword: 'samesamesamesame' } });
  await mkJob(S._id, 'Samco', { status: 'sent', sentMode: 'test', sentAt: new Date(clock), messageId: '<s1@gmail.com>', sentFrom: 'sender.account@gmail.com' });
  imapLogins.length = 0;
  await rw.checkOnce();
  check(imapLogins.filter((l) => l.user === 'sender.account@gmail.com').length === 1, 'own Gmail = the SMTP_USER inbox → one login per check (the shared scan covers it)');
  delete PASSWORDS['sender.account@gmail.com'];
}

// ================================================================ 6. disconnect, password reset, migration
origLog('\n── Disconnect · password reset · migration');
{
  const d = await call(profileCtl.disconnectGmail, B);
  const qb = await sw.getQueueStatus(B._id);
  check(d.status === 200 && !d.body.profile.gmail.connected && !(await Profile.collection.findOne({ user: B._id })).gmail, 'Disconnect → address + encrypted password removed');
  check(qb.fromSource === 'env' && /connect your Gmail in Profile/.test(qb.senderWarning), '… emails go from SMTP_USER again, with the warning');

  envSent.length = 0;
  await mailer.sendPasswordResetEmail({ to: 'riya.a@gmail.com', name: 'Riya', link: 'http://localhost:5173/reset?t=x' });
  check(envSent.length === 1 && envSent[0].from === env.SMTP.from, 'forgot-password emails still go from SMTP_USER (backend/.env), unchanged');

  await ImapState.collection.drop().catch(() => {});
  await ImapState.collection.createIndex({ account: 1, mailbox: 1 }, { unique: true }); // the old index
  await ImapState.collection.insertOne({ account: 'sender.account@gmail.com', mailbox: 'INBOX', lastUid: 9 });
  await Profile.collection.updateOne({ user: C._id }, { $set: { replyToProfileEmail: true } });
  const m1 = await migrateMail();
  const names = (await ImapState.collection.indexes()).map((i) => i.name);
  check(m1.droppedImapIndex && names.includes('user_account_mailbox') && m1.profilesCleaned === 1, 'migration: old { account, mailbox } index dropped, per-user index made, Reply-To option removed');
  check((await ImapState.findOne({ user: null, account: 'sender.account@gmail.com', mailbox: 'INBOX' }).lean())?.lastUid === 9, 'the old SMTP_USER cursor keeps working (user = null)');
  const m2 = await migrateMail();
  check(!m2.droppedImapIndex && m2.profilesCleaned === 0, 'running it again changes nothing');
}

// ================================================================ 7. nothing secret was ever printed
{
  const all = printed.join('\n');
  const encs = (await Profile.collection.find({}).toArray()).flatMap((p) => (p.gmail?.passEnc ? [p.gmail.passEnc.data, p.gmail.passEnc.iv] : []));
  check(printed.length > 5 && noSecret(all) && !encs.some((e) => all.includes(e)) && !/SERVER-SECRET-TEXT/.test(all), 'logs: no App Password, no SMTP_ENC_KEY, no encrypted value, no Gmail server text', `${printed.length} lines checked`);
  check(printed.filter((l) => l.startsWith('[gmail]')).every((l) => !/[a-z0-9.]+@gmail\.com/.test(l.replace(/\b\w\*\*\*@/g, ''))), 'logs: Gmail addresses masked (r***@gmail.com)');
}

rw.__resetReplyWorker();
sw.__resetSendWorker();
ma.__resetAccounts();
await mongoose.connection.db.dropDatabase();
await mongoose.disconnect();
fs.rmSync(UPLOADS, { recursive: true, force: true });
origLog(`(test DB dropped after the run)\n\n${pass}/${pass + fail} passed (0 real Gmail / Groq / Tavily calls)`);
process.exit(fail ? 1 : 0);
