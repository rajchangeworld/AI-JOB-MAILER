// Send queue: emailMessage.js + sendWorker.js with a FAKE SMTP transport and a FAKE clock. 0 real emails.
// Throwaway local DB (dropped before and after) and a temp upload dir.   node test/send.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-send-test-'));
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_send_test';
process.env.UPLOAD_DIR = UPLOADS;
process.env.SEND_MODE = 'test';
process.env.SEND_TEST_TO = 'inbox.owner@example.com';
process.env.SMTP_USER = 'sender.account@gmail.com';
process.env.SMTP_PASS = 'fake-app-password';
delete process.env.SEND_GAP_SECONDS_OVERRIDE;

const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
const msg = await import(`${SRC}/services/emailMessage.js`);
const sw = await import(`${SRC}/services/sendWorker.js`);
const jobsCtl = await import(`${SRC}/controllers/jobs.controller.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { SendQueue } = await import(`${SRC}/models/SendQueue.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const MIN = 60_000;

// ---------------------------------------------------------------- fakes
let clock = Date.parse('2026-11-21T10:00:00Z');
const sent = []; // messages the fake SMTP accepted
const logs = [];
let failNext = []; // errors to throw on the next sends
let verifyOk = true;
sw.__setSendDeps({
  now: () => clock,
  send: async (m) => {
    const e = failNext.shift();
    if (e) throw e;
    sent.push({ ...m, at: clock });
    return { messageId: m.messageId, accepted: [m.to], rejected: [] };
  },
  verify: async () => (verifyOk ? { ok: true } : { ok: false, reason: 'auth', message: 'bad login' }),
  log: (l) => logs.push(l),
  kick: () => {}, // ticks are driven by the test
});
const smtpError = (code, responseCode, response) => Object.assign(new Error(response), { code, responseCode, response });

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`(${mongoose.connection.name} dropped before the run)\n`);
await Job.init();
await SendQueue.init();

const resumeName = 'u1-resume.pdf';
fs.writeFileSync(path.join(UPLOADS, resumeName), '%PDF-1.4\n%%EOF\n');
const mkUser = async (extra = {}) => {
  const user = new mongoose.Types.ObjectId();
  await Profile.create({
    user,
    fullName: 'Aarav Mehta',
    senderEmail: 'aarav.personal@example.com',
    dailyLimit: 400,
    gapMinutes: 3,
    resume: { originalName: 'Aarav_Mehta_Resume.pdf', fileName: resumeName, size: 15, uploadedAt: new Date() },
    ...extra,
  });
  return user;
};
let order = 0;
const mkJob = (user, company, extra = {}) =>
  Job.create({
    user,
    company,
    companyKey: company.toLowerCase().replace(/\W/g, ''),
    email: `careers@${company.toLowerCase().replace(/\W/g, '')}.com`,
    role: 'backend',
    status: 'drafted',
    subject: `Application for Backend Developer – Aarav Mehta`,
    body: `Hi ${company} Hiring Team,\n\nPortfolio: https://aaravmehta.dev\nGitHub: github.com/aaravmehta.\n<script>x</script>`,
    order: ++order,
    ...extra,
  });
const st = async (id) => (await Job.findById(id).lean()).status;
const reset = async () => {
  await Job.deleteMany({});
  await SendQueue.deleteMany({});
  sent.length = 0;
  logs.length = 0;
  failNext = [];
  verifyOk = true;
  sw.__resetSendWorker({ smtpOk: true });
};

console.log('── message');
{
  const profile = { fullName: 'Aarav Mehta', senderEmail: 'aarav.personal@example.com', resume: { originalName: 'Aarav_Mehta_Resume.pdf', fileName: resumeName } };
  const job = { company: 'Acme', email: 'careers@acme.com', subject: 'Application for Backend Developer – Aarav Mehta', body: 'Hi Acme,\nSee https://aaravmehta.dev and github.com/aaravmehta.\n<b>no</b> & "quotes"' };
  const t = msg.buildMessage({ job, profile, mode: 'test' });
  check(t.to === 'inbox.owner@example.com' && t.subject === '[TEST → careers@acme.com] Application for Backend Developer – Aarav Mehta', 'TEST: To = SEND_TEST_TO, subject "[TEST → <real recipient>] …"');
  check(t.from.name === 'Aarav Mehta' && t.from.address === 'sender.account@gmail.com' && !('replyTo' in t), 'From "<fullName>" <SMTP_USER>; DEFAULT: no Reply-To even though senderEmail differs (replies → SMTP_USER)');
  const opt = msg.buildMessage({ job, profile: { ...profile, replyToProfileEmail: true }, mode: 'test' });
  check(opt.replyTo === 'aarav.personal@example.com', 'opt-in (replyToProfileEmail) → Reply-To = senderEmail');
  const same = msg.buildMessage({ job, profile: { ...profile, senderEmail: 'Sender.Account@gmail.com', replyToProfileEmail: true }, mode: 'test' });
  check(!('replyTo' in same), 'opt-in but senderEmail = SMTP_USER → still no Reply-To');
  const parse = (await import(`${SRC}/utils/validate.js`)).parseProfileBody;
  check(parse({ replyToProfileEmail: 'true' }).updates.replyToProfileEmail === true && parse({ replyToProfileEmail: 'false' }).updates.replyToProfileEmail === false && parse({ replyToProfileEmail: 'maybe' }).errors.replyToProfileEmail, 'profile field replyToProfileEmail: "true"/"false" parsed, junk rejected');
  check(new Profile({ user: new mongoose.Types.ObjectId() }).replyToProfileEmail === false, 'profile default: replyToProfileEmail = false');
  check(t.text === job.body, 'text = body as-is');
  check(t.html.includes('<a href="https://aaravmehta.dev">https://aaravmehta.dev</a>') && t.html.includes('<a href="https://github.com/aaravmehta">github.com/aaravmehta</a>.') && t.html.includes('&lt;b&gt;no&lt;/b&gt; &amp; &quot;quotes&quot;') && (t.html.match(/<br>/g) || []).length === 2, 'html: escaped, links clickable (trailing "." kept outside), newlines → <br>');
  check(!/<img|unsubscribe|track/i.test(t.html) && /font-family/.test(t.html), 'html: simple font, no images / tracking / unsubscribe');
  check(t.attachments[0].filename === 'Aarav_Mehta_Resume.pdf' && t.attachments[0].path === path.join(UPLOADS, resumeName), 'attachment = profile resume with its original name');
  check(/^<[0-9a-f-]{36}@gmail\.com>$/.test(t.messageId), 'messageId generated up front', t.messageId);
  const l = msg.buildMessage({ job, profile: { ...profile, senderEmail: 'SENDER.ACCOUNT@gmail.com' }, mode: 'live' });
  check(l.to === 'careers@acme.com' && l.subject === job.subject && !l.replyTo, 'LIVE: real To, subject unchanged, no Reply-To when senderEmail = SMTP_USER');
}

const tick = () => sw.tick();
console.log('\n── start + order + gap');
{
  await reset();
  const u = await mkUser();
  const a = await mkJob(u, 'Alpha');
  const b = await mkJob(u, 'Beta');
  const c = await mkJob(u, 'Gamma');
  const low = await mkJob(u, 'Lowco', { emailConfidence: 'low' });
  const pre = await sw.previewSend(u);
  check(pre.drafted === 4 && pre.willQueue === 3 && pre.lowConfidence === 1 && pre.mode === 'test' && pre.etaMinutes === 6, 'preview: 4 drafted, 3 will queue (low excluded), ETA (3-1)×3 = 6 min', JSON.stringify({ willQueue: pre.willQueue, eta: pre.etaMinutes }));
  check(pre.warnings.some((w) => w.startsWith('TEST mode — all emails go to i***@example.com')), 'preview warnings: TEST mode (masked)');
  check(pre.warnings.includes('Company replies will come to SMTP_USER (s***@gmail.com) — the app reads that inbox'), 'send dialog warning: senderEmail ≠ SMTP_USER → "Company replies will come to SMTP_USER (s***@gmail.com) — the app reads that inbox"');
  const qs = await sw.getQueueStatus(u);
  check(qs.senderMismatch === true && qs.replyTo === null, 'queue-status: senderMismatch true, replyTo null (default)');
  const r = await sw.startSending(u);
  check(r.queued === 3 && (await st(low._id)) === 'drafted', 'Send → 3 queued, low-confidence left as drafted');
  await tick();
  check(sent.length === 1 && sent[0].subject.includes('careers@alpha.com') && (await st(a._id)) === 'sent', 'first email goes immediately (top row first)');
  check(!('replyTo' in sent[0]), 'a real queued send carries no Reply-To by default');
  const A = await Job.findById(a._id).lean();
  check(A.sentMode === 'test' && A.messageId === sent[0].messageId && A.sentAt.getTime() === clock, 'sent: sentAt, sentMode test, messageId stored');
  clock += 2 * MIN;
  await tick();
  check(sent.length === 1, 'no second email before the 3-min gap');
  clock += 1 * MIN;
  await tick();
  clock += 3 * MIN;
  await tick();
  check(sent.map((m) => m.subject.match(/→ (\S+)\]/)[1]).join() === 'careers@alpha.com,careers@beta.com,careers@gamma.com', 'top-to-bottom by order, one per gap');
  check(sent[1].at - sent[0].at === 3 * MIN && sent[2].at - sent[1].at === 3 * MIN, 'exactly gapMinutes apart');
  check(sent.every((m) => m.to === 'inbox.owner@example.com'), 'TEST mode: every email went to SEND_TEST_TO');
  check(logs.every((l) => !l.includes('inbox.owner@example.com')) && logs.some((l) => l.includes('i***@example.com')), 'logs mask emails (i***@example.com)');
  const s = await sw.getQueueStatus(u);
  check(s.sentLast24h === 3 && s.queued === 0 && !s.running && s.batchSent === 3 && s.batchTotal === 3, 'status after the batch', JSON.stringify({ sent: s.sentLast24h, batch: `${s.batchSent}/${s.batchTotal}` }));
  const r2 = await sw.startSending(u, { includeLow: true });
  check(r2.queued === 1, 'includeLow → low-confidence row queued too');
  void b;
  void c;
}
{
  await reset();
  const u = await mkUser({ resume: undefined });
  await mkJob(u, 'Alpha');
  const e = await sw.startSending(u).catch((x) => x);
  check(e.status === 409 && e.message === 'Upload a resume in Profile first', 'resume missing → 409 "Upload a resume in Profile first"');
  sw.__resetSendWorker({ smtpOk: false });
  const e2 = await sw.startSending(u).catch((x) => x);
  check(e2.status === 503 && /Gmail sending is OFF/.test(e2.message), 'SMTP not working → 503, nothing queued');
}

console.log('\n── daily rolling limit');
{
  await reset();
  const u = await mkUser({ dailyLimit: 2 });
  const rows = [await mkJob(u, 'D1'), await mkJob(u, 'D2'), await mkJob(u, 'D3')];
  await sw.startSending(u);
  const t0 = clock;
  await tick();
  clock += 3 * MIN;
  await tick();
  clock += 3 * MIN;
  await tick();
  const s = await sw.getQueueStatus(u);
  check(sent.length === 2 && s.paused && s.pausedReason === 'daily_limit' && new Date(s.pausedUntil).getTime() === t0 + 24 * 60 * MIN, 'limit 2 → 2 sent, paused daily_limit until the oldest send + 24h');
  const e = await sw.resumeQueue(u).catch((x) => x);
  check(e.status === 409 && /Daily limit still used up/.test(e.message), 'Resume while the window is full → 409 with the time');
  clock = t0 + 24 * 60 * MIN + 1000;
  await tick();
  check(sent.length === 3 && (await st(rows[2]._id)) === 'sent', 'oldest send leaves the 24h window → resumes by itself');
}
{
  await reset();
  const u = await mkUser({ dailyLimit: 2 });
  await mkJob(u, 'EarlierLive', { status: 'sent', sentMode: 'live', sentAt: new Date(clock - 60 * MIN) });
  const [x, y] = [await mkJob(u, 'M1'), await mkJob(u, 'M2')];
  const before = (await sw.getQueueStatus(u)).remainingToday;
  await sw.startSending(u);
  await tick();
  clock += 3 * MIN;
  await tick();
  const s = await sw.getQueueStatus(u);
  check(
    before === 1 && sent.length === 1 && (await st(x._id)) === 'sent' && (await st(y._id)) === 'queued' && s.pausedReason === 'daily_limit',
    'TEST mode: a LIVE send from the last 24h counts toward the daily limit too (same Gmail account)',
  );
}

console.log('\n── SMTP errors');
{
  await reset();
  const u = await mkUser();
  const [a, b] = [await mkJob(u, 'Auth1'), await mkJob(u, 'Auth2')];
  await sw.startSending(u);
  failNext = [smtpError('EAUTH', 535, '535-5.7.8 Username and Password not accepted')];
  await tick();
  let s = await sw.getQueueStatus(u);
  check((await st(a._id)) === 'queued' && s.paused && s.pausedReason === 'smtp_auth' && !sw.smtpState().ok, 'auth (535) → row back to queued, paused smtp_auth, sending off');
  verifyOk = false;
  const e = await sw.resumeQueue(u).catch((x) => x);
  check(e.status === 409 && e.message === 'Gmail App Password is wrong — check backend/.env', 'Resume with a still-wrong password → 409');
  verifyOk = true;
  s = await sw.resumeQueue(u);
  await tick();
  check(!s.paused && sw.smtpState().ok && (await st(a._id)) === 'sent', 'Resume after verify() passes → sends again');
  void b;
}
{
  await reset();
  const u = await mkUser();
  const a = await mkJob(u, 'Lim1');
  await sw.startSending(u);
  failNext = [smtpError('EMESSAGE', 550, '550-5.4.5 Daily user sending limit exceeded')];
  await tick();
  const s = await sw.getQueueStatus(u);
  check((await st(a._id)) === 'queued' && s.pausedReason === 'gmail_limit' && new Date(s.pausedUntil).getTime() === clock + 24 * 60 * MIN, 'Gmail limit (550 5.4.5) → queued, paused 24h');
  check((await sw.resumeQueue(u).catch((x) => x)).status === 409, 'Resume during the Gmail pause → 409');
  await reset();
  const u2 = await mkUser();
  const r1 = await mkJob(u2, 'Rate1');
  await sw.startSending(u2);
  failNext = [smtpError('ECONNECTION', 421, '421 4.7.0 Try again later, closing connection (rate)')];
  await tick();
  check((await sw.getQueueStatus(u2)).pausedReason === 'gmail_limit' && (await st(r1._id)) === 'queued', 'Gmail rate (421 4.7.0) → gmail_limit pause');
}
{
  await reset();
  const u = await mkUser();
  const [a, b] = [await mkJob(u, 'Bounce'), await mkJob(u, 'After')];
  await sw.startSending(u);
  failNext = [smtpError('EENVELOPE', 550, '550 5.1.1 The email account that you tried to reach does not exist')];
  await tick();
  const A = await Job.findById(a._id).lean();
  check(A.status === 'failed' && A.error === 'This email address does not exist' && /5\.1\.1/.test(A.lastSendError), 'recipient rejected (550 5.1.1) → failed "This email address does not exist"');
  await tick();
  check((await st(b._id)) === 'sent', '… and the next row continues (no email went out, so no gap)');
}
{
  await reset();
  const u = await mkUser();
  const a = await mkJob(u, 'Flaky');
  await sw.startSending(u);
  failNext = [smtpError('ETIMEDOUT', undefined, 'Connection timeout')];
  await tick();
  const A1 = await Job.findById(a._id).lean();
  check(A1.status === 'queued' && A1.sendAttempts === 1, 'network timeout → back to queued, sendAttempts 1');
  await tick();
  check(sent.length === 0, 'retry waits for the next gap');
  clock += 3 * MIN;
  failNext = [smtpError('ETIMEDOUT', undefined, 'Connection timeout')];
  await tick();
  const A2 = await Job.findById(a._id).lean();
  check(A2.status === 'failed' && /Email not sent \(ETIMEDOUT\)/.test(A2.error), 'second failure → failed with a short reason', A2.error);
  check(sw.classifySmtpError(smtpError('', 553, '553 5.1.3 invalid address')) === 'recipient' && sw.classifySmtpError(smtpError('ESOCKET', undefined, 'socket hang up')) === 'transient', 'classify: 553 → recipient, socket → transient');
}

console.log('\n── duplicate re-check, recovery, cancel / retry, reset');
{
  await reset();
  const u = await mkUser();
  await mkJob(u, 'Swiggy', { email: 'careers@swiggy.in', status: 'sent', sentMode: 'live', sentAt: new Date(clock - 5 * MIN) });
  const dup = await mkJob(u, 'Instamart', { email: 'jobs@swiggy.in' });
  await sw.startSending(u);
  await tick();
  const D = await Job.findById(dup._id).lean();
  check(D.status === 'skipped' && D.error === 'This company already got an email (Swiggy) — one email per company' && sent.length === 0, 'same domain already sent LIVE → skipped before sending');
}
{
  await reset();
  const u = await mkUser();
  const stuck = await mkJob(u, 'Stuck', { status: 'sending' });
  const rec = await sw.startSendWorker({ interval: false });
  const S = await Job.findById(stuck._id).lean();
  check(rec.recovered === 1 && S.status === 'failed' && S.error.startsWith('The server stopped while this email was being sent'), "startup: 'sending' → failed with the Sent-folder message");
  await tick();
  check(sent.length === 0, '… and it is never resent automatically');
  const r = await sw.retryFailed(await Job.findById(stuck._id));
  check(r.status === 'queued' && r.sendAttempts === 0, 'Retry: failed → queued');
  await tick();
  check(sent.length === 1, 'retried row sends');
  const e = await sw.retryFailed(await Job.findById(stuck._id)).catch((x) => x);
  check(e.status === 409, 'Retry on a non-failed row → 409');
}
{
  await reset();
  const u = await mkUser();
  const [a, b] = [await mkJob(u, 'C1'), await mkJob(u, 'C2')];
  await sw.startSending(u);
  const c = await sw.cancelQueued(await Job.findById(b._id));
  check(c.status === 'drafted' && !c.queuedAt, 'Cancel: queued → drafted');
  await Job.updateOne({ _id: a._id }, { $set: { status: 'sending' } });
  check((await sw.cancelQueued(await Job.findById(a._id)).catch((x) => x)).message === 'Being sent right now — cannot cancel', 'Cancel while sending → 409');
}
{
  await reset();
  const u = await mkUser();
  const t = await mkJob(u, 'TestSent', { status: 'sent', sentMode: 'test', sentAt: new Date(clock), messageId: '<x@y>' });
  const l = await mkJob(u, 'LiveSent', { status: 'sent', sentMode: 'live', sentAt: new Date(clock) });
  const r = await sw.resetTestSends(u);
  const T = await Job.findById(t._id).lean();
  check(r.reset === 1 && T.status === 'drafted' && !T.sentAt && !T.sentMode && !T.messageId && (await st(l._id)) === 'sent', 'Reset test sends: test-sent → drafted, live sends untouched');
}

console.log('\n── two users, edits / deletes while queued, missing resume mid-run');
{
  await reset();
  const u1 = await mkUser();
  const u2 = await mkUser();
  await mkJob(u1, 'U1a');
  await mkJob(u1, 'U1b');
  await mkJob(u2, 'U2a');
  await sw.startSending(u1);
  await sw.startSending(u2);
  await sw.pauseQueue(u1);
  await tick();
  check(sent.length === 1 && sent[0].subject.includes('u2a'), 'user 1 paused → user 2 still sends (queues are independent)');
  await sw.resumeQueue(u1);
  await tick();
  check(sent.length === 2 && sent[1].subject.includes('u1a'), 'user 1 resumed → sends its own first row immediately (separate gap per user)');
}
{
  await reset();
  const u = await mkUser();
  const [a, b] = [await mkJob(u, 'Q1'), await mkJob(u, 'Q2')];
  await sw.startSending(u);
  const res = { json: () => {} };
  const req = (id, body) => ({ params: { id: String(id) }, user: { _id: u }, body, query: {} });
  const pe = await jobsCtl.updateJob(req(a._id, { company: 'Changed' }), res).catch((x) => x);
  const de = await jobsCtl.deleteJob(req(a._id), res).catch((x) => x);
  check(pe.status === 409 && de.status === 409, 'PATCH / DELETE on a queued row → 409 (Cancel first)');
  await Job.deleteOne({ _id: a._id }); // gone some other way
  await tick();
  check(sent.length === 1 && sent[0].subject.includes('careers@q2.com'), 'a queued row that disappears is simply skipped; the next one sends');
  void b;
}
{
  await reset();
  const u = await mkUser();
  await mkJob(u, 'NoRes');
  await sw.startSending(u);
  await Profile.updateOne({ user: u }, { $unset: { resume: 1 } });
  await tick();
  const s = await sw.getQueueStatus(u);
  check(s.paused && s.pausedReason === 'no_resume' && sent.length === 0, 'resume deleted mid-run → paused "no_resume", nothing sent');
}

console.log('\n── Reply-To opt-in');
{
  await reset();
  const u = await mkUser({ replyToProfileEmail: true });
  const j = await mkJob(u, 'OptIn');
  const pre = await sw.previewSend(u);
  check(pre.warnings.includes('Reply-To ON: company replies will go to a***@example.com — they will NOT show in the app') && !pre.warnings.some((w) => w.startsWith('Company replies will come to SMTP_USER')), 'opt-in → send dialog warns replies will NOT show in the app');
  check((await sw.getQueueStatus(u)).replyTo === 'a***@example.com', 'queue-status: replyTo masked');
  await sw.startSending(u);
  await tick();
  check(sent.length === 1 && sent[0].replyTo === 'aarav.personal@example.com' && (await st(j._id)) === 'sent', 'opt-in → the queued send carries Reply-To = senderEmail');
  const u2 = await mkUser({ senderEmail: 'sender.account@gmail.com' });
  check(!(await sw.previewSend(u2)).warnings.some((w) => /Company replies|Reply-To ON/.test(w)) && (await sw.getQueueStatus(u2)).senderMismatch === false, 'senderEmail = SMTP_USER → no reply warning');
}

// LIVE mode in its own process (env is read once): real To, no prefix
{
  const code = `
    process.env.MONGO_URI=${JSON.stringify(env.MONGO_URI)}; process.env.UPLOAD_DIR=${JSON.stringify(UPLOADS)};
    process.env.SEND_MODE='live'; process.env.SEND_TEST_TO='inbox.owner@example.com'; process.env.SMTP_USER='sender.account@gmail.com'; process.env.SMTP_PASS='x';
    process.env.SEND_GAP_SECONDS_OVERRIDE='5';
    const { env } = await import(${JSON.stringify(`${SRC}/config/env.js`)});
    const { buildMessage } = await import(${JSON.stringify(`${SRC}/services/emailMessage.js`)});
    const m = buildMessage({ job: { company: 'Acme', email: 'careers@acme.com', subject: 'S', body: 'B' }, profile: { fullName: 'A', senderEmail: '', resume: { fileName: 'f.pdf', originalName: 'r.pdf' } } });
    console.log(JSON.stringify({ mode: env.SEND_MODE, to: m.to, subject: m.subject, gapOverride: env.SEND_GAP_SECONDS_OVERRIDE, ignored: env.SEND_GAP_OVERRIDE_IGNORED }));`;
  const out = spawnSync('node', ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' });
  const o = JSON.parse(out.stdout.trim().split('\n').pop());
  check(o.mode === 'live' && o.to === 'careers@acme.com' && o.subject === 'S', 'LIVE mode: To = the company, subject unchanged');
  check(o.gapOverride === null && o.ignored === true, 'SEND_GAP_SECONDS_OVERRIDE is ignored in LIVE mode');
  const bad = spawnSync('node', ['--input-type=module', '-e', `process.env.MONGO_URI='x'; process.env.SEND_MODE='LIVEE'; const { env } = await import(${JSON.stringify(`${SRC}/config/env.js`)}); console.log(env.SEND_MODE)`], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' });
  check(bad.stdout.trim().split('\n').pop() === 'test', 'SEND_MODE with a typo ("LIVEE") → TEST mode (safe default)');
}

// LIVE mode end to end through the worker (own process + own throwaway DB, fake SMTP): only To + subject differ
// from TEST — same daily limit (TEST sends count too), same profile gap, same one-email-per-company rule
{
  const LIVE_DB = `${env.MONGO_URI}_live`;
  const code = `
    process.env.MONGO_URI=${JSON.stringify(LIVE_DB)}; process.env.UPLOAD_DIR=${JSON.stringify(UPLOADS)};
    process.env.SEND_MODE='live'; process.env.SEND_TEST_TO='inbox.owner@example.com'; process.env.SMTP_USER='sender.account@gmail.com'; process.env.SMTP_PASS='x';
    process.env.SEND_GAP_SECONDS_OVERRIDE='5';
    const SRC = ${JSON.stringify(SRC)};
    const { env } = await import(SRC + '/config/env.js');
    const sw = await import(SRC + '/services/sendWorker.js');
    const { Job } = await import(SRC + '/models/Job.js');
    const { Profile } = await import(SRC + '/models/Profile.js');
    const mongoose = Job.base;
    let clock = Date.parse('2026-11-21T10:00:00Z');
    const sent = [];
    sw.__setSendDeps({ now: () => clock, send: async (m) => { sent.push(m); return { messageId: m.messageId }; }, verify: async () => ({ ok: true }), log: () => {}, kick: () => {} });
    sw.__resetSendWorker({ smtpOk: true });
    await mongoose.connect(env.MONGO_URI);
    await mongoose.connection.db.dropDatabase();
    const user = new mongoose.Types.ObjectId();
    await Profile.create({ user, fullName: 'Aarav Mehta', senderEmail: 'sender.account@gmail.com', dailyLimit: 3, gapMinutes: 3,
      resume: { originalName: 'Aarav_Mehta_Resume.pdf', fileName: ${JSON.stringify(resumeName)}, size: 15, uploadedAt: new Date() } });
    let order = 0;
    const SUBJECT = 'Application for Backend Developer – Aarav Mehta';
    const mk = (company, email, extra = {}) => Job.create({ user, company, companyKey: company.toLowerCase(), email, role: 'backend',
      status: 'drafted', subject: SUBJECT, body: 'Hi ' + company + ' Hiring Team,\\n\\nThanks', order: ++order, ...extra });
    await mk('TestOnly', 'careers@testonly.com', { status: 'sent', sentMode: 'test', sentAt: new Date(clock - 60 * 60_000) });
    await mk('Swiggy', 'careers@swiggy.in', { status: 'sent', sentMode: 'live', sentAt: new Date(clock - 5 * 60_000) });
    const dup = await mk('Instamart', 'jobs@swiggy.in');
    const acme = await mk('Acme', 'careers@acme.com');
    const beta = await mk('Beta', 'careers@beta.com');
    const before = (await sw.getQueueStatus(user)).remainingToday;
    await sw.startSending(user);
    await sw.tick(); // Instamart: same domain as the LIVE Swiggy send → skipped, no gap
    await sw.tick(); // Acme → sent
    const A = await Job.findById(acme._id).lean();
    const q = await mongoose.connection.db.collection('sendqueues').findOne({ user });
    clock += 5_000;
    await sw.tick(); // 5 s later: the TEST-only override must NOT apply
    const after5s = sent.length;
    clock += 3 * 60_000;
    await sw.tick(); // window: TEST + Swiggy + Acme = 3 = dailyLimit → pause
    const s = await sw.getQueueStatus(user);
    const D = await Job.findById(dup._id).lean();
    const m = sent[0] || {};
    const out = { mode: env.SEND_MODE, before, sentCount: sent.length, to: m.to, subject: m.subject, subjectOk: m.subject === SUBJECT,
      replyTo: m.replyTo || null, attachments: (m.attachments || []).length, aSentMode: A.sentMode, dupStatus: D.status, dupError: D.error,
      gapMs: q.nextSendAt - A.sentAt, after5s, paused: s.paused, pausedReason: s.pausedReason, betaStatus: (await Job.findById(beta._id).lean()).status };
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
    console.log(JSON.stringify(out));
    process.exit(0);`;
  const out = spawnSync('node', ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', timeout: 60_000 });
  let o = {};
  try {
    o = JSON.parse(out.stdout.trim().split('\n').pop());
  } catch {
    check(false, 'LIVE worker run', (out.stderr || out.stdout || '').slice(0, 300));
  }
  check(o.mode === 'live' && o.before === 1, 'LIVE: TEST sends from the last 24h count toward the daily limit (3 − 2 = 1 left)', `before=${o.before}`);
  check(o.dupStatus === 'skipped' && o.dupError === 'This company already got an email (Swiggy) — one email per company', 'LIVE: one email per company — same domain as an earlier LIVE send → skipped, nothing sent');
  check(o.sentCount === 1 && o.to === 'careers@acme.com' && o.aSentMode === 'live', 'LIVE: To = the company email (not SEND_TEST_TO), stored as sentMode live', o.to);
  check(o.subjectOk && !/\[TEST/.test(o.subject || '') && o.replyTo === null && o.attachments === 1, 'LIVE: subject has no "[TEST → …]" prefix, no Reply-To, resume attached', o.subject);
  check(o.gapMs === 3 * MIN && o.after5s === 1, 'LIVE: gap = profile gapMinutes (3 min); the 5 s TEST override is ignored', `gap=${o.gapMs}ms`);
  check(o.sentCount === 1 && o.paused && o.pausedReason === 'daily_limit' && o.betaStatus === 'queued', 'LIVE: daily limit reached → paused, the next row waits in the queue');
}

sw.__resetSendWorker();
await mongoose.connection.db.dropDatabase();
await mongoose.disconnect();
fs.rmSync(UPLOADS, { recursive: true, force: true });
console.log(`(test DB + temp uploads removed)\n\n${pass}/${pass + fail} passed (0 real emails)`);
process.exit(fail ? 1 : 0);
