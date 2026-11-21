// REAL send test — TEST MODE ONLY. Sends at most 3 emails, all to SEND_TEST_TO, ~60s apart.
//   cd backend && node scripts/smoke-send.mjs
// Guards: aborts if SEND_MODE is live; every message must be addressed to SEND_TEST_TO and carry NO Reply-To (a reply
// must come back to SMTP_USER, the inbox the Replies feature reads); a 4th send is refused.
// Throwaway DB (dropped before/after) + a temp folder with a generated 1-page PDF resume. Never prints secrets.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MONGO_URI = process.env.SMOKE_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_send_smoke';
process.env.SEND_GAP_SECONDS_OVERRIDE = '60'; // honored only in TEST mode
const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-send-smoke-'));
process.env.UPLOAD_DIR = UPLOADS;

const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
const { maskEmail, verifySmtp, sendRaw } = await import(`${SRC}/utils/mailer.js`);

const stop = (why) => {
  console.log(`ABORT before sending anything: ${why}`);
  fs.rmSync(UPLOADS, { recursive: true, force: true });
  process.exit(2);
};
if (env.SEND_MODE !== 'test' || env.SEND_MODE_RAW === 'live') stop('SEND_MODE is live — this test only runs in TEST mode');
if (!env.MAIL_ENABLED) stop('SMTP_USER / SMTP_PASS are not set (run: node scripts/check-env.mjs)');
if (!env.SEND_TEST_TO_VALID) stop('SEND_TEST_TO is missing or not an email address');
if (env.SEND_GAP_SECONDS_OVERRIDE !== 60) stop('gap override not active');
const v = await verifySmtp();
if (!v.ok) stop(`Gmail login check failed (${v.reason}${v.detail ? `, Gmail: ${v.detail}` : ''}) — check SMTP_USER and the App Password`);
console.log(`mode TEST → ${maskEmail(env.SEND_TEST_TO)} · from ${maskEmail(env.SMTP.user)} · Gmail login ok · gap 60s · max 3 emails`);

const sw = await import(`${SRC}/services/sendWorker.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { SendQueue } = await import(`${SRC}/models/SendQueue.js`);
const { default: mongoose } = await import('mongoose');

// ---- a real, tiny, valid PDF (1 page of text) as the resume
function makePdf(lines) {
  const content = `BT /F1 14 Tf 72 760 Td ${lines.map((l, i) => `${i ? '0 -22 Td ' : ''}(${l.replace(/[()\\]/g, '\\$&')}) Tj`).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
fs.writeFileSync(path.join(UPLOADS, 'smoke-resume.pdf'), makePdf(['Aarav Mehta - Test Resume', 'AI Job Mailer send test', 'Full-stack JavaScript developer']));

// ---- guarded transport: only SEND_TEST_TO, at most 3
const sends = [];
sw.__setSendDeps({
  send: async (m) => {
    if (m.to !== env.SEND_TEST_TO) throw Object.assign(new Error('GUARD: not addressed to SEND_TEST_TO — refused'), { code: 'EGUARD' });
    if (m.replyTo) throw Object.assign(new Error('GUARD: has a Reply-To — replies would not reach SMTP_USER — refused'), { code: 'EGUARD' });
    if (sends.length >= 3) throw Object.assign(new Error('GUARD: more than 3 emails — refused'), { code: 'EGUARD' });
    const started = Date.now();
    const info = await sendRaw(m);
    sends.push({
      at: new Date(),
      ms: Date.now() - started,
      subject: m.subject,
      messageId: info.messageId,
      accepted: (info.accepted || []).map((a) => maskEmail(String(a.address || a))),
      attachment: m.attachments[0].filename,
    });
    return info;
  },
});

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`throwaway DB ${mongoose.connection.name} dropped before the run`);

let failed = null;
try {
  await Job.init();
  await SendQueue.init();

  const user = new mongoose.Types.ObjectId();
  await Profile.create({
    user,
    fullName: 'Aarav Mehta (test)',
    senderEmail: env.SMTP.user, // = SMTP_USER → replies come back to the inbox the app reads
    replyToProfileEmail: false, // never a Reply-To in this test
    dailyLimit: 400,
    gapMinutes: 3,
    resume: { originalName: 'Aarav_Mehta_Test_Resume.pdf', fileName: 'smoke-resume.pdf', size: fs.statSync(path.join(UPLOADS, 'smoke-resume.pdf')).size, uploadedAt: new Date() },
  });
  const body = (company) =>
    `Hi ${company} Hiring Team,\n\nI'm Aarav Mehta. Full-stack JavaScript developer who builds React Native and MERN apps.\n\n` +
    `A few things I have built:\n- ShopEase: React Native shopping app for Android and iOS with cart, payments and push notifications\n` +
    `- TaskFlow: MERN task manager with JWT auth, REST APIs and role-based access\n\nI'd love to bring this experience to ${company}'s team.\n\n` +
    `My resume is attached.\nPortfolio: https://aaravmehta.dev\nGitHub: github.com/aaravmehta\n\n` +
    `Could we schedule a short call this week to discuss the role?\n\nThanks,\nAarav Mehta\n+91 98765 43210\n\n(This is a TEST email from AI Job Mailer — the company never received it.)`;
  const companies = [
    ['Acme Test One', 'careers@acme-test-one.example'],
    ['Beta Test Two', 'jobs@beta-test-two.example'],
    ['Gamma Test Three', 'hr@gamma-test-three.example'],
  ];
  let order = 0;
  for (const [company, email] of companies) {
    await Job.create({ user, company, companyKey: company.toLowerCase().replace(/\W/g, ''), email, role: 'backend', status: 'drafted', subject: 'Application for Backend Developer – Aarav Mehta', body: body(company), order: ++order });
  }

  // start the worker FIRST: it runs the Gmail check that startSending() relies on
  const w = await sw.startSendWorker(); // ticks every 5s
  if (!w.smtp.ok) throw new Error(`worker Gmail check failed (${w.smtp.reason}${w.smtp.detail ? `, Gmail: ${w.smtp.detail}` : ''}) — nothing sent`);
  const t0 = Date.now();
  const r = await sw.startSending(user);
  console.log(`queued: ${r.queued}\n`);
  for (;;) {
    const left = await Job.countDocuments({ user, status: { $in: ['queued', 'sending'] } });
    if (!left || Date.now() - t0 > 6 * 60_000) break;
    await new Promise((res) => setTimeout(res, 2000));
  }
  sw.stopSendWorker();

  const rows = await Job.find({ user }).sort({ order: 1 }).lean();
  console.log('---- results');
  rows.forEach((j, i) => {
    const s = sends[i];
    console.log(`${i + 1}. ${j.company} → status ${j.status}${j.error ? ` (${j.error})` : ''} · sentMode ${j.sentMode || '—'}`);
    if (s) {
      console.log(`   sent at ${s.at.toISOString()}${i ? ` · gap from previous ${((s.at - sends[i - 1].at) / 1000).toFixed(1)}s` : ''} · SMTP ${s.ms}ms`);
      console.log(`   subject: ${s.subject}`);
      console.log(`   messageId: ${s.messageId} (stored on the row: ${j.messageId === s.messageId ? 'yes' : 'NO'}) · accepted by Gmail for: ${s.accepted.join(', ')} · attachment: ${s.attachment}`);
    }
  });
  console.log(`\nemails sent: ${sends.length} (cap 3) · all accepted for ${maskEmail(env.SEND_TEST_TO)} only: ${sends.length > 0 && sends.every((s) => s.accepted.length === 1 && s.accepted[0] === maskEmail(env.SEND_TEST_TO))}`);
} catch (err) {
  failed = err;
  console.log(`\nSTOPPED: ${err.message}`);
} finally {
  sw.stopSendWorker();
  await mongoose.connection.db.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
  fs.rmSync(UPLOADS, { recursive: true, force: true });
  console.log(`throwaway DB dropped, temp resume removed · emails sent in this run: ${sends.length}`);
}
process.exit(failed ? 1 : 0);
