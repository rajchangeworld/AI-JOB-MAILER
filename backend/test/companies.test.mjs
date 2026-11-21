// Companies page: free-text roles, archive / delete, "Send again", Regenerate, automatic retries (drafts + finder).
// Fake Groq / Tavily / SMTP / DNS — no real calls and nothing leaves this machine. Throwaway local DB, dropped
// before AND after.   node test/companies.test.mjs        (TEST_MONGO_URI overrides the DB)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-companies-test-'));
// every outside service is pointed at a fake (shell values win over backend/.env)
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_companies_test';
process.env.UPLOAD_DIR = UPLOADS;
process.env.SEND_MODE = 'test';
process.env.SEND_TEST_TO = 'inbox.owner@example.com';
process.env.SMTP_USER = 'sender.account@gmail.com';
process.env.SMTP_PASS = 'fake-app-password';
process.env.GROQ_API_KEY = 'unit-fake-groq';
process.env.GROQ_API_URL = 'http://fake.invalid/groq';
process.env.TAVILY_API_KEY = 'tvly-unit-fake';
process.env.TAVILY_API_URL = 'http://fake.invalid/tavily';
process.env.FIND_MAX_CREDITS = '4';
process.env.TAVILY_MONTHLY_CREDITS = '1000';
process.env.DRAFT_CONCURRENCY = '1';
delete process.env.SEND_GAP_SECONDS_OVERRIDE;

const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
if (env.SEND_MODE !== 'test' || !env.GROQ_API_URL.includes('fake.invalid') || !env.TAVILY_API_URL.includes('fake.invalid')) {
  console.error('✖ refusing to run: not in TEST mode with fake API URLs');
  process.exit(1);
}
const groq = await import(`${SRC}/services/groq.js`);
const tavily = await import(`${SRC}/services/tavily.js`);
const finder = await import(`${SRC}/services/emailFinder.js`);
const fw = await import(`${SRC}/services/findWorker.js`);
const dw = await import(`${SRC}/services/draftWorker.js`);
const draft = await import(`${SRC}/services/draft.js`);
const rw = await import(`${SRC}/services/retryWorker.js`);
const sw = await import(`${SRC}/services/sendWorker.js`);
const ctl = await import(`${SRC}/controllers/jobs.controller.js`);
const roles = await import(`${SRC}/utils/role.js`);
const { migrateJobs } = await import(`${SRC}/models/migrate.js`);
const { Job, RETRY_DELAY_MS, DRAFT_AUTO_RETRIES, FIND_TOTAL_CREDITS } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { Thread } = await import(`${SRC}/models/Thread.js`);
const { Message } = await import(`${SRC}/models/Message.js`);
const { SendLog } = await import(`${SRC}/models/SendLog.js`);
const { SendQueue } = await import(`${SRC}/models/SendQueue.js`);
const { AiUsage, monthKey } = await import(`${SRC}/models/AiUsage.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
};
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const MIN = 60_000;
const HOUR = 60 * MIN;

// ---------------------------------------------------------------- fake Groq
const gCalls = []; // { body, input, system }
let groqScript = []; // one-shot responders, used first
let draftResponder = null; // (input) → Response
let domainAnswer = () => ({ domain: null, reason: 'none' });
let emailAnswer = () => ({ email: null, reason: 'none' });
const groqOk = (content) =>
  json(200, { model: env.GROQ_MODEL, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 900, completion_tokens: 200, total_tokens: 1100 } });
groq.__setGroqDeps({
  fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    const system = body.messages[0].content;
    const input = JSON.parse(body.messages[1].content);
    gCalls.push({ body, input, system });
    const next = groqScript.shift();
    if (next) return next(input, body);
    if (system.startsWith("You pick a company's official website domain")) return groqOk(domainAnswer(input));
    if (system.startsWith('You pick the best email address')) return groqOk(emailAnswer(input));
    if (!draftResponder) throw new Error('fake Groq: no draft responder');
    return draftResponder(input, body);
  },
  sleep: async () => {},
  log: () => {},
});
const draftCalls = () => gCalls.filter((c) => c.system.startsWith('You write short, genuine job application emails'));

// ---------------------------------------------------------------- fake Tavily + DNS
const tCalls = [];
let tavilyHandler = () => json(200, { results: [], usage: { credits: 1 } });
tavily.__setTavilyDeps({
  fetch: async (url, init) => {
    const p = url.replace(env.TAVILY_API_URL, '');
    const body = JSON.parse(init.body);
    tCalls.push({ path: p, body });
    return tavilyHandler(p, body);
  },
  sleep: async () => {},
  log: () => {},
});
finder.__setFinderDeps({
  resolveMx: async () => [{ exchange: 'mx.example', priority: 10 }],
  resolveHost: async () => Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
  fetchHomepage: async () => null,
});

// ---------------------------------------------------------------- fake SMTP (nothing is sent anywhere)
let clock = Date.parse('2026-11-21T10:00:00Z');
const sent = [];
sw.__setSendDeps({
  now: () => clock,
  send: async (m) => {
    sent.push({ ...m, at: clock });
    return { messageId: m.messageId, accepted: [m.to], rejected: [] };
  },
  verify: async () => ({ ok: true }),
  log: () => {},
  kick: () => {},
});

// ---------------------------------------------------------------- data helpers
const PROFILE = {
  fullName: 'Aarav Mehta',
  senderEmail: 'aarav.personal@example.com',
  phone: '+91 98765 43210',
  portfolio: 'https://aaravmehta.dev',
  github: 'github.com/aaravmehta',
  summary: 'Full-stack JavaScript developer who builds React Native and MERN apps.',
  skills: ['React Native', 'React', 'Node.js', 'Express', 'MongoDB'],
  projects: [
    { name: 'ShopEase', description: 'React Native shopping app with cart, payments and push notifications' },
    { name: 'TaskFlow', description: 'MERN task manager with JWT auth and REST APIs' },
    { name: 'DevBoard', description: 'React dashboard with charts and API integration' },
  ],
};
const ASKS = [
  'Could we schedule a short call this week to talk about the role and how I can contribute from day one?',
  'Would you be open to a quick call this week so I can walk you through my work and how I could help your team?',
  'If it helps, I would be glad to join a short call this week and show you any of these projects in more detail.',
];
/** A valid draft body for an EMPTY `about` (~96 words); `v` picks the closing ask (= a "different version") */
const goodBody = (company, v = 0) =>
  `Hi ${company} Hiring Team,\n\nI'm Aarav Mehta. Full-stack JavaScript developer who builds React Native and MERN apps.\n\n` +
  `A few things I have built:\n- ShopEase: React Native shopping app with cart, payments and push notifications\n` +
  `- TaskFlow: MERN task manager with JWT auth and REST APIs\n- DevBoard: React dashboard with charts and API integration\n\n` +
  `I'd love to bring this experience to ${company}'s team.\n\n` +
  `My resume is attached.\nPortfolio: https://aaravmehta.dev\nGitHub: github.com/aaravmehta\n\n${ASKS[v]}\n\nThanks,\nAarav Mehta\n+91 98765 43210`;
const goodDraft = (company, role, v = 0) => ({ subject: `Application for ${role} – Aarav Mehta`, body: goodBody(company, v) });

const resumeName = 'resume.pdf';
fs.writeFileSync(path.join(UPLOADS, resumeName), '%PDF-1.4\n%%EOF\n');
const mkUser = async (extra = {}) => {
  const user = new mongoose.Types.ObjectId();
  await Profile.create({
    user,
    ...PROFILE,
    dailyLimit: 400,
    gapMinutes: 3,
    resume: { originalName: 'Aarav_Mehta_Resume.pdf', fileName: resumeName, size: 15, uploadedAt: new Date() },
    ...extra,
  });
  return user;
};
let order = 0;
const key = (company) => company.toLowerCase().replace(/\W/g, '');
const mkJob = (user, company, extra = {}) =>
  Job.create({
    user,
    company,
    companyKey: key(company),
    email: `careers@${key(company)}.com`,
    role: 'Backend Developer',
    status: 'drafted',
    ...goodDraft(company, 'Backend Developer'),
    order: ++order,
    ...extra,
  });
const get = (id) => Job.findById(id).lean();

/** Run a controller like Express would → { status, body } (thrown ApiErrors become their status) */
async function call(fn, user, { id, body, query } = {}) {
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
    await fn({ params: { id: id === undefined ? undefined : String(id) }, user: { _id: user }, body: body ?? {}, query: query ?? {} }, res);
  } catch (e) {
    out.status = e.status || 500;
    out.body = { message: e.message, details: e.details };
  }
  return out;
}

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`(${mongoose.connection.name} dropped before the run)`);
await Promise.all([Job.init(), SendQueue.init(), Thread.init(), Message.init(), SendLog.init(), AiUsage.init()]);

// ================================================================ 1. role = free text
console.log('\n── role = free text');
{
  const { cleanRole, roleTitle } = roles;
  check(cleanRole('  Flutter   Developer ').role === 'Flutter Developer', 'trimmed, spaces collapsed: "Flutter Developer"');
  check(cleanRole('SDE-1 Backend').role === 'SDE-1 Backend' && cleanRole('UI/UX Intern').role === 'UI/UX Intern', 'any role kept exactly: "SDE-1 Backend", "UI/UX Intern"');
  check(
    cleanRole('rn').role === 'React Native Developer' && cleanRole('Full Stack').role === 'MERN Stack Developer' && cleanRole('FE').role === 'Frontend Developer',
    'a bare old shortcut (rn / full stack / fe) → its old title, so old pastes keep working',
  );
  check(cleanRole('React developer').role === 'React developer', 'longer text is never rewritten ("React developer" stays)');
  const e = (t) => cleanRole(t).error || '';
  check(
    e('') === 'Role is required' && e('x').includes('at least 2') && e('x'.repeat(81)).includes('max 80') && cleanRole('y'.repeat(80)).role?.length === 80 && e('--').includes('letters'),
    'validation: required, 2–80 characters, needs a letter or number',
  );
  check(roleTitle('mern') === 'MERN Stack Developer' && roleTitle('react-native') === 'React Native Developer' && roleTitle('Flutter Developer') === 'Flutter Developer', 'rows saved before (slug) → shown / drafted with their title');

  draftResponder = (input) => groqOk(goodDraft(input.company, input.role));
  const u = await mkUser();
  const p = await call(ctl.previewJobs, u, {
    body: {
      rows: [
        { company: 'Alpha', email: 'hr@alpha.com', role: 'Flutter Developer' },
        { company: 'Beta', role: 'SDE-1 Backend' },
        { company: 'Gamma', email: 'jobs@gamma.io', role: 'UI/UX Intern' },
        { company: 'Delta', role: 'x' },
        { company: 'Epsilon', role: '' },
      ],
    },
  });
  const r = p.body.rows;
  check(r.slice(0, 3).every((x) => x.result === 'new') && r.map((x) => x.role).slice(0, 3).join('|') === 'Flutter Developer|SDE-1 Backend|UI/UX Intern', 'preview: free-text roles are accepted as written');
  check(r[3].result === 'invalid' && r[3].field === 'role' && r[3].message.includes('at least 2') && r[4].message === 'Role is required', 'preview: too short / empty role → invalid with the reason');

  const b = await call(ctl.bulkCreate, u, { body: { rows: [{ company: 'Gamma', email: 'jobs@gamma.io', role: 'UI/UX Intern' }] } });
  check(b.status === 201 && b.body.jobs[0].role === 'UI/UX Intern', 'bulk add saves the exact role');
  const gamma = b.body.jobs[0].id;
  await waitFor(async () => (await get(gamma)).status === 'drafted');
  const dc = draftCalls().at(-1);
  check(dc?.input.role === 'UI/UX Intern' && dc.input.company === 'Gamma', 'the AI gets the exact role ("UI/UX Intern")');
  check((await get(gamma)).subject === 'Application for UI/UX Intern – Aarav Mehta', 'subject uses the exact role');
  check(!draft.SYSTEM_PROMPT.includes('frontend | backend | mern') && draft.SYSTEM_PROMPT.includes('Write the role exactly as given'), 'prompt: no fixed role list; "Write the role exactly as given"');

  const long = 'Senior Software Development Engineer II – Payments Platform (Backend)';
  const v = draft.validateDraft(draft.normalizeDraft(goodDraft('Acme', long)), { company: 'Acme', about: '', profile: draft.profileInput(PROFILE), role: long });
  check(v.length === 0, `a ${long.length}-character role still fits the subject check`);

  const up = await call(ctl.updateJob, u, { id: gamma, body: { role: 'z'.repeat(81) } });
  const up2 = await call(ctl.updateJob, u, { id: gamma, body: { role: '  Product   Designer ' } });
  check(up.status === 400 && up.body.details.role.includes('max 80') && up2.status === 200 && up2.body.job.role === 'Product Designer', 'edit: 81 characters → 400; "Product Designer" saved (trimmed)');
  check(up2.body.job.draftStale === true, 'edit: role changed on a drafted row → "Regenerate" hint (draftStale)');

  const old = await Job.create({ user: u, company: 'Legacy', companyKey: 'legacy', email: 'hr@legacy.com', role: 'mern', order: ++order });
  check(old.toPublic().role === 'MERN Stack Developer' && draft.draftInput(old, PROFILE).role === 'MERN Stack Developer', 'an old "mern" row → "MERN Stack Developer" in the app and in the prompt');
  await Job.deleteMany({ user: u });
}

// ================================================================ 2. archive + delete
console.log('\n── archive + delete');
{
  sw.__resetSendWorker({ smtpOk: true });
  const u = await mkUser();
  const drafted = await mkJob(u, 'Draftco');
  const queued = await mkJob(u, 'Queueco', { status: 'queued', queuedAt: new Date(clock) });
  const sending = await mkJob(u, 'Sendingco', { status: 'sending' });
  const sentRow = await mkJob(u, 'Sentco', { status: 'sent', sentMode: 'test', sentAt: new Date(clock - 10 * MIN) });
  const statsBefore = (await call(ctl.getStats, u)).body;

  const a = await call(ctl.archiveJob, u, { id: drafted._id, body: { archived: true } });
  check(a.status === 200 && a.body.job.archived === true && a.body.job.archivedAt, 'archive a drafted row → archived (date kept)');
  const list = (await call(ctl.listJobs, u)).body.jobs;
  check(list.length === 4 && list.find((j) => j.id === String(drafted._id)).archived, 'the API still lists archived rows (flagged) — only the app hides them');
  const statsAfter = (await call(ctl.getStats, u)).body;
  check(JSON.stringify(statsAfter) === JSON.stringify(statsBefore), 'counts (stats) are the same as before archiving');
  const un = await call(ctl.archiveJob, u, { id: drafted._id, body: { archived: false } });
  check(un.body.job.archived === false && un.body.job.archivedAt === null, 'unarchive → back in the list');

  const qa = await call(ctl.archiveJob, u, { id: queued._id, body: { archived: true } });
  const qd = await call(ctl.deleteJob, u, { id: queued._id });
  const sa = await call(ctl.archiveJob, u, { id: sending._id, body: { archived: true } });
  check(qa.status === 409 && qa.body.message.includes('Cancel it first') && qd.status === 409 && qd.body.message.includes('Cancel it first'), 'queued row: archive / delete → 409 "Cancel it first"');
  check(sa.status === 409 && sa.body.message.includes('being sent right now'), 'sending row: archive → 409');
  check((await call(ctl.archiveJob, u, { id: sentRow._id, body: { archived: true } })).body.job.archived, 'a sent row can be archived');

  // delete a sent row: its reply thread + messages go too; the send still counts toward today's limit
  const t = await Thread.create({ user: u, job: sentRow._id, company: 'Sentco' });
  await Message.create({ thread: t._id, user: u, direction: 'in', messageId: '<a1@sentco.com>', text: 'Thanks' });
  await Message.create({ thread: t._id, user: u, direction: 'out', kind: 'original', messageId: '<a0@gmail.com>' });
  const otherT = await Thread.create({ user: u, job: drafted._id, company: 'Draftco' });
  await Message.create({ thread: otherT._id, user: u, direction: 'in', messageId: '<b1@draftco.com>' });
  const before24h = (await sw.getQueueStatus(u)).sentLast24h;
  const d = await call(ctl.deleteJob, u, { id: sentRow._id });
  check(d.status === 200 && !(await get(sentRow._id)), 'delete a sent row → gone for good');
  check(!(await Thread.exists({ _id: t._id })) && (await Message.countDocuments({ thread: t._id })) === 0, '… with its reply thread and messages');
  check((await Thread.exists({ _id: otherT._id })) && (await Message.countDocuments({ thread: otherT._id })) === 1, "… another company's thread is untouched");
  check(before24h === 1 && (await sw.getQueueStatus(u)).sentLast24h === 1, 'the deleted send still counts in the 24h daily limit (SendLog)');

  // bulk: archive skips queued / sending rows with a reason
  const bulk = await call(ctl.bulkAction, u, { body: { action: 'archive', ids: [String(drafted._id), String(queued._id), String(sending._id)] } });
  check(bulk.body.done.join() === String(drafted._id) && bulk.body.skipped.length === 2 && bulk.body.skipped.every((s) => /Cancel it first|being sent/.test(s.reason)), 'bulk archive: queued / sending skipped with the reason');
  const bulkUn = await call(ctl.bulkAction, u, { body: { action: 'unarchive', ids: [String(drafted._id)] } });
  check(bulkUn.body.done.length === 1 && !(await get(drafted._id)).archived, 'bulk unarchive');
  const bad = await call(ctl.bulkAction, u, { body: { action: 'explode', ids: [String(drafted._id)] } });
  check(bad.status === 400, 'bulk: unknown action → 400');
  const bulkDel = await call(ctl.bulkAction, u, { body: { action: 'delete', ids: [String(drafted._id), String(queued._id)] } });
  check(bulkDel.body.done.join() === String(drafted._id) && !(await get(drafted._id)) && (await get(queued._id)).status === 'queued', 'bulk delete: deletes the drafted row, keeps the queued one');
  check(!(await Thread.exists({ _id: otherT._id })), 'bulk delete removes threads too');
  await Job.deleteMany({ user: u });
}
{
  // archived rows: sending + duplicate checks behave as before
  sw.__resetSendWorker({ smtpOk: true });
  sent.length = 0;
  const u = await mkUser();
  const arch = await mkJob(u, 'Archdraft', { archived: true, archivedAt: new Date() });
  const pv = await sw.previewSend(u);
  check(pv.willQueue === 1 && pv.archived === 1 && pv.warnings.some((w) => w.includes('1 archived draft is included')), 'Send all drafts: an archived draft is still included — the dialog says so');
  await sw.startSending(u);
  await sw.tick();
  check(sent.length === 1 && (await get(arch._id)).status === 'sent', 'archived draft is sent like any other row');
  await Job.updateOne({ _id: arch._id }, { $set: { sentMode: 'live' } });
  const again = await call(ctl.previewJobs, u, { body: { rows: [{ company: 'Archdraft', role: 'Backend Developer' }] } });
  check(again.body.rows[0].result === 'already_added', 'an archived company still counts as "already in the list"');
  const dupRow = await mkJob(u, 'Archdraft Labs', { email: 'jobs@archdraft.com' });
  clock += 4 * MIN;
  await sw.startSending(u);
  await sw.tick();
  check((await get(dupRow._id)).status === 'skipped' && sent.length === 1, 'an archived LIVE-sent company still blocks a second email (one email per company)');
  await Job.deleteMany({ user: u });
}

// ================================================================ 3. Send again
console.log('\n── Send again');
{
  sw.__resetSendWorker({ smtpOk: true });
  sent.length = 0;
  gCalls.length = 0;
  draftResponder = (input) => groqOk(goodDraft(input.company, input.role, input.previousDraft ? 1 : 0));
  const u = await mkUser({ dailyLimit: 2 });
  const orig = await mkJob(u, 'Swiggy', { email: 'careers@swiggy.in', status: 'sent', sentMode: 'live', sentAt: new Date(clock - HOUR), role: 'Flutter Developer' });
  const notSent = await mkJob(u, 'Notsent');
  check((await call(ctl.sendAgain, u, { id: notSent._id })).status === 409, 'Send again on a row that was not sent → 409');

  const r = await call(ctl.sendAgain, u, { id: orig._id });
  const copy = r.body.job;
  check(r.status === 201 && copy.allowDuplicate && copy.copyOf === String(orig._id) && copy.email === 'careers@swiggy.in' && copy.role === 'Flutter Developer', 'confirmed Send again → a new copy (allowDuplicate, copyOf, same email + role)');
  const c = await get(copy.id);
  check(c.companyKey === 'swiggy' && c.dupConfirmedAt && c.order > orig.order, 'copy: same company key, confirmation time saved, added at the bottom');
  check(await waitFor(async () => (await get(copy.id)).status === 'drafted'), 'copy gets a new AI draft → Draft ready');
  const dc = draftCalls().at(-1);
  check(dc.input.previousDraft?.body === orig.body && dc.body.temperature === draft.REGENERATE_TEMPERATURE && dc.system.includes('REGENERATE'), "the copy's draft is told not to repeat the email Swiggy already got");
  check((await get(copy.id)).body !== orig.body, 'copy text differs from the sent email');

  check((await call(ctl.sendAgain, u, { id: orig._id })).body.message?.includes('already waiting'), 'a second Send again while the copy is unsent → 409');
  const plain = await Job.create({ user: u, company: 'Swiggy', companyKey: 'swiggy', email: 'hr@swiggy.in', role: 'x1', order: ++order }).catch((x) => x);
  check(plain?.code === 11000, 'a normal (not confirmed) second Swiggy row is still blocked by the unique index');

  const editCo = await call(ctl.updateJob, u, { id: copy.id, body: { company: 'Zomato' } });
  const editMail = await call(ctl.updateJob, u, { id: copy.id, body: { email: 'jobs@swiggy.in' } });
  check(editCo.status === 409 && editMail.status === 200 && editMail.body.job.email === 'jobs@swiggy.in', "copy: company can't change; another address at the same company is fine");
  await mkJob(u, 'Zomato', { email: 'careers@zomato.com', status: 'sent', sentMode: 'live', sentAt: new Date(clock - 2 * HOUR) });
  const toOther = await call(ctl.updateJob, u, { id: copy.id, body: { email: 'hr@zomato.com' } });
  check(toOther.status === 409, "copy: an email of ANOTHER company that's in the list → 409");
  // the Zomato send also counts toward the limit — give the user room: limit 3
  await Profile.updateOne({ user: u }, { $set: { dailyLimit: 3 } });

  await Job.deleteOne({ _id: notSent._id }); // keep the queue to the rows this part is about
  const dupe = await mkJob(u, 'Instamart', { email: 'jobs@swiggy.in', order: 1 }); // NOT confirmed: same domain as Swiggy; first in the queue
  const pv = await sw.previewSend(u);
  check(pv.sendAgain === 1 && pv.warnings.some((w) => w === 'Send again (you confirmed it): Swiggy — already emailed before'), 'send dialog lists the confirmed Send again row');
  await sw.startSending(u);
  const extra = await mkJob(u, 'Later', { status: 'queued', queuedAt: new Date(clock) });
  // queue order: Instamart (not confirmed), the copy, Later
  for (let i = 0; i < 4; i++) {
    await sw.tick();
    clock += 1000;
  }
  const dRow = await get(dupe._id);
  check(dRow.status === 'skipped' && dRow.error.includes('one email per company'), 'Send all drafts never sends an unconfirmed duplicate (Instamart skipped)', `${dRow.status}: ${dRow.error}`);
  check((await get(copy.id)).status === 'sent', 'the confirmed copy is sent');
  check(sent.some((m) => m.subject.includes('[TEST → jobs@swiggy.in]')), '(TEST mode here — it went to the test inbox)');
  const q = await SendQueue.findOne({ user: u }).lean();
  check(q.nextSendAt && q.nextSendAt.getTime() - sent.at(-1).at === 3 * MIN, 'the 3 min gap applies after the copy');
  clock += 4 * MIN;
  await sw.tick();
  const qs = await sw.getQueueStatus(u);
  check(qs.paused && qs.pausedReason === 'daily_limit' && (await get(extra._id)).status === 'queued', 'the daily limit counts the copy too (limit 3 reached → paused, the next row waits)');

  // allowDuplicate without the confirmation → treated like any other row
  const forged = await Job.create({ user: u, company: 'Swiggy', companyKey: 'swiggy', email: 'careers@swiggy.in', role: 'x1', status: 'drafted', ...goodDraft('Swiggy', 'x1'), allowDuplicate: true, order: ++order });
  await Profile.updateOne({ user: u }, { $set: { dailyLimit: 100 } });
  await SendQueue.updateOne({ user: u }, { $set: { paused: false, pausedReason: null, nextSendAt: null } });
  await Job.updateMany({ user: u, status: 'queued' }, { $set: { status: 'drafted' } });
  await sw.startSending(u, { ids: [String(forged._id)] });
  await sw.tick();
  check((await get(forged._id)).status === 'skipped', 'allowDuplicate WITHOUT a confirmed Send again → still skipped');
  await Job.deleteMany({ user: u });
  await SendQueue.deleteMany({ user: u });
}

// ================================================================ 4. Regenerate
console.log('\n── Regenerate');
{
  dw.__resetDraftWorker();
  const u = await mkUser();
  const role = 'Flutter Developer';
  const j = await mkJob(u, 'Regenco', { role, ...goodDraft('Regenco', role, 0) });
  check(draft.sameDraftText('Hello,  World!\n', 'hello world') && !draft.sameDraftText('Hello world', 'Hello there'), 'same-text check ignores case, punctuation and spacing');

  gCalls.length = 0;
  draftResponder = (input) => groqOk(goodDraft(input.company, input.role, 1));
  const r1 = await call(ctl.regenerateDraft, u, { id: j._id });
  const c1 = draftCalls();
  check(r1.status === 200 && r1.body.job.body === goodBody('Regenco', 1) && r1.body.unchanged === false && c1.length === 1, 'regenerate → a new draft, shown right away (1 AI call)');
  check(c1[0].input.previousDraft?.body === goodBody('Regenco', 0) && c1[0].system.includes('Write a clearly DIFFERENT version'), 'the previous draft goes to the AI: "write a clearly different version (different opening and wording), same facts"');
  check(c1[0].body.temperature === 0.9 && draft.DRAFT_TEMPERATURE === 0.6, 'regenerate temperature 0.9 (normal drafts 0.6)');

  gCalls.length = 0;
  groqScript = [(input) => groqOk(goodDraft(input.company, input.role, 1)), (input) => groqOk(goodDraft(input.company, input.role, 2))];
  const r2 = await call(ctl.regenerateDraft, u, { id: j._id });
  check(draftCalls().length === 2 && r2.body.job.body === goodBody('Regenco', 2) && r2.body.unchanged === false, 'AI returns the same text → one more try → the different one is saved');

  gCalls.length = 0;
  draftResponder = (input) => groqOk(goodDraft(input.company, input.role, 2));
  const r3 = await call(ctl.regenerateDraft, u, { id: j._id });
  check(draftCalls().length === 2 && r3.body.unchanged === true, 'same text twice → stops after 2 tries and says so (unchanged: true)');

  const ed = await call(ctl.updateJob, u, { id: j._id, body: { body: `${goodBody('Regenco', 2)}\nP.S. edited by hand` } });
  check(ed.body.job.draftEdited === true, 'editing the draft by hand → draftEdited (the app asks before Regenerate)');
  draftResponder = (input) => groqOk(goodDraft(input.company, input.role, 0));
  const r4 = await call(ctl.regenerateDraft, u, { id: j._id });
  check(r4.body.job.draftEdited === false && r4.body.job.body === goodBody('Regenco', 0), 'a new AI draft clears draftEdited');

  gCalls.length = 0;
  const fresh = await mkJob(u, 'Freshco', { status: 'pending', subject: '', body: '' });
  await dw.enqueue(u, [String(fresh._id)]);
  await waitFor(async () => (await get(fresh._id)).status === 'drafted');
  const n = draftCalls().at(-1);
  check(n.body.temperature === 0.6 && !('previousDraft' in n.input) && !n.system.includes('REGENERATE'), 'a normal first draft: temperature 0.6, no previousDraft');

  await Job.updateOne({ _id: fresh._id }, { $set: { status: 'draft_failed', error: 'x' } });
  const r5 = await call(ctl.regenerateDraft, u, { id: fresh._id });
  check(r5.status === 200 && r5.body.job.status === 'drafted', 'regenerate also works on a "Draft failed" row');
  await Job.deleteMany({ user: u });
}

// ================================================================ 5. automatic retry: drafts
console.log('\n── auto-retry: AI drafts');
{
  dw.__resetDraftWorker();
  const u = await mkUser();
  const j = await mkJob(u, 'Retryco', { status: 'pending', subject: '', body: '' });
  gCalls.length = 0;
  draftResponder = () => groqOk({ subject: 'x', body: 'too short' }); // validator rejects it every time
  await dw.enqueue(u, [String(j._id)]);
  await waitFor(async () => (await get(j._id)).draftAttempts === 1);
  let row = await get(j._id);
  const wait = row.nextRetryAt.getTime() - Date.now();
  check(row.status === 'pending' && row.error.startsWith('Could not write the draft') && wait > RETRY_DELAY_MS - 2000 && wait <= RETRY_DELAY_MS, 'validator rejects the draft → "Retrying in 30s" (nextRetryAt saved in the DB)');
  check((await rw.runDueRetries(new Date())).drafts === 0 && (await get(j._id)).status === 'pending', 'before the 30s are over nothing happens');

  dw.__resetDraftWorker(); // like a backend restart: the timing lives in the DB, not in memory
  for (let i = 2; i <= DRAFT_AUTO_RETRIES + 1; i++) {
    const r = await rw.runDueRetries(new Date(Date.now() + RETRY_DELAY_MS + 1000));
    await waitFor(async () => (await get(j._id)).draftAttempts === i);
    if (i === 2) check(r.drafts === 1, 'after 30s (also after a restart) the retry worker drafts it again');
  }
  row = await get(j._id);
  check(row.status === 'draft_failed' && row.nextRetryAt === null && row.draftAttempts === DRAFT_AUTO_RETRIES + 1, `after ${DRAFT_AUTO_RETRIES} automatic retries → "Draft failed", no more retries`);
  check(draftCalls().length === 2 * (DRAFT_AUTO_RETRIES + 1), `1 try + ${DRAFT_AUTO_RETRIES} retries (each = draft + one "Fix:" call)`, `${draftCalls().length} AI calls`);
  check((await rw.runDueRetries(new Date(Date.now() + HOUR))).drafts === 0, '"Draft failed" is never retried automatically');

  draftResponder = (input) => groqOk(goodDraft(input.company, input.role));
  const t = await call(ctl.processJobs, u, { body: { ids: [String(j._id)] } });
  await waitFor(async () => (await get(j._id)).status === 'drafted');
  row = await get(j._id);
  check(t.body.drafting === 1 && row.status === 'drafted' && row.draftAttempts === 0 && row.nextRetryAt === null && row.error === '', '"Try again" → drafted; the counter starts over');

  // a retry that works
  const k = await mkJob(u, 'Flakyco', { status: 'pending', subject: '', body: '' });
  groqScript = [() => json(503, { error: { message: 'down' } }), () => json(503, { error: { message: 'down' } }), () => json(503, { error: { message: 'down' } })];
  await dw.enqueue(u, [String(k._id)]);
  await waitFor(async () => (await get(k._id)).draftAttempts === 1);
  check((await get(k._id)).error.includes('Groq is down'), 'Groq error (5xx) → retry scheduled too');
  await rw.runDueRetries(new Date(Date.now() + RETRY_DELAY_MS + 1000));
  await waitFor(async () => (await get(k._id)).status === 'drafted');
  row = await get(k._id);
  check(row.status === 'drafted' && row.draftAttempts === 0 && !row.nextRetryAt, 'Groq back → the retry drafts it, counter reset');

  // the daily limit: no 30s retries — wait for the reset
  const l = await mkJob(u, 'Limitco', { status: 'pending', subject: '', body: '' });
  groqScript = [() => json(429, { error: { message: 'Rate limit reached on requests per day (RPD). Please try again in 2h0m0s.' } })];
  await dw.enqueue(u, [String(l._id)]);
  await waitFor(async () => /daily free limit/.test((await get(l._id)).error));
  row = await get(l._id);
  const toReset = row.nextRetryAt.getTime() - Date.now();
  check(row.status === 'pending' && toReset > 2 * HOUR - MIN && toReset <= 2 * HOUR && /\(~\d\d:\d\d\)$/.test(row.error), 'Groq daily limit → next try at the reset time (shown in the message), not in 30s');
  check((await rw.runDueRetries(new Date(Date.now() + RETRY_DELAY_MS + 1000))).drafts === 0, 'no 30s retries during the daily limit');
  dw.__resetDraftWorker();
  const st = await dw.startDraftWorker();
  check(st.requeued === 0 && (await get(l._id)).status === 'pending', 'restart: a row waiting for the reset is not started early');
  draftResponder = (input) => groqOk(goodDraft(input.company, input.role));
  await rw.runDueRetries(new Date(Date.now() + 2 * HOUR + 1000));
  check(await waitFor(async () => (await get(l._id)).status === 'drafted'), 'at the reset time the retry worker drafts it');

  // a setting the user has to fix: no retries
  const a = await mkJob(u, 'Keyco', { status: 'pending', subject: '', body: '' });
  groqScript = [() => json(401, { error: { message: 'Invalid API Key' } })];
  await dw.enqueue(u, [String(a._id)]);
  await waitFor(async () => (await get(a._id)).error.includes('GROQ_API_KEY'));
  check((await get(a._id)).nextRetryAt === null, 'wrong GROQ_API_KEY → no automatic retry (it would fail the same way)');

  // an edit while a retry waits: the edit wins
  const e = await mkJob(u, 'Editco', { status: 'pending', subject: '', body: '', error: 'x', nextRetryAt: new Date(Date.now() + RETRY_DELAY_MS), draftAttempts: 2 });
  await call(ctl.updateJob, u, { id: e._id, body: { email: 'jobs@editco.com' } });
  await waitFor(async () => (await get(e._id)).status === 'drafted');
  check((await get(e._id)).nextRetryAt === null, 'email edited during the wait → drafted now, the scheduled retry is dropped');
  dw.__resetDraftWorker();
  await Job.deleteMany({ user: u });
}

// ================================================================ 6. automatic retry: email not found
console.log('\n── auto-retry: email not found');
const queriesOf = (calls) => calls.filter((c) => c.path === '/search').map((c) => `${c.body.query}${c.body.include_domains ? ` @${c.body.include_domains[0]}` : ''}`);
{
  fw.__resetFindWorker();
  await AiUsage.deleteMany({});
  const u = await mkUser();
  // NoMail Co: the website is found, but no email anywhere
  tavilyHandler = (p, body) => {
    if (p === '/extract') return json(200, { results: body.urls.map((url) => ({ url, raw_content: 'Nothing to see here.' })), failed_results: [], usage: { credits: 1 } });
    if (/nomail/i.test(body.query)) return json(200, { results: [{ url: 'https://nomailco.com/', title: 'NoMail Co', content: 'We build things.', raw_content: '' }], usage: { credits: 1 } });
    return json(200, { results: [{ url: 'https://www.linkedin.com/company/ghost', title: 'Ghost Co | LinkedIn', content: '', raw_content: '' }], usage: { credits: 1 } });
  };
  const nm = await mkJob(u, 'NoMail Co', { status: 'pending', email: '', subject: '', body: '' });
  tCalls.length = 0;
  await fw.enqueue(u, [String(nm._id)]);
  await waitFor(async () => (await get(nm._id)).findAttempts === 1);
  let row = await get(nm._id);
  const t1 = queriesOf(tCalls);
  check(row.status === 'not_found' && row.findCredits === 4 && row.findDomain === 'nomailco.com', 'try 1: not found, 4 credits, official domain remembered', t1.join(' · '));
  check(row.nextRetryAt && row.nextRetryAt.getTime() - Date.now() <= RETRY_DELAY_MS, 'not_found → retry in 30s (nextRetryAt in the DB)');

  tCalls.length = 0;
  await rw.runDueRetries(new Date(Date.now() + RETRY_DELAY_MS + 1000));
  await waitFor(async () => (await get(nm._id)).findAttempts === 2);
  const t2 = queriesOf(tCalls);
  row = await get(nm._id);
  check(t2[0] === 'NoMail Co hr email @nomailco.com' && !t2.some((q) => t1.includes(q)), 'try 2 searches differently ("<company> hr email"), nothing repeated', t2.join(' · '));
  check(!tCalls.some((c) => c.path === '/extract'), 'try 2: pages already read are not extracted again');
  check(row.status === 'not_found' && row.nextRetryAt && row.findCredits === 6, 'try 2: domain reused (no credits for it) → 6 credits so far, retry scheduled');

  tCalls.length = 0;
  await rw.runDueRetries(new Date(Date.now() + RETRY_DELAY_MS + 1000));
  await waitFor(async () => (await get(nm._id)).findAttempts === 3);
  const t3 = queriesOf(tCalls);
  row = await get(nm._id);
  check(t3[0] === 'NoMail Co jobs contact @nomailco.com' && !t3.some((q) => [...t1, ...t2].includes(q)), 'try 3: "<company> jobs contact" — again a new search', t3.join(' · '));
  check(row.findCredits <= FIND_TOTAL_CREDITS && row.findCredits === 8, `all automatic tries together: ${FIND_TOTAL_CREDITS} credits max`, `${row.findCredits} used`);
  check(row.status === 'not_found' && row.nextRetryAt === null && row.findAttempts === 3, 'after 3 tries: "Email not found", no more automatic retries');

  // manual "Find again": always allowed, one more NEW search, no automatic retry after it
  tCalls.length = 0;
  const fa = await call(ctl.findAgain, u, { id: nm._id });
  await waitFor(async () => (await get(nm._id)).findAttempts === 4);
  const t4 = queriesOf(tCalls);
  row = await get(nm._id);
  check(fa.status === 200 && t4.length > 0 && !t4.some((q) => [...t1, ...t2, ...t3].includes(q)), 'Find again (manual) runs searches not used before', t4.join(' · '));
  check(row.status === 'not_found' && row.nextRetryAt === null && row.findManual === false, 'manual search → no automatic retry after it');

  // Ghost Co: no website found — each try asks for the website in other words
  const gh = await mkJob(u, 'Ghost Co', { status: 'pending', email: '', subject: '', body: '' });
  const all = [];
  for (let i = 1; i <= 3; i++) {
    tCalls.length = 0;
    if (i === 1) await fw.enqueue(u, [String(gh._id)]);
    else await rw.runDueRetries(new Date(Date.now() + RETRY_DELAY_MS + 1000));
    await waitFor(async () => (await get(gh._id)).findAttempts === i);
    all.push(...queriesOf(tCalls));
  }
  row = await get(gh._id);
  check(new Set(all).size === all.length && all.length === 6, 'no website: 3 tries × 2 searches, all different', all.join(' · '));
  check(row.error === 'Official company website not found' && row.nextRetryAt === null && row.findCredits === 6, 'website not found after 3 tries → stops (6 credits)');

  // the month's Tavily budget is low (< 50 left): no automatic retry, only the manual button
  await AiUsage.updateOne({ month: monthKey(), service: 'tavily' }, { $set: { credits: 1000 - 45 } }, { upsert: true });
  const low = await mkJob(u, 'Lowbudget Co', { status: 'pending', email: '', subject: '', body: '' });
  await fw.enqueue(u, [String(low._id)]);
  await waitFor(async () => (await get(low._id)).findAttempts === 1);
  row = await get(low._id);
  check(row.status === 'not_found' && row.nextRetryAt === null && /auto-retry off: only \d+ Tavily credits left this month/.test(row.error), 'under 50 credits left this month → no automatic retry (message says why)', row.error);
  check(fw.nextFindRetry({ manual: false, attempts: 1, creditsUsed: 2, monthlyLeft: 50 }).nextRetryAt !== null && fw.nextFindRetry({ manual: false, attempts: 1, creditsUsed: 8, monthlyLeft: 900 }).nextRetryAt === null, 'retry rule: 50 left is enough; a company that used 8 credits is not retried');
  await AiUsage.deleteMany({});

  // an email typed in during the wait wins
  const ty = await mkJob(u, 'Typed Co', { status: 'not_found', email: '', subject: '', body: '', nextRetryAt: new Date(Date.now() + RETRY_DELAY_MS), findAttempts: 1 });
  draftResponder = (input) => groqOk(goodDraft(input.company, input.role));
  await call(ctl.updateJob, u, { id: ty._id, body: { email: 'hr@typedco.com' } });
  await waitFor(async () => (await get(ty._id)).status === 'drafted');
  row = await get(ty._id);
  check(row.status === 'drafted' && row.nextRetryAt === null, 'email added by hand during the wait → drafted, no search');
  check((await rw.runDueRetries(new Date(Date.now() + HOUR))).finds === 0, 'nothing left to retry');
  fw.__resetFindWorker();
  await Job.deleteMany({ user: u });
}

// ================================================================ 7. migration (old unique index → Send again copies allowed)
console.log('\n── migration');
{
  await Job.collection.drop().catch(() => {});
  await Job.collection.createIndex({ user: 1, companyKey: 1 }, { unique: true }); // the old index
  const u = new mongoose.Types.ObjectId();
  const at = new Date('2026-11-01T00:00:00Z');
  await Job.collection.insertMany([
    { user: u, company: 'Oldco', companyKey: 'oldco', email: 'hr@oldco.com', role: 'mern', status: 'sent', order: 1, createdAt: at, updatedAt: at },
    { user: u, company: 'Old Two', companyKey: 'oldtwo', email: '', role: 'frontend', status: 'pending', order: 2, createdAt: at, updatedAt: at },
  ]);
  const m = await migrateJobs();
  const names = (await Job.collection.indexes()).map((i) => i.name);
  check(m.droppedOldIndex && m.flagged === 2 && names.includes('one_row_per_company') && !names.includes('user_1_companyKey_1'), 'old unique index dropped, new partial one created, old rows flagged');
  check((await Job.findOne({ companyKey: 'oldco' }).lean()).updatedAt.getTime() === at.getTime(), 'migration does not touch updatedAt');
  const cp = await Job.create({ user: u, company: 'Oldco', companyKey: 'oldco', email: 'hr@oldco.com', role: 'mern', order: 3, allowDuplicate: true, copyOf: new mongoose.Types.ObjectId(), dupConfirmedAt: new Date() }).catch((x) => x);
  const dup = await Job.create({ user: u, company: 'Oldco', companyKey: 'oldco', email: 'x@oldco.com', role: 'mern', order: 4 }).catch((x) => x);
  check(cp?.allowDuplicate === true && dup?.code === 11000, 'after it: a confirmed copy can be saved, a plain duplicate still cannot');
  const m2 = await migrateJobs();
  check(!m2.droppedOldIndex && m2.flagged === 0, 'running it again changes nothing');
}

dw.__resetDraftWorker();
fw.__resetFindWorker();
sw.__resetSendWorker();
await mongoose.connection.db.dropDatabase();
await mongoose.disconnect();
fs.rmSync(UPLOADS, { recursive: true, force: true });
console.log(`(test DB dropped after the run)\n\n${pass}/${pass + fail} passed (0 real Groq / Tavily calls, 0 real emails)`);
process.exit(fail ? 1 : 0);
