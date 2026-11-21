// Replies inbox: parser + worker + API with a FAKE IMAP mailbox, FAKE Groq and FAKE SMTP. 0 real calls.
// Throwaway local DB (dropped before and after).   node test/replies.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-replies-test-'));
process.env.MONGO_URI = process.env.TEST_REPLIES_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_replies_test';
process.env.UPLOAD_DIR = UPLOADS;
process.env.SEND_MODE = 'test';
process.env.SEND_TEST_TO = 'inbox.owner@example.com';
process.env.SMTP_USER = 'sender.account@gmail.com';
process.env.SMTP_PASS = 'fake-app-password';
process.env.GROQ_API_KEY = 'gsk_fake_for_tests';
// belt and braces: if anything ever tried a real IMAP login it would hit a closed local port, not Gmail
process.env.IMAP_HOST = '127.0.0.1';
process.env.IMAP_PORT = '1';
delete process.env.IMAP_FAKE;
delete process.env.SEND_GAP_SECONDS_OVERRIDE;

const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
const parser = await import(`${SRC}/services/replyParser.js`);
const imapClient = await import(`${SRC}/services/imapClient.js`);
const replyAi = await import(`${SRC}/services/replyAi.js`);
const rw = await import(`${SRC}/services/replyWorker.js`);
const groq = await import(`${SRC}/services/groq.js`);
const dw = await import(`${SRC}/services/draftWorker.js`);
const sw = await import(`${SRC}/services/sendWorker.js`);
// these tests are about the queue, not about who may use SMTP_USER: every test user may (see google.test.mjs)
(await import(`${SRC}/services/mailAccount.js`)).__setMailAccountDeps({ fallbackAllowed: async () => true });
const ctl = await import(`${SRC}/controllers/replies.controller.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { Thread } = await import(`${SRC}/models/Thread.js`);
const { Message } = await import(`${SRC}/models/Message.js`);
const { ImapState } = await import(`${SRC}/models/ImapState.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const DAY = 24 * 60 * 60_000;
const NOW = Date.now();
let clock = NOW;

// ---------------------------------------------------------------- captured logs (worker, Groq, sender, console)
const logs = [];
const origLog = console.log;
console.log = (...a) => {
  const line = a.join(' ');
  if (/^\[(replies|ai|send|draft)\]/.test(line)) logs.push(line);
  else origLog(...a);
};

// ---------------------------------------------------------------- fake Groq
const groqCalls = []; // { kind, input }
let groqMode = 'ok'; // ok | limit | badcat
let draftBodies = [];
const groqRes = (data) =>
  new Response(
    JSON.stringify({ model: 'openai/gpt-oss-120b', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
function categoryFor(text) {
  if (/schedule|interview|call on/i.test(text)) return { category: 'interview', summary: 'They want a 30 minute call.', nextStep: 'Confirm the slot.', deadline: '2026-11-25T15:00:00+05:30' };
  if (/CTC|notice period|portfolio/i.test(text)) return { category: 'need_info', summary: 'They ask for details.', nextStep: 'Send the details.', deadline: null };
  if (/received your application/i.test(text)) return { category: 'auto_reply', summary: 'Automatic receipt.', nextStep: 'Wait.', deadline: 'not a date' };
  if (/regret/i.test(text)) return { category: 'rejected', summary: 'Not selected.', nextStep: 'Move on.', deadline: null };
  return { category: 'positive', summary: 'They liked the profile.', nextStep: 'Wait for their call.', deadline: null };
}
groq.__setGroqDeps({
  sleep: async () => {},
  log: (l) => logs.push(l),
  fetch: async (_url, init) => {
    const payload = JSON.parse(init.body);
    const system = payload.messages[0].content;
    const kind = system.startsWith('Classify a reply') ? 'classify' : 'draft';
    const input = JSON.parse(payload.messages[1].content);
    groqCalls.push({ kind, input, raw: init.body });
    if (groqMode === 'limit') {
      return new Response(JSON.stringify({ error: { message: 'Rate limit reached for model on tokens per day (TPD): Limit 200000. Please try again in 2h3m4s.', code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } });
    }
    if (kind === 'classify') return groqRes(groqMode === 'badcat' ? { category: 'maybe', summary: 'x', nextStep: 'y', deadline: null } : categoryFor(input.theirReply));
    return groqRes({ body: draftBodies.shift() || '' });
  },
});

// ---------------------------------------------------------------- fake SMTP
const sent = [];
sw.__setSendDeps({
  now: () => clock,
  send: async (m) => {
    sent.push(m);
    return { messageId: m.messageId, accepted: [m.to], rejected: [] };
  },
  verify: async () => ({ ok: true }),
  log: (l) => logs.push(l),
  kick: () => {},
});
sw.__resetSendWorker({ smtpOk: true });

// ---------------------------------------------------------------- fake Gmail (IMAP) — speaks the imapClient interface
const b64 = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);
function rfc822({ from, to = 'sender.account@gmail.com', subject, date, messageId, inReplyTo, references, body, contentType = 'text/plain; charset=utf-8' }) {
  const h = [`From: ${from}`, `To: ${to}`, `Subject: ${b64(subject)}`, `Date: ${new Date(date).toUTCString()}`, `Message-ID: ${messageId}`];
  if (inReplyTo) h.push(`In-Reply-To: ${inReplyTo}`);
  if (references) h.push(`References: ${references}`);
  h.push('MIME-Version: 1.0', `Content-Type: ${contentType}`);
  return `${h.join('\r\n')}\r\n\r\n${body.replace(/\r?\n/g, '\r\n')}`;
}
function dsn({ messageId, originalId, date, action = 'failed', inReplyTo, recipient, note = '' }) {
  const b = 'DSN-BOUNDARY-1';
  const body = [
    `--${b}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    action === 'failed' ? `** Address not found **\n\nYour message wasn't delivered to ${recipient} because the address couldn't be found. ${note}` : `** Message not delivered yet **\n\nGmail will keep trying. ${note}`,
    '',
    `--${b}`,
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; googlemail.com',
    '',
    `Final-Recipient: rfc822; ${recipient}`,
    `Action: ${action}`,
    `Status: ${action === 'failed' ? '5.1.1' : '4.4.1'}`,
    '',
    `--${b}`,
    'Content-Type: text/rfc822-headers',
    '',
    `Message-ID: ${originalId}`,
    'Subject: Application for Backend Developer',
    '',
    `--${b}--`,
    '',
  ].join('\n');
  return rfc822({
    from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
    subject: `Delivery Status Notification (${action === 'failed' ? 'Failure' : 'Delay'})`,
    date,
    messageId,
    inReplyTo,
    references: inReplyTo,
    body,
    contentType: `multipart/report; report-type=delivery-status; boundary="${b}"`,
  });
}
const boxes = {
  inbox: { path: 'INBOX', name: 'INBOX', uidValidity: '100', uidNext: 1, messages: [] },
  spam: { path: '[Gmail]/Spam', name: 'Spam', uidValidity: '200', uidNext: 1, messages: [] },
};
const add = (box, source, at) => box.messages.push({ uid: box.uidNext++, source, internalDate: new Date(at) });
/** like IMAP BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES FROM DATE)] */
function headerFields(source) {
  const head = source.split(/\r?\n\r?\n/)[0];
  const want = ['message-id', 'in-reply-to', 'references', 'from', 'date'];
  return `${head.split(/\r?\n(?![ \t])/).filter((l) => want.includes(l.split(':')[0].toLowerCase())).join('\r\n')}\r\n`;
}
const imapLog = { connects: 0, sources: [], headerUids: [] };
function fakeGmail() {
  imapLog.connects++;
  let cur = null;
  return {
    mailboxes: async () => [{ path: boxes.inbox.path, name: 'INBOX' }, { path: boxes.spam.path, name: 'Spam' }],
    open: async (p) => {
      cur = Object.values(boxes).find((b) => b.path === p);
      return { uidValidity: cur.uidValidity, uidNext: cur.uidNext, exists: cur.messages.length, readOnly: true };
    },
    uidsSince: async (date) => cur.messages.filter((m) => m.internalDate >= date).map((m) => m.uid),
    uidsAfter: async (last) => cur.messages.filter((m) => m.uid > last).map((m) => m.uid),
    headers: async (uids) =>
      uids.map((uid) => {
        imapLog.headerUids.push(`${cur.name}:${uid}`);
        const m = cur.messages.find((x) => x.uid === uid);
        return { uid, internalDate: m.internalDate, headers: headerFields(m.source) };
      }),
    source: async (uid) => {
      imapLog.sources.push(`${cur.name}:${uid}`);
      return Buffer.from(cur.messages.find((x) => x.uid === uid).source);
    },
    close: async () => {},
  };
}
rw.__setReplyDeps({ connect: fakeGmail, now: () => clock, log: (l) => logs.push(l), aiEnabled: () => true });

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
origLog(`(${mongoose.connection.name} dropped before the run)\n`);
await Promise.all([Job.init(), Thread.init(), Message.init(), ImapState.init()]);

let failed = null;
try {
  // ================================================================ 1. parser (pure)
  origLog('— parser');
  {
    const h = parser.parseHeaderLines(
      'Message-ID: <ABC@Mail.example>\r\nIn-Reply-To: <m1@gmail.com>\r\nReferences: <r0@x.com>\r\n <m1@gmail.com>\r\nFrom: "HR Team" <HR@Beta.example>\r\nDate: Thu, 20 Nov 2026 10:00:00 +0000\r\n',
    );
    check(h.messageId === '<abc@mail.example>' && h.inReplyTo[0] === '<m1@gmail.com>', 'header lines → lowercased Message-ID, In-Reply-To');
    check(h.references.length === 2 && h.references[1] === '<m1@gmail.com>', 'folded References header unfolded into 2 ids');
    check(h.from === 'hr@beta.example' && h.fromName === 'HR Team' && h.date instanceof Date, 'From address/name + Date parsed');

    const s = (t) => parser.stripQuoted(t);
    check(s('Sure, Tuesday works.\n\nOn Mon, 24 Nov 2026 at 10:00, Aarav <a@b.com> wrote:\n> old text\n> more') === 'Sure, Tuesday works.', 'Gmail "On … wrote:" + quoted lines removed');
    check(s('Ok.\n\nOn Mon, 24 Nov 2026 at 10:00, Aarav Mehta <sender.account@gmail.com>\nwrote:\n> old') === 'Ok.', 'Gmail "On … wrote:" wrapped over 2 lines removed');
    check(s('> Can you join?\nYes I can.\n> anything else?\nNo.') === 'Yes I can.\nNo.', '">" quoted lines dropped, inline answers kept');
    check(s('Thanks\n\n________________________________\nFrom: Aarav <a@b.com>\nSent: Monday\nTo: hr@x.com\nSubject: App\n\nold') === 'Thanks', 'Outlook divider + From/Sent/To/Subject block removed');
    check(s('Thanks\n\nFrom: Aarav <a@b.com>\nSent: Monday, 10 Nov\nTo: hr@x.com\nSubject: App\n\nold') === 'Thanks', 'Outlook From/Sent/To block (no divider) removed');
    check(s('See below\n-----Original Message-----\nFrom: x') === 'See below', '"-----Original Message-----" removed');
    check(s('On Monday we will call you.\nBest') === 'On Monday we will call you.\nBest', 'a normal line starting with "On" is kept');

    const jobs = [
      { _id: 'j1', user: 'u', messageId: '<m1@gmail.com>', email: 'careers@acme.example', sentAt: new Date(NOW - 2 * DAY), sentMode: 'test' },
      { _id: 'j2', user: 'u', messageId: '<m2@gmail.com>', email: 'hr@beta.example', sentAt: new Date(NOW - 10 * DAY), sentMode: 'live' },
    ];
    const idx = parser.buildIndex(jobs);
    const H = (o) => ({ messageId: '<new@x.com>', inReplyTo: [], references: [], from: 'someone@else.example', date: new Date(NOW), ...o });
    check(parser.matchHeaders(H({ inReplyTo: ['<m1@gmail.com>'] }), idx)?.how === 'reply', 'match a) by In-Reply-To');
    check(parser.matchHeaders(H({ references: ['<zz@x>', '<m2@gmail.com>'] }), idx)?.job._id === 'j2', 'match a) by References');
    const bh = parser.matchHeaders(H({ from: 'mailer-daemon@googlemail.com', inReplyTo: ['<m2@gmail.com>'] }), idx);
    check(bh?.how === 'bounce?' && bh.job._id === 'j2', 'b) mailer-daemon with In-Reply-To → bounce (never taken for a reply)');
    check(parser.matchHeaders(H({ from: 'postmaster@corp.example' }), idx)?.how === 'bounce?', 'b) postmaster → bounce candidate (confirmed from the source)');
    check(parser.matchHeaders(H({ from: 'hr@beta.example' }), idx)?.how === 'fallback', 'c) From = recipient of a LIVE send, newer, within 60 days');
    check(parser.matchHeaders(H({ from: 'careers@acme.example' }), idx) === null, 'c) no fallback for TEST sends');
    check(parser.matchHeaders(H({ from: 'hr@beta.example', date: new Date(NOW - 11 * DAY) }), idx) === null, 'c) no fallback for mail older than the send');
    check(parser.matchHeaders(H({ from: 'hr@beta.example', date: new Date(NOW - 10 * DAY + 61 * DAY) }), idx) === null, 'c) no fallback after 60 days');
    check(parser.matchHeaders(H({ messageId: '<m1@gmail.com>', inReplyTo: ['<m2@gmail.com>'] }), idx) === null, 'our own outgoing email is not a reply');
    check(parser.matchHeaders(H({}), idx) === null, 'unrelated → null');
  }

  // ================================================================ 2. IMAP client is read-only
  origLog('\n— IMAP client (read-only)');
  {
    const calls = [];
    const ALLOWED = new Set(['new', 'on', 'connect', 'list', 'mailboxOpen', 'search', 'fetch', 'fetchOne', 'logout']);
    class FakeImapFlow {
      constructor(opts) {
        calls.push(['new', { secure: opts.secure, logger: opts.logger }]);
        return new Proxy(this, {
          get(t, k) {
            if (typeof k === 'symbol' || k in t) return t[k];
            return () => {
              calls.push([`UNEXPECTED ${String(k)}`]);
              throw new Error(`unexpected ${String(k)}`);
            };
          },
        });
      }
      on() {
        calls.push(['on']);
      }
      async connect() {
        calls.push(['connect']);
      }
      async list() {
        calls.push(['list']);
        return [{ path: 'INBOX' }, { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' }, { path: '[Gmail]/Spam', specialUse: '\\Junk' }];
      }
      async mailboxOpen(p, o) {
        calls.push(['mailboxOpen', p, o]);
        return { uidValidity: 5n, uidNext: 10, exists: 3, readOnly: true };
      }
      async search(q, o) {
        calls.push(['search', q, o]);
        return [7, 8, 9];
      }
      async *fetch(range, q, o) {
        calls.push(['fetch', range, q, o]);
        for (const uid of String(range).split(',').map(Number)) yield { uid, internalDate: new Date(), headers: Buffer.from('Message-ID: <x@y>\r\n') };
      }
      async fetchOne(uid, q, o) {
        calls.push(['fetchOne', uid, q, o]);
        return { source: Buffer.from('raw') };
      }
      async logout() {
        calls.push(['logout']);
      }
    }
    const c = await imapClient.connectImap({ host: 'h', port: 993, user: 'u', pass: 'p' }, { ImapClass: FakeImapFlow });
    const boxesFound = await c.mailboxes();
    const mb = await c.open(boxesFound[1].path);
    const after = await c.uidsAfter(7);
    await c.uidsSince(new Date(NOW - 30 * DAY));
    const heads = await c.headers([8, 9]);
    const src = await c.source(8);
    await c.close();
    check(boxesFound.length === 2 && boxesFound[1].path === '[Gmail]/Spam' && boxesFound[1].name === 'Spam', 'INBOX + Spam found by the \\Junk special-use flag (Sent is not scanned)');
    check(calls.find((x) => x[0] === 'new')[1].secure === true && calls.find((x) => x[0] === 'new')[1].logger === false, 'TLS on, imapflow logger off (it would print addresses)');
    check(calls.filter((x) => x[0] === 'mailboxOpen').every((x) => x[2]?.readOnly === true) && mb.uidValidity === '5', 'every mailbox opened with { readOnly: true } (EXAMINE)');
    check(after.join() === '8,9' && calls.some((x) => x[0] === 'search' && x[1].uid === '8:*'), 'uidsAfter(7) → UID SEARCH 8:* (and drops ≤ 7)');
    const f = calls.find((x) => x[0] === 'fetch');
    check(f && Array.isArray(f[2].headers) && !('flags' in f[2]) && !('source' in f[2]) && f[3].uid === true && heads.length === 2, 'step 1 fetches only 5 header fields (no body, no flags)');
    const fo = calls.find((x) => x[0] === 'fetchOne');
    check(fo && fo[2].source === true && fo[3].uid === true && String(src) === 'raw', 'full source fetched only per matched candidate');
    const used = new Set(calls.map((x) => x[0]));
    check([...used].every((k) => ALLOWED.has(k)), 'only read commands used — no flag / move / delete / expunge / append', [...used].join(','));

    const req = createRequire(import.meta.url);
    const esm = path.join(path.dirname(req.resolve('imapflow/package.json')), 'dist/esm/commands');
    const fetchSrc = fs.readFileSync(path.join(esm, 'fetch.js'), 'utf8');
    const selectSrc = fs.readFileSync(path.join(esm, 'select.js'), 'utf8');
    check(/\.PEEK`/.test(fetchSrc) && /PEEK avoids marking messages as \\Seen/.test(fetchSrc), 'imapflow (installed) builds BODY.PEEK[…] for source/header fetches → never sets \\Seen');
    check(/!options\.readOnly \? 'SELECT' : 'EXAMINE'/.test(selectSrc), "imapflow (installed) sends EXAMINE when readOnly: true");
    const fake = imapClient.fakeImap();
    check((await fake.mailboxes()).length === 2 && (await fake.uidsSince(new Date())).length === 0, 'IMAP_FAKE mailbox is empty and healthy');
    check(imapClient.imapErrorCode({ authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED', response: 'secret text' }) === 'login failed (AUTHENTICATIONFAILED)', 'IMAP errors → status code only, never server text');
  }

  // ================================================================ 3. AI helpers
  origLog('\n— AI (fake Groq)');
  {
    groqCalls.length = 0;
    const r = await replyAi.classifyReply({ company: 'X', role: 'backend', mySubject: 'S', theirReply: `Please share your CTC. ${'y'.repeat(6000)}` });
    check(r.category === 'need_info' && r.deadline === null && groqCalls[0].input.theirReply.length === 4000, 'classify: category + reply clipped to 4,000 chars');
    check(Object.keys(groqCalls[0].input).join() === 'company,role,mySubject,theirReply', 'classify input = company, role, mySubject, theirReply only');
    check(groqCalls[0].raw.includes('Classify a reply to a job application email.') && groqCalls[0].raw.includes('Base everything ONLY on theirReply'), 'exact system prompt used');
    const a = await replyAi.classifyReply({ company: 'X', role: 'backend', mySubject: 'S', theirReply: 'We have received your application.' });
    check(a.category === 'auto_reply' && a.deadline === null, 'a non-date "deadline" → null');
    groqMode = 'badcat';
    const bad = await replyAi.classifyReply({ company: 'X', role: 'backend', mySubject: 'S', theirReply: 'hmm' }).catch((e) => e);
    check(bad instanceof groq.AiError && bad.code === 'FORMAT', 'unknown category → AiError (retried on a later check)');
    groqMode = 'ok';
    const me = { fullName: 'Aarav Mehta', phone: '+91 98765 43210', portfolio: 'https://aaravmehta.dev', github: 'github.com/aaravmehta', linkedin: '' };
    check(replyAi.checkReplyDraft('Hi, see https://evil.example/x and mail me at a@b.com. ' + 'word '.repeat(60), me).length === 2, 'draft check: unknown link + email address flagged');
    check(replyAi.checkReplyDraft('Hi, portfolio https://aaravmehta.dev/work ' + 'word '.repeat(60), me).length === 0, 'draft check: my own links allowed');
    groqCalls.length = 0;
    draftBodies = ['Too short.', `Hi,\n\nThank you for your reply. ${'I am happy to share more details. '.repeat(10)}My notice period is [fill this].\n\nThanks,\nAarav Mehta\n+91 98765 43210`];
    const d = await replyAi.draftReply({ company: 'Beta', role: 'backend', category: 'need_info', theirReply: 'Share CTC', me });
    check(d.needsFill && groqCalls.length === 2 && JSON.parse(groqCalls[1].raw).messages.at(-1).content.startsWith('Fix:'), 'draft: one "Fix:" retry, [fill this] → needsFill');
  }

  // ================================================================ 4. worker: first check
  origLog('\n— worker: first check (fake Gmail)');
  const uA = new mongoose.Types.ObjectId();
  const uB = new mongoose.Types.ObjectId();
  let order = 0;
  const SUBJ = 'Application for Backend Developer – Aarav Mehta';
  const mkSent = (user, company, email, daysAgo, mode, id) =>
    Job.create({ user, company, companyKey: company.toLowerCase().replace(/\W/g, ''), email, role: 'backend', status: 'sent', subject: SUBJ, body: `Hi ${company} Hiring Team,\n\nI am Aarav.`, order: ++order, sentAt: new Date(NOW - daysAgo * DAY), sentMode: mode, messageId: id });
  {
    const r0 = await rw.checkOnce();
    check(r0.skipped && imapLog.connects === 0, 'nothing sent yet → the inbox is not even opened');
  }
  const J1 = await mkSent(uA, 'Acme Test One', 'careers@acme-test-one.example', 2, 'test', '<m1-acme@gmail.com>');
  const J2 = await mkSent(uA, 'Beta Corp', 'hr@beta.example', 10, 'live', '<m2-beta@gmail.com>');
  const J3 = await mkSent(uA, 'Gamma Bounce', 'nobody@gamma.example', 1, 'live', '<m3-gamma@gmail.com>');
  const J4 = await mkSent(uA, 'Delta Old', 'jobs@delta.example', 70, 'live', '<m4-delta@gmail.com>');
  const J5 = await mkSent(uA, 'Epsilon Labs', 'talent@epsilon.example', 5, 'live', '<m5-eps@gmail.com>');
  const J6 = await mkSent(uA, 'Zeta Test', 'hr@zeta.example', 3, 'test', '<m6-zeta@gmail.com>');
  const JB = await mkSent(uB, 'Omega B', 'jobs@omega.example', 1, 'live', '<mb-omega@gmail.com>');
  await Profile.create({ user: uA, fullName: 'Aarav Mehta', senderEmail: 'aarav.personal@example.com', phone: '+91 98765 43210', portfolio: 'https://aaravmehta.dev', github: 'github.com/aaravmehta', summary: 'SUMMARY-SECRET about me', skills: ['SKILL-SECRET'], dailyLimit: 2 });

  const I = boxes.inbox;
  add(I, rfc822({ from: 'Private Friend <private.friend@example.org>', subject: 'SECRET-NEWSLETTER-XYZ', date: NOW - DAY, messageId: '<news-1@example.org>', body: 'PRIVATE-CONTENT-123 hello' }), NOW - DAY); // 1 unrelated
  add(I, rfc822({ from: 'Rajat Hiring <rajat.hiring@example.com>', subject: `Re: [TEST → careers@acme-test-one.example] ${SUBJ}`, date: NOW - DAY, messageId: '<r-acme-1@gmail.com>', inReplyTo: '<m1-acme@gmail.com>', references: '<m1-acme@gmail.com>', body: 'Hi Aarav,\n\nThanks for applying. Can we schedule a 30 minute call on Tuesday 25 Nov at 3 PM IST?\n\nRegards,\nRajat\n\nOn Thu, 20 Nov 2026 at 10:00, Aarav Mehta <sender.account@gmail.com>\nwrote:\n> Hi Acme Test One Hiring Team,\n> I am Aarav.' }), NOW - DAY); // 2 reply (In-Reply-To)
  add(I, rfc822({ from: 'HR <hr@beta.example>', subject: `RE: ${SUBJ}`, date: NOW - DAY, messageId: '<r-beta-1@beta.example>', inReplyTo: '<unknown-1@beta.example>', references: '<thread-0@beta.example> <m2-beta@gmail.com>', body: 'Hello Aarav,\nPlease share your current CTC and notice period.\n\nThanks\nHR\n\n________________________________\nFrom: Aarav Mehta <sender.account@gmail.com>\nSent: Monday, November 10, 2026 10:00 AM\nTo: hr@beta.example\nSubject: Application\n\nHi Beta Corp Hiring Team,' }), NOW - DAY); // 3 reply (References)
  add(I, rfc822({ from: 'Talent Team <talent@epsilon.example>', subject: 'Your application', date: NOW - DAY, messageId: '<auto-eps@epsilon.example>', body: `Thank you for applying. We have received your application and will get back to you. ${'Lorem ipsum. '.repeat(500)}` }), NOW - DAY); // 4 fallback (live send)
  add(I, dsn({ messageId: '<dsn-gamma@googlemail.com>', originalId: '<m3-gamma@gmail.com>', inReplyTo: '<m3-gamma@gmail.com>', recipient: 'nobody@gamma.example', date: NOW - 0.9 * DAY }), NOW - 0.9 * DAY); // 5 bounce of ours
  add(I, dsn({ messageId: '<dsn-personal@googlemail.com>', originalId: '<personal-123@gmail.com>', recipient: 'friend.private@example.net', note: 'PRIVATE-BOUNCE-456', date: NOW - DAY }), NOW - DAY); // 6 someone else's bounce
  add(I, rfc822({ from: 'jobs@delta.example', subject: 'Hello again', date: NOW - DAY, messageId: '<delta-late@delta.example>', body: 'DELTA-LATE text' }), NOW - DAY); // 7 fallback too late (70 days)
  add(I, rfc822({ from: 'Aarav <sender.account@gmail.com>', to: 'careers@acme-test-one.example', subject: SUBJ, date: NOW - 2 * DAY, messageId: '<m1-acme@gmail.com>', body: 'my own email' }), NOW - 2 * DAY); // 8 our own outgoing
  add(I, rfc822({ from: 'jobs@delta.example', subject: 'Re: old', date: NOW - 40 * DAY, messageId: '<delta-old-reply@delta.example>', inReplyTo: '<m4-delta@gmail.com>', body: 'OLD-REPLY-40-DAYS' }), NOW - 40 * DAY); // 9 older than 30 days
  add(I, rfc822({ from: 'hr@zeta.example', subject: 'Hi', date: NOW - DAY, messageId: '<zeta-1@zeta.example>', body: 'ZETA-TEXT' }), NOW - DAY); // 10 From = recipient of a TEST send
  add(I, dsn({ messageId: '<dsn-delay@googlemail.com>', originalId: '<m5-eps@gmail.com>', action: 'delayed', recipient: 'talent@epsilon.example', date: NOW - DAY }), NOW - DAY); // 11 delay notice
  add(boxes.spam, rfc822({ from: 'Omega Jobs <jobs@omega.example>', subject: 'Re: Application', date: NOW - 0.5 * DAY, messageId: '<r-omega@omega.example>', inReplyTo: '<mb-omega@gmail.com>', body: 'We liked your profile and would like to move forward. Our team will contact you soon.' }), NOW - 0.5 * DAY); // spam 1: user B
  add(boxes.spam, rfc822({ from: 'Win Big <promo@spam.example>', subject: 'SPAM-SECRET prize', date: NOW - DAY, messageId: '<promo@spam.example>', body: 'SPAM-BODY' }), NOW - DAY); // spam 2

  groqCalls.length = 0;
  logs.length = 0;
  const r1 = await rw.checkOnce();
  check(r1.scanned === 12 && r1.matched === 5 && r1.ignored === 7 && r1.stored === 5, 'counts: scanned 12, matched 5, ignored 7, stored 5', `got ${r1.scanned}/${r1.matched}/${r1.ignored}/${r1.stored}`);
  check(!imapLog.headerUids.includes('INBOX:9'), 'first run looks back 30 days only (a 40-day-old message is not even read)');
  check(['INBOX:1', 'INBOX:7', 'INBOX:8', 'INBOX:10', 'Spam:2'].every((k) => !imapLog.sources.includes(k)), 'non-matching mail: only headers read, body never fetched', imapLog.sources.join(' '));

  const threadOf = (job) => Thread.findOne({ job: job._id }).lean();
  const [t1, t2, t3, t5, tB] = await Promise.all([threadOf(J1), threadOf(J2), threadOf(J3), threadOf(J5), threadOf(JB)]);
  check(t1?.category === 'interview' && t1.deadline instanceof Date && t1.summary && t1.nextStep, 'In-Reply-To reply → interview + summary + nextStep + deadline');
  check(t2?.category === 'need_info', 'References-only reply (Outlook) → need_info');
  check(t5?.category === 'auto_reply' && t5.fromEmail === 'talent@epsilon.example', 'From-fallback (live send) → auto_reply');
  check(t3?.category === 'bounce' && !t3.classifyPending, 'bounce → thread category "bounce" (no AI)');
  check(tB?.category === 'positive' && String(tB.user) === String(uB), 'Spam folder scanned → user B gets their own thread');
  check(!(await threadOf(J4)) && !(await threadOf(J6)), 'no thread for the too-late fallback or the TEST-send fallback');
  const j3 = await Job.findById(J3._id).lean();
  check(j3.status === 'failed' && j3.error === rw.BOUNCE_ERROR && j3.bouncedAt instanceof Date && j3.replyCategory === 'bounce', 'bounced job → failed + "Email bounced…" + bouncedAt');
  check((await Job.findById(J5._id).lean()).status === 'sent', 'a "Delay" notice does not fail the job');
  const j1 = await Job.findById(J1._id).lean();
  check(j1.hasReply && j1.replyCategory === 'interview' && String(j1.replyThreadId) === String(t1._id), 'job gets hasReply, replyCategory, replyThreadId');

  const m1 = await Message.find({ thread: t1._id }).sort({ date: 1 }).lean();
  check(m1.length === 2 && m1[0].kind === 'original' && m1[0].direction === 'out' && m1[0].text.startsWith('Hi Acme Test One'), 'thread starts with my original email (out)');
  check(m1[1].text.includes('schedule a 30 minute call') && !/wrote:|^>|sender\.account|I am Aarav/m.test(m1[1].text), 'Gmail quoted history stripped from the stored reply');
  const m2 = await Message.findOne({ thread: t2._id, direction: 'in' }).lean();
  check(m2.text === 'Hello Aarav,\nPlease share your current CTC and notice period.\n\nThanks\nHR', 'Outlook quoted block stripped');
  const mB = await Message.findOne({ thread: tB._id, direction: 'in' }).lean();
  check(mB.mailbox === 'Spam' && mB.gmailUid === 1, 'message remembers mailbox + Gmail UID');

  const classify = groqCalls.filter((c) => c.kind === 'classify');
  check(classify.length === 4, '4 AI calls (bounce classified without AI)', `got ${classify.length}`);
  check(classify.every((c) => Object.keys(c.input).join() === 'company,role,mySubject,theirReply'), 'AI got only company, role, mySubject, theirReply');
  check(classify.every((c) => c.input.mySubject === SUBJ && c.input.theirReply.length <= 4000), 'AI got my ORIGINAL subject and ≤ 4,000 chars');
  const aiText = groqCalls.map((c) => c.raw).join('\n');
  check(!/@|m1-acme|PRIVATE|SECRET|ZETA|DELTA|SPAM-|friend|sender\.account/.test(aiText) && !aiText.includes(String(J1._id)), 'AI never saw an email address, id, or any unrelated mail');

  const everything = JSON.stringify(await Message.find().lean()) + JSON.stringify(await Thread.find().lean());
  check(!/PRIVATE|SECRET|SPAM-|ZETA|DELTA|OLD-REPLY|private\.friend|friend\.private|promo@|personal-123/.test(everything), 'nothing from unrelated mail stored (not even subject or sender)');
  const logText = logs.join('\n');
  check(!/PRIVATE|SECRET|SPAM|ZETA|DELTA|friend|promo|Rajat|schedule|CTC/.test(logText), 'logs carry no subject, body or sender of anything');
  check(!logs.filter((l) => l.startsWith('[replies]')).some((l) => l.includes('@')), 'reply-worker logs contain no email address at all');
  check(logs.some((l) => /^\[replies\] check · scanned 12 · matched 5 · ignored 7/.test(l)) && logs.some((l) => l.includes(`job ${J1._id}`)), 'logs = counts + job ids', logs.filter((l) => l.startsWith('[replies]'))[0]);
  const states = await ImapState.find().sort({ mailbox: 1 }).lean();
  check(states.length === 2 && states.find((s) => s.mailbox === 'INBOX').lastUid === 11 && states.find((s) => s.mailbox === '[Gmail]/Spam').lastUid === 2, 'last seen UID stored per mailbox (INBOX 11, Spam 2)');

  // ================================================================ 5. UID tracking
  origLog('\n— worker: UID tracking');
  {
    const before = { calls: groqCalls.length, sources: imapLog.sources.length, msgs: await Message.countDocuments() };
    const r2 = await rw.checkOnce();
    check(r2.scanned === 0 && r2.stored === 0 && groqCalls.length === before.calls && imapLog.sources.length === before.sources, 'second check: nothing new → nothing read, stored or sent to AI');

    add(I, rfc822({ from: 'Rajat Hiring <rajat.hiring@example.com>', subject: `Re: [TEST → careers@acme-test-one.example] ${SUBJ}`, date: NOW - 0.2 * DAY, messageId: '<r-acme-2@gmail.com>', inReplyTo: '<r-acme-1@gmail.com>', references: '<m1-acme@gmail.com> <r-acme-1@gmail.com>', body: 'Also please share your portfolio link.\n\n> earlier' }), NOW - 0.2 * DAY); // 12
    add(I, rfc822({ from: 'bank@private.example', subject: 'SECRET-OTP 1234', date: NOW - 0.1 * DAY, messageId: '<otp@private.example>', body: 'PRIVATE-OTP' }), NOW - 0.1 * DAY); // 13
    const r3 = await rw.checkOnce();
    const t1b = await threadOf(J1);
    check(r3.scanned === 2 && r3.stored === 1 && r3.ignored === 1, 'new mail: only UIDs after the last seen one (2 scanned, 1 stored)');
    check(t1b.category === 'need_info' && t1b.unread && (await Message.countDocuments({ thread: t1._id })) === 3, 'follow-up reply re-classifies the thread (interview → need_info)');

    const msgsBefore = await Message.countDocuments();
    const callsBefore = groqCalls.length;
    boxes.inbox.uidValidity = '101'; // Gmail renumbered INBOX
    const r4 = await rw.checkOnce();
    check(r4.scanned === 12 && r4.stored === 0 && (await Message.countDocuments()) === msgsBefore && groqCalls.length === callsBefore, 'UIDVALIDITY change → last 30 days re-read, nothing stored twice, no AI calls', `scanned ${r4.scanned}`);
    check(imapLog.sources.filter((s) => s === 'INBOX:2').length === 1, 'already-stored replies are not fetched again');
    check((await ImapState.findOne({ mailbox: 'INBOX' }).lean()).uidValidity === '101', 'new UIDVALIDITY remembered');
  }

  // ================================================================ 6. Groq daily limit → unclassified, retried later
  origLog('\n— worker: Groq daily limit');
  {
    add(I, rfc822({ from: 'Talent Team <talent@epsilon.example>', subject: 'Update', date: NOW - 0.05 * DAY, messageId: '<eps-2@epsilon.example>', inReplyTo: '<auto-eps@epsilon.example>', references: '<m5-eps@gmail.com>', body: 'We regret to inform you that we will not move ahead.' }), NOW - 0.05 * DAY); // 14
    groqMode = 'limit';
    const r5 = await rw.checkOnce();
    const t5b = await threadOf(J5);
    check(r5.stored === 1 && t5b.category === 'unclassified' && t5b.classifyPending, 'daily limit → reply stored as "unclassified"');
    check(dw.aiPausedUntil() instanceof Date && logs.some((l) => /Groq daily limit — 1 reply waits/.test(l)), 'shared AI pause set (drafts + finder + replies)');
    const calls = groqCalls.length;
    await rw.classifyPending();
    check(groqCalls.length === calls, 'while paused: no AI calls at all');
    dw.__resetDraftWorker(); // the limit resets
    groqMode = 'ok';
    const k = await rw.classifyPending();
    const t5c = await threadOf(J5);
    check(k.classified === 1 && t5c.category === 'rejected' && !t5c.classifyPending && (await Job.findById(J5._id).lean()).replyCategory === 'rejected', 'after the reset → classified (rejected)');
  }

  // ================================================================ 7. Gmail errors, check-now, status
  origLog('\n— check-now / status / errors');
  {
    clock += 2 * 60_000;
    rw.__setReplyDeps({ connect: async () => { throw Object.assign(new Error('Invalid credentials (Failure) SECRET-SERVER-TEXT'), { authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' }); } });
    const e = await rw.checkNow(uA).catch((x) => x);
    check(e.status === 502 && /AUTHENTICATIONFAILED/.test(e.message) && rw.getReplyStatus().error === 'login failed (AUTHENTICATIONFAILED)', 'Gmail login failure → status.error = code only');
    check(!logs.join('\n').includes('SECRET-SERVER-TEXT'), "server's error text never logged");
    rw.__setReplyDeps({ connect: fakeGmail });
    const tooSoon = await rw.checkNow(uA).catch((x) => x);
    check(tooSoon.status === 429, 'check-now twice within 60s → 429');
    clock += 61_000;
    add(I, rfc822({ from: 'HR <hr@beta.example>', subject: `RE: ${SUBJ}`, date: NOW - 0.01 * DAY, messageId: '<r-beta-2@beta.example>', references: '<m2-beta@gmail.com> <r-beta-1@beta.example>', body: 'Thanks. We would like to schedule an interview.' }), NOW - 0.01 * DAY); // 15
    const ok = await rw.checkNow(uA);
    const okB = await rw.checkNow(uB).catch((x) => x);
    check(ok.newReplies === 1 && okB.status === 429, 'check-now → { newReplies } for this user');
    const st = rw.getReplyStatus();
    check(st.enabled === true && st.lastCheckAt instanceof Date && !st.error && st.pollMinutes === env.REPLY_POLL_MINUTES, 'status: enabled, lastCheckAt, no error after recovery');
    check(logs.includes('[replies] Gmail check ok again'), 'recovery logged once');
    const started = rw.startReplyWorker({ firstDelayMs: 3_600_000 });
    check(started.enabled && rw.getReplyStatus().nextCheckAt instanceof Date, 'startReplyWorker schedules the first check (delayed)');
    rw.stopReplyWorker();
    check(rw.getReplyStatus().nextCheckAt === null, 'stopReplyWorker clears the timer');
  }

  // ================================================================ 8. API
  origLog('\n— API');
  {
    const resObj = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
    const call = async (fn, user, { params = {}, body = {}, query = {} } = {}) => {
      const res = resObj();
      try {
        await fn({ params, body, query, user: { _id: user } }, res);
      } catch (err) {
        return { statusCode: err.status || 500, body: { message: err.message } };
      }
      return res;
    };
    const t1 = await threadOf(J1);
    const t2 = await threadOf(J2);
    const t3 = await threadOf(J3);
    const t5 = await threadOf(J5);
    const tB = await threadOf(JB);

    const la = await call(ctl.listReplies, uA);
    check(la.body.threads.length === 4 && la.body.unread === 4 && la.body.threads.every((t) => t.messages.length === 1), 'GET /replies → own threads only (4), unread 4, last message each');
    check((await call(ctl.listReplies, uB)).body.threads.length === 1, 'user B sees only their thread');
    check((await call(ctl.listReplies, uA, { query: { filter: 'bounce' } })).body.threads.length === 1 && (await call(ctl.listReplies, uA, { query: { q: 'beta' } })).body.threads.length === 1, 'filter + search');
    check((await call(ctl.getThread, uA, { params: { id: String(tB._id) } })).statusCode === 404, "another user's thread → 404");
    const g = await call(ctl.getThread, uA, { params: { id: String(t1._id) } });
    check(g.body.thread.messages[0].kind === 'original' && g.body.thread.messages[0].from === 'me' && g.body.thread.messages.slice(1).every((m) => m.from === 'them'), 'GET /replies/:id → original first, then their replies');
    const rd = await call(ctl.markRead, uA, { params: { id: String(t1._id) }, body: { read: true } });
    check(rd.body.thread.unread === false && rd.body.unread === 3, 'PATCH read → { thread, unread }');
    await call(ctl.archiveThread, uA, { params: { id: String(t5._id) }, body: { archived: true } });
    check((await call(ctl.listReplies, uA)).body.threads.length === 3 && (await call(ctl.listReplies, uA, { query: { filter: 'archived' } })).body.threads.length === 1, 'PATCH archive hides it from the list');

    // AI draft
    groqCalls.length = 0;
    draftBodies = [`Hi,\n\nThank you for getting back to me. ${'I am glad to share the details you asked for. '.repeat(6)}My current CTC is [fill this] and my notice period is [fill this].\n\nThanks,\nAarav Mehta\n+91 98765 43210`];
    const ad = await call(ctl.aiDraft, uA, { params: { id: String(t2._id) } });
    check(ad.statusCode === 200 && ad.body.needsFill === true && ad.body.body.includes('[fill this]'), 'POST ai-draft → { body, needsFill }');
    const din = groqCalls[0].input;
    check(Object.keys(din).join() === 'company,role,category,theirReply,me' && Object.keys(din.me).join() === 'fullName,phone,portfolio,github,linkedin', 'AI draft input: company, role, category, their reply, name/phone/links only');
    check(!/SUMMARY-SECRET|SKILL-SECRET|aarav\.personal|@|m2-beta/.test(groqCalls[0].raw), 'AI draft never gets my summary, skills, emails or ids');
    check((await call(ctl.aiDraft, uA, { params: { id: String(t3._id) } })).statusCode === 409, 'no AI draft for a bounce');

    // send
    check((await call(ctl.sendReply, uA, { params: { id: String(t2._id) }, body: { body: 'CTC is [fill this]' } })).statusCode === 400, 'send refuses an unfilled [fill this]');
    check((await call(ctl.sendReply, uA, { params: { id: String(t2._id) }, body: { body: '   ' } })).statusCode === 400, 'send refuses an empty body');
    check((await call(ctl.sendReply, uA, { params: { id: String(t3._id) }, body: { body: 'hello' } })).statusCode === 409, 'send refuses a bounce thread');
    const s1 = await call(ctl.sendReply, uA, { params: { id: String(t1._id) }, body: { body: 'Hi Rajat,\n\nSure, here it is: https://aaravmehta.dev\n\nThanks,\nAarav' } });
    const m = sent.at(-1);
    check(s1.statusCode === 201 && m.to === env.SEND_TEST_TO, 'TEST mode → reply goes to SEND_TEST_TO only');
    check(m.subject === `Re: [TEST → careers@acme-test-one.example] ${SUBJ}`, '"Re: <subject>" (one Re:, keeps the [TEST → …] tag)', m.subject);
    check(m.inReplyTo === '<r-acme-2@gmail.com>' && m.references.includes('<m1-acme@gmail.com>') && m.references.at(-1) === '<r-acme-2@gmail.com>', 'In-Reply-To = their last message, References include my original');
    check(!('replyTo' in m) && m.html.includes('<a href="https://aaravmehta.dev">') && /^<[\w-]+@gmail\.com>$/.test(m.messageId), 'no Reply-To by default (their answer comes back to SMTP_USER), HTML links, our own Message-ID');
    const out = await Message.findOne({ thread: t1._id, kind: 'reply' }).lean();
    check(out && out.direction === 'out' && out.sentMode === 'test' && out.to === 'rajat.hiring@example.com' && s1.body.thread.messages.at(-1).from === 'me', 'stored as an "out" message on the thread');
    check(!(await Job.exists({ user: uA, status: { $in: ['queued', 'sending'] } })), 'not put in the job queue');

    const lastB = await Message.findOne({ thread: t2._id, direction: 'in' }).sort({ date: -1 }).lean();
    const { message: live, realTo } = ctl.buildReplyMessage({ mode: 'live', last: lastB, job: J2, profile: null, body: 'Hi' });
    check(live.to === 'hr@beta.example' && realTo === 'hr@beta.example' && live.subject === `Re: ${SUBJ}`, 'LIVE mode → to their address, "RE:" normalized to "Re: <subject>"', live.subject);
    const withReplyTo = ctl.buildReplyMessage({ mode: 'live', last: { ...lastB, replyTo: 'jobs-desk@beta.example' }, job: J2, profile: null, body: 'Hi' });
    check(withReplyTo.message.to === 'jobs-desk@beta.example', "their Reply-To header is respected");
    const own = ctl.buildReplyMessage({ mode: 'test', last: lastB, job: J2, profile: { replyToProfileEmail: true }, body: 'Hi', from: 'Riya.Own@gmail.com' });
    check(own.message.from.address === 'riya.own@gmail.com' && !('replyTo' in own.message) && own.message.inReplyTo === lastB.messageId, 'app reply: From = the given account, never a Reply-To, threading kept');
    const plain = ctl.buildReplyMessage({ mode: 'test', last: { ...lastB, subject: 'Re: Re: Fwd: Interview' }, job: J2, profile: null, body: 'Hi' });
    check(plain.message.subject === 'Re: [TEST → hr@beta.example] Interview' && plain.message.to === env.SEND_TEST_TO, 'TEST mode adds the [TEST → …] tag when missing, collapses Re: Re: Fwd:');

    const q = await sw.getQueueStatus(uA);
    check(q.sentLast24h === 1, 'app replies count toward the rolling daily limit (1 test reply in TEST mode)', `got ${q.sentLast24h}`);
    const s3 = await call(ctl.sendReply, uA, { params: { id: String(t1._id) }, body: { body: 'One more note.' } });
    const s4 = await call(ctl.sendReply, uA, { params: { id: String(t1._id) }, body: { body: 'And another.' } });
    check(s3.statusCode === 201 && s4.statusCode === 409 && /limit \(2\)/.test(s4.body.message), 'daily limit (2) reached → reply refused');

    // their reply to my app reply is matched too (References may only hold my reply's id)
    add(I, rfc822({ from: 'Rajat Hiring <rajat.hiring@example.com>', subject: 'Re: thanks', date: NOW + 60_000, messageId: '<r-acme-3@gmail.com>', inReplyTo: out.messageId, body: 'Great, talk soon.' }), NOW + 60_000);
    clock += 61_000;
    const r = await rw.checkNow(uA);
    check(r.newReplies === 1 && (await Message.countDocuments({ thread: t1._id, direction: 'in' })) === 3, "a reply to my app reply lands in the same thread");
    check((await call(ctl.status, uA)).body.enabled === true, 'GET /replies/status');
  }
} catch (err) {
  failed = err;
  origLog(`\n✖ test crashed: ${err.stack}`);
} finally {
  rw.stopReplyWorker();
  dw.__resetDraftWorker();
  await mongoose.connection.db.dropDatabase().catch(() => {});
  await mongoose.disconnect();
  fs.rmSync(UPLOADS, { recursive: true, force: true });
  console.log = origLog;
  console.log(`\n(${env.MONGO_URI.split('/').pop()} dropped after the run) · fake Groq calls: ${groqCalls.length} · fake SMTP sends: ${sent.length} · real network calls: 0`);
  console.log(`${pass} passed, ${fail} failed`);
}
process.exit(fail || failed ? 1 : 0);
