// Email finder: tavily.js client, emailFinder.js pipeline, findWorker.js queue.
// Fake Tavily + fake Groq + fake MX — no real calls. Throwaway local DB, dropped before AND after.
//   node test/finder.test.mjs        (TEST_MONGO_URI overrides the DB)
import { spawnSync } from 'node:child_process';

process.env.GROQ_API_KEY = 'unit-fake-groq';
process.env.GROQ_API_URL = 'http://fake.invalid/groq';
process.env.TAVILY_API_KEY = 'tvly-unit-fake';
process.env.TAVILY_API_URL = 'http://fake.invalid/tavily';
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_finder_test';
process.env.FIND_MAX_CREDITS = '4';
process.env.TAVILY_MONTHLY_CREDITS = '1000';

const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
const groq = await import(`${SRC}/services/groq.js`);
const tavily = await import(`${SRC}/services/tavily.js`);
const finder = await import(`${SRC}/services/emailFinder.js`);
const fw = await import(`${SRC}/services/findWorker.js`);
const dw = await import(`${SRC}/services/draftWorker.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { AiUsage, monthKey } = await import(`${SRC}/models/AiUsage.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

// ---------------------------------------------------------------- fake Tavily
const tCalls = [];
let tavilyHandler = null;
let tavilyDelay = 0;
tavily.__setTavilyDeps({
  fetch: async (url, init) => {
    const path = url.replace(env.TAVILY_API_URL, '');
    const body = JSON.parse(init.body);
    tCalls.push({ path, body, auth: init.headers.Authorization });
    if (tavilyDelay) await sleep(tavilyDelay);
    return tavilyHandler(path, body);
  },
  sleep: async () => {},
  log: () => {},
});
const result = (url, content = '', raw = '', title = '') => ({ url, title: title || url, content, raw_content: raw, score: 0.9 });
const searchOk = (results, credits = 1) => json(200, { query: 'q', results, usage: { credits }, images: [] });
const extractOk = (results, failed = [], credits = 1) => json(200, { results, failed_results: failed, usage: { credits } });

// ---------------------------------------------------------------- fake Groq (domain pick / email pick / draft)
const gCalls = [];
let domainAnswer = null;
let emailAnswer = null;
let groqLimit = false;
groq.__setGroqDeps({
  fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    gCalls.push(body);
    const sys = body.messages[0].content;
    const input = JSON.parse(body.messages.at(-1).content);
    if (groqLimit) return json(429, { error: { message: 'Rate limit reached on requests per day (RPD). Please try again in 2h.' } });
    let content;
    if (sys.startsWith("You pick a company's official website domain")) content = domainAnswer(input);
    else if (sys.startsWith('You pick the best email address')) content = emailAnswer(input);
    else {
      const p = input.profile;
      content = {
        subject: `Application for Backend Developer – ${p.fullName}`,
        body:
          `Hi ${input.company} Hiring Team,\n\nI'm ${p.fullName}. ${p.summary}\n\nA few things I have built:\n` +
          `- TaskFlow: MERN task manager with JWT auth and REST APIs\n- ShopEase: React Native shopping app with cart and payments\n\n` +
          `I'd love to bring this experience to ${input.company}'s team.\n\nMy resume is attached.\nGitHub: github.com/aaravmehta\n\n` +
          `Could we schedule a short call this week to discuss the Backend role and how I can contribute to the work from day one?\n\n` +
          `Thanks,\n${p.fullName}\n+91 98765 43210`,
      };
    }
    return json(200, { model: body.model, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 400, completion_tokens: 80, total_tokens: 480 } });
  },
  sleep: async () => {},
  log: () => {},
});

// ---------------------------------------------------------------- fake MX
const mxDomains = new Set(['acme.com', 'in.acme.com', 'freshworks.com', 'gamma.com', 'swiggy.in', 'slow.com']);
// fake DNS + homepages for the domain guess: domain → { title, finalUrl } (resolves), anything else → ENOTFOUND
const hosts = new Map();
const hostLookups = [];
finder.__setFinderDeps({
  resolveMx: async (d) => (mxDomains.has(d) ? [{ exchange: `mx.${d}`, priority: 10 }] : Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }))),
  resolveHost: async (d) => {
    hostLookups.push(d);
    return hosts.has(d) ? { address: '203.0.113.7' } : Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
  },
  fetchHomepage: async (url) => hosts.get(new URL(url).hostname) || null,
});
const reset = () => {
  tCalls.length = 0;
  gCalls.length = 0;
  hostLookups.length = 0;
  hosts.clear();
  tavilyDelay = 0;
  groqLimit = false;
};

console.log('── helpers');
{
  const d = finder.deobfuscate('Write to careers [at] acme [dot] com or jobs (at) acme.com, or hr AT acme DOT co DOT in.');
  check(d.includes('careers@acme.com') && d.includes('jobs@acme.com') && d.includes('hr@acme.co.in'), 'de-obfuscation: [at] [dot] / (at) / AT DOT');
  check(finder.extractEmails('Logo logo@2x.png icon@3x.webp. Mail careers@Acme.com.').map((x) => x.email).join() === 'careers@acme.com', 'image names (logo@2x.png) are not emails; lowercased');
  const ctx = finder.extractEmails(`${'x'.repeat(300)} send your CV to talent@acme.com and we reply ${'y'.repeat(300)}`)[0].context;
  check(ctx.length <= 220 && ctx.includes('send your CV to talent@acme.com'), '~200 chars of context kept');
  const cls = (e, u) => finder.emailClass(e, u);
  check(['support', 'sales', 'privacy', 'legal', 'noreply', 'no-reply', 'press', 'media', 'abuse', 'security', 'billing', 'accounts', 'grievance', 'compliance', 'investor', 'investors', 'ir', 'webmaster', 'admin'].every((x) => cls(`${x}@acme.com`) === null), 'deny list (support, sales, privacy, legal, noreply, press, media, abuse, security, billing, accounts, grievance, compliance, investor, ir, webmaster, admin)');
  check(cls('salesforce-team@acme.com') !== null && cls('hrishikesh@acme.com', 'https://acme.com/blog') === 4, "prefix rules don't over-match (salesforce-team, hrishikesh)");
  check(['careers', 'jobs', 'hiring', 'recruitment', 'talent.india', 'hr', 'people'].every((x) => cls(`${x}@acme.com`) === 1), 'careers / jobs / hiring / recruit* / talent / hr / people → class 1');
  check(cls('priya.sharma@acme.com', 'https://acme.com/careers') === 2 && cls('priya.sharma@acme.com', 'https://acme.com/blog') === 4, 'a person on a careers page → class 2, elsewhere → 4');
  check(['contact', 'info', 'hello'].every((x) => cls(`${x}@acme.com`) === 3), 'contact / info / hello → class 3 (last)');
  const found = new Map(
    [
      ['info@acme.com', 'https://acme.com/contact'],
      ['priya@acme.com', 'https://acme.com/careers'],
      ['jobs@acme.com', 'https://acme.com/'],
      ['careers@in.acme.com', 'https://in.acme.com/careers'],
      ['hr@other.com', 'https://acme.com/'],
      ['support@acme.com', 'https://acme.com/'],
    ].map(([email, sourceUrl]) => [email, { email, sourceUrl, context: '' }]),
  );
  check(finder.rankCandidates(found, 'acme.com').map((c) => c.email).join() === 'jobs@acme.com,careers@in.acme.com,priya@acme.com,info@acme.com', 'filter (other domain + deny dropped, subdomain kept) and priority order');
  // ---- fixes from the first real run (Freshworks / BrowserStack / Postman)
  check(cls('pr@freshworks.com', 'https://www.freshworks.com/careers') === null, 'pr@ (press relations) is on the deny list');
  const glued = finder.extractEmails('Call +1 (866) 832-3016sales@freshworks.com or 16careers@acme.com; agent007@acme.com').map((x) => x.email);
  check(glued.join() === 'sales@freshworks.com,careers@acme.com,agent007@acme.com', 'phone digits glued to a role address are stripped (16sales@ → sales@); agent007@ kept', glued.join());
  const news = 'https://ir.freshworks.com/news/news-details/2022/Freshworks-Career-ReStart-Program/default.aspx';
  check(!finder.isCareersPage(news) && cls('priya@freshworks.com', news) === 4, 'an investor-relations news post that mentions "Career" is not a careers page');
  check(['https://www.freshworks.com/company/careers/', 'https://careers.postman.com/jobs/1', 'https://acme.com/join-us'].every(finder.isCareersPage) && !finder.isCareersPage('https://acme.com/blog/careers-tips'), 'careers pages: /careers, careers. subdomain, /join-us — not /blog/careers-tips');
  const pick = finder.codePick(finder.rankCandidates(found, 'acme.com'));
  check(pick.email === 'jobs@acme.com' && pick.confidence === 'low', 'code pick (AI paused): best class, confidence one level lower');
}

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`\n(${mongoose.connection.name} dropped before the run)`);
await Job.init();
await AiUsage.init();
const userId = new mongoose.Types.ObjectId();
await Profile.create({
  user: userId,
  fullName: 'Aarav Mehta',
  senderEmail: 'aarav.secret@example.com',
  github: 'github.com/aaravmehta',
  summary: 'Backend developer who builds MERN apps.',
  skills: ['Node.js'],
  projects: [
    { name: 'TaskFlow', description: 'MERN task manager with JWT auth and REST APIs' },
    { name: 'ShopEase', description: 'React Native shopping app with cart and payments' },
  ],
});
let order = 0;
const mk = (company, extra = {}) => Job.create({ user: userId, company, companyKey: company.toLowerCase().replace(/\W/g, ''), email: '', role: 'backend', order: ++order, ...extra });

/** A small fake web: noisy domain search, a careers page with an obfuscated email */
const web = (company, domain, { emails = [`careers [at] ${domain.replace('.', ' [dot] ')}`], domainResults } = {}) => (path, body) => {
  if (path === '/search' && /official website/.test(body.query)) {
    return searchOk(
      domainResults || [
        result(`https://in.linkedin.com/company/${company}`),
        result(`https://www.glassdoor.co.in/${company}`),
        result(`https://en.wikipedia.org/wiki/${company}`),
        result(`https://www.${domain}/`, `${company} official site`),
        result(`https://www.crunchbase.com/organization/${company}`),
      ],
    );
  }
  if (path === '/search') return searchOk([result(`https://${domain}/careers`, `Join us. Email ${emails.join(' or ')}`, `Careers at ${company}. Write to ${emails.join(', ')}. Questions: support@${domain}`)]);
  if (path === '/extract') return extractOk([]);
  return json(404, {});
};
const firstCandidate = (confidence) => (input) => ({ email: input.candidates[0].email, sourceUrl: input.candidates[0].sourceUrl, confidence, reason: 'x' });

console.log('\n── findEmail pipeline');
{
  reset();
  const job = await mk('Acme');
  tavilyHandler = web('acme', 'acme.com');
  emailAnswer = firstCandidate('high');
  const r = await finder.findEmail(job);
  check(r.trace.domain === 'acme.com' && r.trace.domainHow === 'name match' && gCalls.length === 1, 'domain by name among noise sites (linkedin, glassdoor, wikipedia, crunchbase) → no Groq call for it');
  check(r.status === 'found' && r.email === 'careers@acme.com' && r.confidence === 'high' && r.sourceUrl === 'https://acme.com/careers', 'obfuscated careers address found; support@ filtered out');
  check(r.trace.credits === 2 && tCalls.length === 2, 'stops early once a hiring address is found (2 credits)');
  check(tCalls[1].body.include_domains?.[0] === 'acme.com' && tCalls[1].body.include_raw_content === 'text' && tCalls.every((c) => c.body.include_usage === true), 'same-domain search with raw content + include_usage');
  check(tCalls[0].auth === `Bearer ${env.TAVILY_API_KEY}`, 'Tavily auth: Authorization: Bearer <key>');
  const sent = JSON.stringify([...tCalls.map((c) => c.body), ...gCalls.map((c) => c.messages.slice(1))]);
  check(!/aarav|secret@|Mehta/i.test(sent) && !sent.includes(String(userId)) && !sent.includes(String(job._id)), 'nothing about the user (name / email / ids) is sent to Tavily or Groq');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Zeta Labs');
  tavilyHandler = web('zeta', 'gamma.com', { domainResults: [result('https://www.zetaglobal.com/'), result('https://gamma.com/zeta-labs', 'Zeta Labs by Gamma')] });
  domainAnswer = () => ({ domain: 'made-up-zeta.com', reason: 'guess' });
  const r = await finder.findEmail(job);
  check(r.status === 'not_found' && r.error === 'Company ki official website nahi mili' && gCalls.length === 1, 'unclear domain → Groq; a domain NOT in the list is rejected');
  reset();
  domainAnswer = () => ({ domain: 'gamma.com', reason: 'official page' });
  emailAnswer = firstCandidate('medium');
  const r2 = await finder.findEmail(job);
  check(r2.trace.domain === 'gamma.com' && r2.trace.domainHow.startsWith('AI:'), 'unclear domain → Groq picks one from the candidate list');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Acme');
  tavilyHandler = web('acme', 'acme.com');
  emailAnswer = () => ({ email: 'made.up@acme.com', sourceUrl: 'https://acme.com', confidence: 'high', reason: 'guessed' });
  const r = await finder.findEmail(job);
  check(r.status === 'not_found' && r.error === 'Public HR email nahi mila' && /not in the candidates/.test(r.trace.aiReason), 'AI returns an email NOT in candidates → rejected');
  reset();
  emailAnswer = () => ({ email: null, sourceUrl: null, confidence: 'low', reason: 'nothing for jobs' });
  check((await finder.findEmail(job)).error === 'Public HR email nahi mila', 'AI returns null → not_found');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Nomx');
  tavilyHandler = web('nomx', 'nomx.com');
  emailAnswer = firstCandidate('high');
  const r = await finder.findEmail(job);
  check(r.status === 'not_found' && r.error === 'Email ka domain mail receive nahi karta' && r.trace.mx === false, 'no MX record → not_found "domain mail receive nahi karta"');
  await Job.deleteMany({});
}
{
  reset();
  await mk('Swiggy', { email: 'careers@swiggy.in', status: 'drafted' });
  const job = await mk('Instamart');
  tavilyHandler = web('instamart', 'swiggy.in', { domainResults: [result('https://www.swiggy.in/instamart', 'Instamart')] });
  domainAnswer = () => ({ domain: 'swiggy.in', reason: 'Instamart is on swiggy.in' });
  emailAnswer = firstCandidate('high');
  const r = await finder.findEmail(job);
  check(r.status === 'skipped' && r.error === 'Ye email pehle se Swiggy ke liye list me hai — ek company ek email', 'email / domain already used by another row → skipped');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Empty');
  tavilyHandler = (path, body) => {
    if (/official website/.test(body.query || '')) return searchOk([result('https://empty.com/')]);
    if (path === '/extract') return extractOk([{ url: 'https://empty.com/contact', raw_content: 'No emails here' }], [{ url: 'https://empty.com/careers', error: '404' }], 1);
    return searchOk([result('https://empty.com/about', 'nothing', 'nothing')]);
  };
  const r = await finder.findEmail(job);
  const kinds = tCalls.map((c) => (c.path === '/extract' ? `extract(${c.body.urls.length})` : c.body.include_domains ? 'search(domain)' : /official/.test(c.body.query) ? 'search(website)' : 'search(broad)'));
  check(r.status === 'not_found' && r.trace.credits === 4 && kinds.join() === 'search(website),search(domain),extract(3),search(broad)', 'nothing found → website, domain search, extract ≤3 pages, broad search = 4 credits (the cap)', kinds.join(' → '));
  check(tCalls[2].body.urls.every((u) => u.startsWith('https://empty.com/')) && gCalls.length === 0, 'extract only same-domain pages; no candidates → no Groq call');
  reset();
  const r2 = await finder.findEmail(job, { maxCredits: 2 });
  check(r2.trace.credits === 2 && tCalls.length === 2, 'per-company credit cap respected (cap 2 → 2 calls)');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Acme');
  tavilyHandler = web('acme', 'acme.com', { emails: ['hello@acme.com'] });
  groqLimit = true;
  const r = await finder.findEmail(job);
  check(r.status === 'found' && r.email === 'hello@acme.com' && r.confidence === 'low' && Boolean(dw.aiPausedUntil()), 'Groq daily limit → code rules pick, confidence lowered, drafting paused too');
  dw.__resetDraftWorker();
  await Job.deleteMany({});
}

{
  // tavily.com / review sites are never the official domain; junk-only candidates don't stop the broad search
  reset();
  const job = await mk('Acme');
  tavilyHandler = (path, body) => {
    if (/official website/.test(body.query || '')) return searchOk([result('https://tavily.com/x'), result('https://www.trustpilot.com/review/acme.com'), result('https://www.techjockey.com/acme'), result('https://acme.com/')]);
    if (path === '/extract') return extractOk([]);
    if (body.include_domains) return searchOk([result('https://ir.acme.com/news/acme-career-week', 'Press: pr@acme.com, 16sales@acme.com, priya@acme.com')]);
    return searchOk([result('https://www.naukri.com/acme-jobs', 'Send CV to careers@acme.com')]);
  };
  emailAnswer = firstCandidate('medium');
  const r = await finder.findEmail(job);
  check(r.trace.domainCandidates.join() === 'acme.com', 'tavily.com / trustpilot / techjockey are not domain candidates', r.trace.domainCandidates.join());
  check(r.status === 'found' && r.email === 'careers@acme.com' && tCalls.some((c) => c.path === '/search' && !c.body.include_domains && !/official/.test(c.body.query)), 'only junk on the domain pages → broad search still runs and finds careers@', r.email);
  await Job.deleteMany({});
}

console.log('\n── domain fallback (B) + contact address rule (A)');
{
  check(finder.EMAIL_PROMPT.includes('If there is no hiring address, a general contact/info/hello address') && finder.EMAIL_PROMPT.includes('return it with confidence "low"'), 'A: email-pick prompt accepts contact/info/hello as "low" when there is no hiring address');
  reset();
  const job = await mk('Postman');
  tavilyHandler = web('postman', 'postman.com', { emails: ['info@postman.com'] });
  emailAnswer = (input) => ({ email: input.candidates[0].email, sourceUrl: input.candidates[0].sourceUrl, confidence: 'low', reason: 'only a general address' });
  mxDomains.add('postman.com');
  const r = await finder.findEmail(job);
  check(r.status === 'found' && r.email === 'info@postman.com' && r.confidence === 'low', 'A: info@ on the official domain is saved with confidence low');
  await Job.deleteMany({});
}
const missWeb = (extra = {}) => (path, body) => {
  if (/official website/.test(body.query || '')) return searchOk([result('https://tavily.com/x'), result('https://www.trustpilot.com/review/x'), result('https://boon.ai/x', 'Boon')]);
  if (path === '/extract') return extractOk([]);
  if (extra[body.query]) return searchOk(extra[body.query]);
  if (body.include_domains) return searchOk([result(`https://${body.include_domains[0]}/careers`, `Jobs: careers@${body.include_domains[0]}`, '')]);
  return searchOk([]);
};
{
  reset();
  const job = await mk('BrowserStack');
  hosts.set('browserstack.com', { title: 'BrowserStack | Most Reliable App &amp; Cross Browser Testing Platform', finalUrl: 'https://www.browserstack.com/' });
  mxDomains.add('browserstack.com');
  tavilyHandler = missWeb();
  emailAnswer = firstCandidate('high');
  const r = await finder.findEmail(job);
  check(r.trace.domain === 'browserstack.com' && /^DNS guess: browserstack\.com/.test(r.trace.domainHow), 'B: search misses → DNS guess <name>.com with the name in the homepage title', r.trace.domainHow);
  check(gCalls.length === 1 && !tCalls.some((c) => c.body.query === 'BrowserStack'), 'B: the free guess needs no Groq domain call and no extra search');
  check(r.status === 'found' && r.email === 'careers@browserstack.com', 'B: … and the email search then runs on that domain');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Cred');
  hosts.set('cred.com', { title: 'Cred', finalUrl: 'https://cred.com/' });
  tavilyHandler = missWeb();
  domainAnswer = () => ({ domain: null, reason: 'none' });
  const r = await finder.findEmail(job);
  check(hostLookups.length === 0 && r.trace.domainSteps.some((x) => /skipped \(name has fewer than 6 letters\)/.test(x)), 'B: short names (Cred) never get a DNS guess (no wrong cred.com)');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Nimbusflow');
  hosts.set('nimbusflow.com', { title: 'This domain is for sale', finalUrl: 'https://nimbusflow.com/' });
  tavilyHandler = missWeb({ Nimbusflow: [result('https://www.crunchbase.com/organization/nimbusflow'), result('https://nimbusflow.io/', 'Nimbusflow')] });
  domainAnswer = () => ({ domain: null, reason: 'no official site in the list' });
  emailAnswer = firstCandidate('high');
  mxDomains.add('nimbusflow.io');
  const r = await finder.findEmail(job);
  check(r.trace.domainSteps.some((x) => /nimbusflow\.com: homepage title "This domain is for sale" doesn't contain the name/.test(x)), 'B: a resolving domain whose title lacks the name is rejected (parked domain)');
  check(r.trace.domain === 'nimbusflow.io' && /^second search/.test(r.trace.domainHow) && tCalls[1].body.query === 'Nimbusflow' && !tCalls[1].body.include_domains, 'B: then ONE extra search for just the company name → name match', r.trace.domainHow);
  check(gCalls.filter((g) => g.messages[0].content.startsWith("You pick a company's official")).length === 1, 'B: the extra search adds no Groq call');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Quantumleaf');
  hosts.set('quantumleaf.io', { title: 'QuantumLeaf — build faster', finalUrl: 'https://quantumleaf.io/' });
  tavilyHandler = missWeb();
  const r = await finder.findEmail(job);
  check(r.trace.domain === 'quantumleaf.io' && hostLookups.join() === 'quantumleaf.com,quantumleaf.io', 'B: tries .com first, then .io (stops at the first match)', hostLookups.join(' → '));
  reset();
  const job2 = await mk('Acmewidgets');
  hosts.set('acmewidgets.in', { title: 'AcmeWidgets India', finalUrl: 'https://www.acmewidgets.com/en' });
  tavilyHandler = missWeb();
  const r2 = await finder.findEmail(job2);
  check(r2.trace.domain === 'acmewidgets.com', 'B: follows the homepage redirect to the main domain (acmewidgets.in → acmewidgets.com)');
  await Job.deleteMany({});
}
{
  reset();
  const job = await mk('Nowhereland');
  tavilyHandler = missWeb();
  domainAnswer = () => ({ domain: null, reason: 'none' });
  const r = await finder.findEmail(job);
  check(r.status === 'not_found' && r.error === 'Company ki official website nahi mili' && r.trace.credits === 2 && gCalls.length === 1, 'B: everything misses → "website nahi mili" after 2 credits, 1 Groq call');
  reset();
  domainAnswer = () => ({ domain: null, reason: 'none' });
  tavilyHandler = missWeb();
  const r2 = await finder.findEmail(job, { maxCredits: 1 });
  check(r2.trace.credits === 1 && tCalls.length === 1 && r2.status === 'not_found', 'B: the extra search respects the per-company credit cap');
  await Job.deleteMany({});
}

console.log('\n── findWorker');
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(40);
  }
  return false;
};
const st = async (company) => (await Job.findOne({ user: userId, company }).lean())?.status;
{
  reset();
  await AiUsage.deleteMany({});
  emailAnswer = firstCandidate('high');
  tavilyHandler = (path, body) => (/acme/i.test(JSON.stringify(body)) ? web('acme', 'acme.com')(path, body) : web('freshworks', 'freshworks.com')(path, body));
  await mk('Acme');
  await mk('Freshworks');
  await mk('HasEmail', { email: 'hr@hasemail.com' });
  const r = await fw.enqueue(userId);
  check(r.started === 2 && (await st('HasEmail')) !== 'finding', 'enqueue takes only pending rows WITHOUT email');
  check(await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'drafted' })) === 2, 10000), 'found → email saved → draft worker → drafted');
  const a = await Job.findOne({ user: userId, company: 'Acme' }).lean();
  check(a.email === 'careers@acme.com' && a.emailSource === 'https://acme.com/careers' && a.emailConfidence === 'high' && a.emailFoundAt, 'saved: email, emailSource (= source URL), emailConfidence, emailFoundAt');
  check((await AiUsage.findOne({ month: monthKey(), service: 'tavily' }).lean())?.credits === 4, 'credits stored in AiUsage (global, this month)');
  const s = await fw.getFinderStatus(userId);
  check(s.enabled && s.creditsUsedThisMonth === 4 && s.foundToday === 2 && s.monthlyBudget === 1000 && s.queued === 0, 'getFinderStatus');
  await Job.deleteMany({});
}
{
  reset();
  tavilyHandler = web('slow', 'slow.com');
  tavilyDelay = 300;
  const d = await mk('DeleteMe');
  const e = await mk('EditMe');
  await fw.enqueue(userId);
  await waitFor(async () => tCalls.length >= 1);
  await Job.deleteOne({ _id: d._id });
  await waitFor(async () => tCalls.length >= 3);
  await Job.updateOne({ _id: e._id }, { $set: { company: 'EditMe Renamed', status: 'pending' } });
  await sleep(1500);
  check(!(await Job.findById(d._id)), 'deleted while finding → stays deleted, no crash');
  const E = await Job.findById(e._id);
  check(E.status === 'pending' && !E.email, 'edited while finding → result discarded (edit wins)');
  await Job.deleteMany({});
}
{
  reset();
  await AiUsage.deleteMany({});
  await AiUsage.create({ month: monthKey(), service: 'tavily', credits: 998 });
  await mk('Budget1');
  await mk('Budget2');
  const r = await fw.enqueue(userId);
  const rows = await Job.find({ user: userId }).lean();
  check(r.started === 0 && tCalls.length === 0 && rows.every((j) => j.status === 'pending' && j.error === fw.TAVILY_LIMIT_MESSAGE), 'monthly budget: 998 used + 4 > 1000 → paused, no Tavily call, rows keep the limit message');
  const next = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);
  check((await fw.getFinderStatus(userId)).pausedUntil === next.toISOString(), 'paused until the 1st of next month');
  fw.__resetFindWorker();
  await Job.deleteMany({});
  await AiUsage.deleteMany({});
}
{
  reset();
  tavilyHandler = () => json(432, { detail: { error: "This request exceeds your plan's set usage limit." } });
  tavilyDelay = 100;
  for (const c of ['Out1', 'Out2', 'Out3']) await mk(c);
  await fw.enqueue(userId);
  await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'pending' })) === 3);
  await sleep(150);
  check(tCalls.length === 1 && (await Job.find({ user: userId }).lean()).every((j) => j.error === 'Tavily ki is mahine ki free limit poori — email khud daalo ya agle mahine'), 'Tavily 432 (plan limit) → 1 call, worker paused, all rows get the limit message');
  fw.__resetFindWorker();
  reset();
  tavilyHandler = () => json(401, { detail: { error: 'Unauthorized: missing or invalid API key.' } });
  await Job.updateMany({ user: userId }, { $set: { error: '' } });
  await fw.enqueue(userId);
  await waitFor(async () => (await Job.countDocuments({ user: userId, status: 'pending' })) === 3);
  await sleep(150);
  check(tCalls.length === 1 && (await Job.find({ user: userId }).lean()).every((j) => j.error.includes('TAVILY_API_KEY galat hai')), 'Tavily 401 → "TAVILY_API_KEY galat hai" on every queued row, 1 call');
  await Job.deleteMany({});
}
{
  reset();
  tavilyHandler = web('acme', 'acme.com');
  emailAnswer = firstCandidate('high');
  await mk('Acme', { status: 'finding' });
  fw.__resetFindWorker();
  const rec = await fw.startFindWorker();
  check(rec.recovered === 1 && rec.requeued === 1, 'startup: rows stuck in finding → pending → re-queued');
  check(await waitFor(async () => (await st('Acme')) === 'drafted', 10000), 'recovered row is found and drafted');
  await Job.deleteMany({});
}
{
  // finder off: a separate process with TAVILY_API_KEY unset (env is read once at start)
  const code = `
    process.env.MONGO_URI=${JSON.stringify(env.MONGO_URI)}; process.env.GROQ_API_KEY='x'; process.env.TAVILY_API_KEY='';
    const { env } = await import(${JSON.stringify(`${SRC}/config/env.js`)});
    const { default: mongoose } = await import('mongoose');
    const { Job } = await import(${JSON.stringify(`${SRC}/models/Job.js`)});
    const fw = await import(${JSON.stringify(`${SRC}/services/findWorker.js`)});
    await mongoose.connect(env.MONGO_URI);
    const u = new mongoose.Types.ObjectId();
    const j = await Job.create({ user: u, company: 'OffCo', companyKey: 'offco', role: 'backend', order: 1 });
    const r = await fw.enqueue(u);
    const after = await Job.findById(j._id).lean();
    console.log(JSON.stringify({ enabled: env.FINDER_ENABLED, r, status: after.status, error: after.error, statusEnabled: (await fw.getFinderStatus(u)).enabled }));
    await Job.deleteMany({ user: u }); await mongoose.disconnect();`;
  const out = spawnSync('node', ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', env: { ...process.env, TAVILY_API_KEY: '' } });
  const o = JSON.parse(out.stdout.trim().split('\n').pop());
  check(!o.enabled && o.r.started === 0 && o.status === 'pending' && o.error === 'Email finder off hai — backend/.env me TAVILY_API_KEY daalo' && !o.statusEnabled, 'finder off → rows stay pending with the message, no calls');
}

fw.__resetFindWorker();
dw.__resetDraftWorker();
await mongoose.connection.db.dropDatabase();
await mongoose.disconnect();
console.log(`(test DB dropped after the run)\n\n${pass}/${pass + fail} passed (0 real Tavily / Groq calls)`);
process.exit(fail ? 1 : 0);
