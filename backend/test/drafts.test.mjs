// AI drafts: groq.js client, draft.js prompt + validation, draftWorker.js queue.
// No real network calls (fetch is faked). Uses a throwaway local DB, dropped before AND after.
//   node test/drafts.test.mjs        (TEST_MONGO_URI overrides the DB)
process.env.GROQ_API_KEY = 'unit-test-fake-key-123';
process.env.GROQ_API_URL = 'http://fake.invalid/openai/v1/chat/completions';
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_drafts_test';
process.env.DRAFT_CONCURRENCY = '1';

const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
const groq = await import(`${SRC}/services/groq.js`);
const draft = await import(`${SRC}/services/draft.js`);
const worker = await import(`${SRC}/services/draftWorker.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fake Groq
const calls = [];
const logs = [];
let script = [];
let defaultResponder = null;
const res = (status, body, headers = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const ok = (data, usage = { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300 }) =>
  res(
    200,
    { model: env.GROQ_MODEL, choices: [{ finish_reason: 'stop', message: { content: typeof data === 'string' ? data : JSON.stringify(data) } }], usage },
    { 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': '997', 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '6700' },
  );
groq.__setGroqDeps({
  fetch: async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = script.shift() || defaultResponder;
    if (!next) throw new Error('fake fetch: no scripted response');
    return typeof next === 'function' ? next(JSON.parse(init.body)) : next;
  },
  sleep: async () => {},
  log: (line) => logs.push(line),
});
const reset = (...responses) => {
  calls.length = 0;
  logs.length = 0;
  script = responses;
};

const PROFILE = {
  fullName: 'Aarav Mehta',
  senderEmail: 'aarav.secret@gmail.com',
  phone: '+91 98765 43210',
  portfolio: 'https://aaravmehta.dev',
  github: 'github.com/aaravmehta',
  linkedin: '',
  summary: 'Full-stack JavaScript developer who builds React Native and MERN apps. I enjoy shipping clean, fast UIs.',
  skills: ['React Native', 'React', 'Node.js', 'Express', 'MongoDB'],
  projects: [
    { name: 'ShopEase', description: 'React Native shopping app with cart, payments and push notifications' },
    { name: 'TaskFlow', description: 'MERN task manager with JWT auth and REST APIs' },
    { name: 'DevBoard', description: 'React dashboard with charts and API integration' },
  ],
};
/** A valid draft for an EMPTY `about` (~96 words, the fixed company line) */
const goodBody = (company) =>
  `Hi ${company} Hiring Team,\n\nI'm Aarav Mehta. Full-stack JavaScript developer who builds React Native and MERN apps.\n\n` +
  `A few things I have built:\n- ShopEase: React Native shopping app with cart, payments and push notifications\n` +
  `- TaskFlow: MERN task manager with JWT auth and REST APIs\n- DevBoard: React dashboard with charts and API integration\n\n` +
  `I'd love to bring this experience to ${company}'s team.\n\n` +
  `My resume is attached.\nPortfolio: https://aaravmehta.dev\nGitHub: github.com/aaravmehta\n\n` +
  `Could we schedule a short call this week to talk about the role and how I can contribute from day one?\n\nThanks,\nAarav Mehta\n+91 98765 43210`;
const goodDraft = (company, role = 'React Native') => ({ subject: `Application for ${role} Developer – Aarav Mehta`, body: goodBody(company) });
const companyOf = (body) => JSON.parse(body.messages[1].content).company;

console.log('── groq.chatJSON');
{
  reset(ok({ subject: 'x', body: 'y' }));
  const r = await groq.chatJSON({ system: 'SYSTEM-SECRET-PROMPT', user: 'USER-SECRET' });
  const b = calls[0].body;
  check(r.data.subject === 'x' && r.usage.total === 1300, 'success → parsed JSON + usage');
  check(b.response_format?.type === 'json_object' && b.max_completion_tokens === 900 && b.temperature === 0.6, 'JSON mode, max_completion_tokens 900, temperature 0.6');
  check(b.reasoning_effort === 'low' && b.include_reasoning === false, 'gpt-oss: reasoning_effort low, include_reasoning false');
  check(calls[0].init.headers.Authorization === `Bearer ${env.GROQ_API_KEY}`, 'Bearer key sent in the header');
  check(logs.length === 1 && !logs[0].includes(env.GROQ_API_KEY) && !logs[0].includes('SECRET') && /tokens 1300/.test(logs[0]), 'log has model/status/ms/tokens, never key or prompt');
  check(r.rate.requestsPerDay === 1000 && r.rate.tokensLeftThisMinute === 6700, 'rate-limit headers read');
}
{
  reset(
    res(429, { error: { message: 'Rate limit reached on tokens per minute (TPM). Please try again in 7.5s.' } }, { 'retry-after': '8', 'x-ratelimit-remaining-requests': '900' }),
    res(429, { error: { message: 'Rate limit reached on tokens per minute (TPM). Please try again in 2s.' } }, { 'x-ratelimit-remaining-requests': '900' }),
    ok({ a: 1 }),
  );
  const slept = [];
  groq.__setGroqDeps({ sleep: async (ms) => slept.push(ms) });
  const r = await groq.chatJSON({ system: 's', user: 'u' });
  check(r.data.a === 1 && calls.length === 3 && slept[0] === 8250 && slept[1] === 2250, 'per-minute 429 ×2 → waits retry-after (+250ms), retries, succeeds');
  groq.__setGroqDeps({ sleep: async () => {} });
  const tpm = () => res(429, { error: { message: 'tokens per minute (TPM). Please try again in 1s.' } });
  reset(tpm(), tpm(), tpm());
  const e = await groq.chatJSON({ system: 's', user: 'u' }).catch((x) => x);
  check(e.code === 'RATE_LIMIT' && calls.length === 3, 'per-minute 429 ×3 → gives up after 3 tries');
}
{
  const now = Date.now();
  reset(res(429, { error: { message: 'Rate limit reached on tokens per day (TPD). Please try again in 1h2m3s.' } }));
  const e = await groq.chatJSON({ system: 's', user: 'u' }).catch((x) => x);
  check(e instanceof groq.AiLimitError && calls.length === 1 && Math.abs(e.resetAt - now - 3_723_000) < 2000, 'daily (TPD) 429 → AiLimitError, resetAt = now + 1h2m3s, no retry');
  reset(res(429, { error: { message: 'Rate limit reached.' } }, { 'x-ratelimit-remaining-requests': '0' }));
  check((await groq.chatJSON({ system: 's', user: 'u' }).catch((x) => x)) instanceof groq.AiLimitError, '429 with 0 requests left today → daily limit');
  reset(res(401, { error: { message: 'Invalid API Key' } }));
  const a = await groq.chatJSON({ system: 's', user: 'u' }).catch((x) => x);
  check(a instanceof groq.AiAuthError && a.message === 'GROQ_API_KEY is wrong', '401 → "GROQ_API_KEY is wrong"');
  reset(res(404, { error: { message: 'The model does not exist', code: 'model_not_found' } }));
  const m = await groq.chatJSON({ system: 's', user: 'u', model: 'nope-model' }).catch((x) => x);
  check(m.code === 'MODEL' && m.message.includes('nope-model'), 'unknown model → error with the model name');
  reset(ok('this is {not json'), ok({ fixed: true }));
  const f = await groq.chatJSON({ system: 's', user: 'u' });
  check(f.data.fixed && calls.length === 2 && f.usage.total === 2600, 'invalid JSON → one retry (usage summed)');
  reset(ok('nope'), ok('still nope'));
  check((await groq.chatJSON({ system: 's', user: 'u' }).catch((x) => x)) instanceof groq.AiFormatError, 'invalid JSON twice → AiFormatError');
  reset(res(400, { error: { message: 'Failed to generate JSON.', code: 'json_validate_failed', failed_generation: '{' } }), ok({ ok: 1 }));
  check((await groq.chatJSON({ system: 's', user: 'u' })).data.ok === 1 && calls.length === 2, '400 json_validate_failed → one retry');
  reset(res(503, 'x'), res(503, 'x'), res(503, 'x'));
  check((await groq.chatJSON({ system: 's', user: 'u' }).catch((x) => x)).code === 'UPSTREAM', '5xx ×3 → "Groq is down right now"');
  const ms = groq.parseDuration;
  check(ms('2m59.56s') === 179560 && ms('7.66s') === 7660 && ms('120ms') === 120 && ms('3') === 3000, 'parseDuration formats');
}

console.log('\n── draft.js');
const p = draft.profileInput(PROFILE);
const v = (d, company = 'Swiggy', about = '') => draft.validateDraft(draft.normalizeDraft(d), { company, about, profile: p });
{
  check(!JSON.stringify(draft.draftInput({ company: 'X', role: 'mern', about: '' }, PROFILE)).includes('aarav.secret'), 'AI input never contains the sender email');
  const keys = Object.keys(draft.draftInput({ company: 'X', role: 'mern', about: '', email: 'hr@x.com', _id: '1', user: '2' }, PROFILE));
  check(keys.join() === 'company,role,about,profile', 'AI input = { company, role, about, profile } only');
  const other = draft.exampleDraft(draft.profileInput({ fullName: 'Zoya Khan', projects: [{ name: 'Pixel', description: 'Android app' }] }));
  check(other.body.includes('Zoya Khan') && !other.body.includes('Aarav') && !other.body.includes('Portfolio'), 'example is built from the current profile; only links that exist');
  check(v(goodDraft('Swiggy')).length === 0, 'good draft → no problems');
  check(v(goodDraft('Swiggy'), 'Swiggy Pvt Ltd').length === 0, '"Swiggy Pvt Ltd" accepts "Swiggy" (name + fixed line)');
  check(v({ ...goodDraft('Swiggy'), body: goodBody('Zomato') }).some((x) => x.includes('company name')), 'missing company name → problem');
  check(v({ ...goodDraft('Swiggy'), subject: 'Hi' }).some((x) => x.includes('subject')), 'short subject → problem');
  check(v({ ...goodDraft('Swiggy'), body: goodBody('Swiggy').replace('Thanks,', 'Thanks, [Your Name]') }).some((x) => x.includes('placeholder')), '[Your Name] placeholder → problem');
  const links = v({ ...goodDraft('Swiggy'), body: `${goodBody('Swiggy')}\nhttps://linkedin.com/in/fake and me@aarav.io` });
  check(links.some((x) => x.includes('linkedin.com/in/fake') && x.includes('me@aarav.io')), 'invented link + email → problem');
  check(v({ ...goodDraft('Swiggy'), body: goodBody('Swiggy').replace('A few things', '**A few things**') }).some((x) => x.includes('markdown')), 'markdown → problem');
  const tech = v({ ...goodDraft('Swiggy'), body: goodBody('Swiggy').replace('JWT auth and REST APIs', 'JWT auth, REST APIs, Redux and Docker') });
  check(tech.some((x) => x.includes('"TaskFlow" mentions Redux, Docker')), 'bullet adds Redux + Docker (not in description/skills) → problem');
  const p2 = draft.profileInput({ ...PROFILE, skills: [...PROFILE.skills, 'Redux'] });
  const tech2 = draft.validateDraft(draft.normalizeDraft({ ...goodDraft('Swiggy'), body: goodBody('Swiggy').replace('JWT auth and REST APIs', 'JWT auth, REST APIs, Redux and Docker') }), { company: 'Swiggy', about: '', profile: p2 });
  check(tech2.length === 1 && tech2[0].includes('mentions Docker,'), 'Redux allowed once it is in skills; Docker still flagged');
  check(v({ ...goodDraft('Swiggy'), body: goodBody('Swiggy').replace('React dashboard', 'JavaScript dashboard') }).length === 0, '"JavaScript" is not mistaken for Java');
  const n = draft.normalizeDraft({ subject: '  A  b  ', body: 'x\r\n\r\n\r\n\r\ny  \r\n' });
  check(n.subject === 'A b' && n.body === 'x\n\ny', 'normalize: trim, \\r\\n → \\n, 3+ newlines → 2');
}
{
  // ---- Part 3 rules: 90–150 words (80–170 hard), fixed company line when about is empty, no praise
  const va = (body, about = '', company = 'Razorpay', prof = p) =>
    draft.validateDraft(draft.normalizeDraft({ subject: 'Application for Frontend Developer – Aarav Mehta', body }), { company, about, profile: prof });
  const FIXED = "I'd love to bring this experience to Razorpay's team.";
  check(va(goodBody('Razorpay')).length === 0, `about empty + the fixed line → OK`, `${draft.countWords(goodBody('Razorpay'))} words`);
  check(va(goodBody('Razorpay').replace(FIXED, 'I want to join Razorpay.')).some((x) => x.includes('must be exactly')), 'about empty + no fixed line → problem');
  const praise = va(goodBody('Razorpay').replace(FIXED, `${FIXED} I am impressed by Razorpay's reputation for reliable payment solutions.`));
  check(praise.some((x) => /remove: impressed, reputation, solutions/.test(x)), 'about empty + praise / claims → rejected', praise.join(' | '));
  const words = ['leader', 'leading', 'renowned', 'innovative', 'admire', 'mission', 'products', 'platform', 'customers', 'users', 'market', 'known for'];
  const caught = words.filter((w) => va(goodBody('Razorpay').replace('Could we', `Your ${w} matters. Could we`)).some((x) => x.includes('remove:')));
  check(caught.length === words.length, 'every listed claim word is rejected', `${caught.length}/${words.length}`);
  const pUsers = draft.profileInput({ ...PROFILE, summary: 'I build apps used by thousands of users.' });
  const quoted = va(goodBody('Razorpay').replace('Full-stack JavaScript developer who builds React Native and MERN apps.', 'I build apps used by thousands of users.'), '', 'Razorpay', pUsers);
  check(quoted.length === 0, "a claim word copied from the user's own profile is not flagged", quoted.join(' | '));
  const withAbout = va(goodBody('Swiggy').replace("I'd love to bring this experience to Swiggy's team.", 'Since Swiggy runs a food delivery app, I would like to help make ordering fast.'), 'Food delivery app', 'Swiggy');
  check(withAbout.length === 0, 'about given → one line based on it is fine (no fixed line needed)');
  check(va(goodBody('Razorpay').replace(FIXED, 'I\u2019d love to bring this experience to Razorpay\u2019s team.')).length === 0, 'curly apostrophes from the model are normalized before the exact match');
  const pad = (k) => ` ${Array.from({ length: k }, () => 'word').join(' ')}`;
  const base = draft.countWords(goodBody('Razorpay'));
  check(
    va(goodBody('Razorpay').replace('Could we', `Could${pad(170 - base)} we`)).length === 0 &&
      va(goodBody('Razorpay').replace('Could we', `Could${pad(171 - base)} we`)).some((x) => x.includes('90–150 words')),
    'hard limit 170 words (171 rejected)',
  );
  const short = goodBody('Razorpay').replace('Could we schedule a short call this week to talk about the role and how I can contribute from day one?', 'Call?');
  check(draft.countWords(short) < 80 && va(short).some((x) => x.includes('90–150 words')), 'under 80 words rejected', `${draft.countWords(short)} words`);
  check(/90–150 words/.test(draft.SYSTEM_PROMPT) && draft.SYSTEM_PROMPT.includes("I'd love to bring this experience to {company}'s team."), 'prompt: rule 4 = 90–150 words; rule 3 has the fixed line');
  check(draft.SYSTEM_PROMPT.includes('Describe each project ONLY with the words of its given description.'), 'prompt: rule 9 (projects only with their description)');
  const ex = draft.exampleDraft(p);
  check(draft.countWords(ex.body) >= 105 && draft.countWords(ex.body) <= 135 && ex.body.includes("I'd love to bring this experience to Swiggy's team.") && v(ex).length === 0, 'in-prompt example ~120 words with the fixed line, and it validates', `${draft.countWords(ex.body)} words`);
}
{
  reset(ok({ subject: 'Application for React Native Developer – Aarav Mehta', body: goodBody('Zomato') }), ok(goodDraft('Swiggy')));
  const d = await draft.buildDraft({ company: 'Swiggy', role: 'react-native', about: '' }, PROFILE);
  const retry = calls[1].body.messages;
  check(d.attempts === 2 && calls.length === 2 && d.usage.total === 2600, 'invalid draft → one retry, usage summed');
  check(retry.at(-1).content.startsWith('Fix: body must mention the company name "Swiggy"') && retry.at(-2).role === 'assistant', 'retry sends the previous output + "Fix: …"');
  reset(ok({ subject: 'x', body: 'y' }), ok({ subject: 'x', body: 'y' }));
  const e = await draft.buildDraft({ company: 'Swiggy', role: 'react-native', about: '' }, PROFILE).catch((x) => x);
  check(e instanceof draft.DraftInvalidError && draft.draftErrorMessage(e).startsWith('Could not write the draft'), 'still invalid → DraftInvalidError + error message');
}

console.log('\n── draftWorker (isolated DB)');
await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`(${mongoose.connection.name} dropped before the run)`);
await Job.init();
const userId = new mongoose.Types.ObjectId();
await Profile.create({ user: userId, ...PROFILE });
let order = 0;
const mk = (company, email, extra = {}) => Job.create({ user: userId, company, companyKey: company.toLowerCase(), email, role: 'react-native', order: ++order, ...extra });
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
};
const statuses = async () => Object.fromEntries((await Job.find({ user: userId }).sort({ order: 1 }).lean()).map((j) => [j.company, j.status]));
{
  const [a] = [await mk('Alpha', 'hr@alpha.com'), await mk('Beta', 'hr@beta.com')];
  await mk('NoEmail', '');
  defaultResponder = (body) => ok(goodDraft(companyOf(body)));
  reset();
  const r = await worker.enqueue(userId);
  check(r.started === 2 && (await statuses()).NoEmail === 'pending', 'enqueue takes only pending rows WITH email');
  await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'drafted' })) === 2);
  check(calls.map((c) => companyOf(c.body)).join() === 'Alpha,Beta', 'processed in order ascending (and the profile cache works for 2+ rows)');
  const A = await Job.findById(a._id);
  check(A.status === 'drafted' && A.subject && A.draftedAt && A.draftModel === env.GROQ_MODEL && A.error === '', 'drafted: subject, body, draftedAt, draftModel, error cleared');
  const st = await worker.getAiStatus(userId);
  check(st.enabled && st.draftsToday === 2 && st.queued === 0 && !st.busy, 'getAiStatus');
  await Job.deleteMany({ user: userId });
}
{
  defaultResponder = async (body) => {
    await sleep(400);
    return ok(goodDraft(companyOf(body)));
  };
  const d1 = await mk('DeleteMe', 'hr@deleteme.com');
  const e1 = await mk('EditMe', 'hr@editme.com');
  reset();
  await worker.enqueue(userId);
  await waitFor(async () => calls.length === 1);
  await Job.deleteOne({ _id: d1._id });
  await waitFor(async () => calls.length === 2);
  await Job.updateOne({ _id: e1._id }, { $set: { company: 'EditMe Changed', status: 'pending' } });
  await sleep(800);
  check(!(await Job.findById(d1._id)), 'deleted mid-draft → stays deleted, no crash');
  check((await Job.findById(e1._id)).status === 'pending', 'edited mid-draft → the old draft is discarded (edit wins)');
  await Job.deleteMany({ user: userId });
}
{
  const rows = [await mk('L1', 'a@l1.com'), await mk('L2', 'a@l2.com'), await mk('L3', 'a@l3.com')];
  reset(res(429, { error: { message: 'Rate limit reached on requests per day (RPD). Please try again in 2s.' } }));
  defaultResponder = null;
  await worker.enqueue(userId);
  await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'pending' })) === 3);
  await sleep(100);
  const after = await Job.find({ user: userId }).lean();
  check(calls.length === 1 && after.every((j) => /^Groq daily free limit used up — drafts resume on their own after the reset \(~\d\d:\d\d\)$/.test(j.error)), 'daily 429 → stops after 1 call, all rows pending with the limit message');
  const r = await worker.enqueue(userId);
  check(r.started === 0 && calls.length === 1 && Boolean((await worker.getAiStatus(userId)).pausedUntil), 'enqueue while paused → no call; pausedUntil shown');
  const now = await worker.draftNow(await Job.findById(rows[0]._id)).catch((x) => x);
  check(now.status === 503 && now.message.startsWith('Groq daily free limit'), 'regenerate while paused → 503 + limit message');
  defaultResponder = (body) => ok(goodDraft(companyOf(body)));
  check(await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'drafted' })) === 3, 12000), 'after resetAt (+5s) the worker resumes and drafts all of them');
  await Job.deleteMany({ user: userId });
}
{
  reset(res(401, { error: { message: 'Invalid API Key' } }));
  defaultResponder = null;
  await mk('K1', 'a@k1.com');
  await mk('K2', 'a@k2.com');
  await worker.enqueue(userId);
  await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'pending' })) === 2);
  check(calls.length === 1 && (await Job.find({ user: userId }).lean()).every((j) => j.error.includes('GROQ_API_KEY is wrong')), 'bad key → one call, every queued row gets the key message');
  await Job.updateMany({ user: userId }, { $set: { status: 'drafting', error: '' } });
  worker.__resetDraftWorker();
  defaultResponder = (body) => ok(goodDraft(companyOf(body)));
  reset();
  const rec = await worker.startDraftWorker();
  check(rec.recovered === 2 && rec.requeued === 2, 'startup: rows stuck in drafting → pending → re-queued');
  check(await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'drafted' })) === 2), 'recovered rows get drafted');
  await Job.deleteMany({ user: userId });
}

worker.__resetDraftWorker();
await mongoose.connection.db.dropDatabase();
await mongoose.disconnect();
console.log(`(test DB dropped after the run)\n\n${pass}/${pass + fail} passed (0 real Groq calls)`);
process.exit(fail ? 1 : 0);
