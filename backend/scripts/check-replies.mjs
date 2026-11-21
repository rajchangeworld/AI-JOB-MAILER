// REAL Gmail replies check — READ-ONLY. Prints counts only.
//   cd backend && node scripts/check-replies.mjs          → scanned / matched / ignored / per category
//   cd backend && node scripts/check-replies.mjs --show   → + category, summary and next step of matched threads
//
// - logs in to the SMTP_USER Gmail over IMAP with the same App Password, opens INBOX + Spam with EXAMINE (read-only)
//   and fetches bodies with BODY.PEEK: nothing is marked read, flagged, moved or deleted
// - looks back 30 days (first run), reads only 5 headers of each message; non-matching mail is dropped right there
// - throwaway DB (dropped before AND after) holding only the 3 [TEST] emails from the Part 4 send test, re-created
//   from their Message-IDs — the send test's own DB was dropped, and the real DB has no row for them
// - never prints an address, subject or body of anything
process.env.MONGO_URI = process.env.CHECK_REPLIES_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_replies_check';
process.env.IMAP_FAKE = '0'; // the real mailbox (shell wins over .env)

const SHOW = process.argv.includes('--show');
const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
const { maskEmail } = await import(`${SRC}/utils/mailer.js`);

if (!env.MAIL_ENABLED) {
  console.log('ABORT: SMTP_USER / SMTP_PASS are not set (run: node scripts/check-env.mjs)');
  process.exit(2);
}

const rw = await import(`${SRC}/services/replyWorker.js`);
const { imapErrorCode } = await import(`${SRC}/services/imapClient.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Thread } = await import(`${SRC}/models/Thread.js`);
const { Message } = await import(`${SRC}/models/Message.js`);
const { ImapState } = await import(`${SRC}/models/ImapState.js`);
const { default: mongoose } = await import('mongoose');

// the 3 emails sent by scripts/smoke-send.mjs (Part 4), TEST mode → SEND_TEST_TO
const SUBJECT = 'Application for Backend Developer – Aarav Mehta';
const SENT = [
  ['Acme Test One', 'careers@acme-test-one.example', '2026-11-21T12:08:18.891Z', '<3485c792-0e1a-4adc-8728-b96a154fde95@gmail.com>'],
  ['Beta Test Two', 'jobs@beta-test-two.example', '2026-11-21T12:09:22.457Z', '<34ebc4f0-704d-451d-8ca0-8b2fe8e63c90@gmail.com>'],
  ['Gamma Test Three', 'hr@gamma-test-three.example', '2026-11-21T12:10:29.043Z', '<8823c6cd-7602-4045-965a-d040d65649d5@gmail.com>'],
];
const body = (company) =>
  `Hi ${company} Hiring Team,\n\nI'm Aarav Mehta. Full-stack JavaScript developer who builds React Native and MERN apps.\n\n` +
  `(This is a TEST email from AI Job Mailer — the company never received it.)`;

// worker log lines carry only counts + job ids; keep them, but hide the per-call Groq lines unless something goes wrong
const quiet = (line) => (/^\[ai\] .* 200 /.test(line) ? null : console.log(line));
rw.__setReplyDeps({ log: (l) => quiet(l) });

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`throwaway DB ${mongoose.connection.name} dropped before the run`);
console.log(`Gmail ${maskEmail(env.SMTP.user)} · IMAP ${env.IMAP_HOST}:${env.IMAP_PORT} · READ-ONLY (EXAMINE + BODY.PEEK) · last ${rw.FIRST_RUN_DAYS} days`);

let code = 0;
try {
  await Promise.all([Job.init(), Thread.init(), Message.init(), ImapState.init()]);
  const user = new mongoose.Types.ObjectId();
  let order = 0;
  for (const [company, email, sentAt, messageId] of SENT) {
    await Job.create({ user, company, companyKey: company.toLowerCase().replace(/\W/g, ''), email, role: 'backend', status: 'sent', subject: SUBJECT, body: body(company), order: ++order, sentAt: new Date(sentAt), sentMode: 'test', messageId });
  }

  const t0 = Date.now();
  let r;
  try {
    r = await rw.checkOnce();
  } catch (err) {
    console.log(`\nGmail check FAILED — ${imapErrorCode(err)} (nothing was read)`);
    code = 1;
  }
  if (r) {
    const boxes = (await ImapState.find().lean()).map((s) => s.mailbox);
    const cats = await Thread.aggregate([{ $group: { _id: '$category', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]);
    console.log(`\n---- result (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    console.log(`mailboxes: ${boxes.join(' + ')}`);
    console.log(`scanned ${r.scanned} · matched ${r.matched} · ignored ${r.ignored} · stored ${r.stored}`);
    console.log(`per category: ${cats.length ? cats.map((c) => `${c._id} ${c.n}`).join(', ') : 'none (no replies to the 3 [TEST] emails yet)'}`);
    console.log(`AI calls: ${r.classify.classified + r.classify.failed}${r.classify.waiting ? ` · waiting for AI: ${r.classify.waiting}` : ''}`);
    if (SHOW) {
      for (const t of await Thread.find().sort({ lastMessageAt: 1 }).lean()) {
        console.log(`\n${t.company} → category: ${t.category}\n  summary: ${t.summary || '—'}\n  nextStep: ${t.nextStep || '—'}\n  deadline: ${t.deadline ? new Date(t.deadline).toISOString() : 'null'}`);
      }
    }
  }
} catch (err) {
  console.log(`\nSTOPPED: ${err.message}`);
  code = 1;
} finally {
  rw.stopReplyWorker();
  await mongoose.connection.db.dropDatabase().catch(() => {});
  await mongoose.disconnect().catch(() => {});
  console.log('\nthrowaway DB dropped · Gmail untouched (read-only)');
}
process.exit(code);
