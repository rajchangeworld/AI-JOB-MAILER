// REAL email-finder smoke run — spends real Tavily credits and Groq calls (capped). Sends nothing.
//   cd backend && node scripts/smoke-finder.mjs
// Keys come from backend/.env (never printed). Uses its own throwaway DB, dropped before and after.
// Hard caps for the whole run: ≤ 12 Tavily credits and ≤ 6 Groq HTTP calls — any request beyond is refused.
// Companies (no email given): Freshworks (backend, "CRM software company"), BrowserStack (frontend), Postman (backend, "API platform").
process.env.MONGO_URI = process.env.SMOKE_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_finder_smoke';
const SRC = new URL('../src', import.meta.url).pathname;
const { env } = await import(`${SRC}/config/env.js`);
if (!env.FINDER_ENABLED) {
  console.log(`ABORT before any call: finder is off (Tavily key loaded: ${Boolean(env.TAVILY_API_KEY)}, Groq key loaded: ${Boolean(env.GROQ_API_KEY)})`);
  process.exit(2);
}
const groq = await import(`${SRC}/services/groq.js`);
const tavily = await import(`${SRC}/services/tavily.js`);
const fw = await import(`${SRC}/services/findWorker.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { AiUsage } = await import(`${SRC}/models/AiUsage.js`);
const { countWords } = await import(`${SRC}/services/draft.js`);
const { default: mongoose } = await import('mongoose');

const CAP = { tavilyCredits: 12, groqCalls: 6 };
const used = { tavilyCredits: 0, tavilyCalls: 0, groqCalls: 0, groqTokens: 0, refused: [] };
const logs = [];
tavily.__setTavilyDeps({
  fetch: async (url, init) => {
    if (used.tavilyCredits + 1 > CAP.tavilyCredits) {
      used.refused.push('tavily');
      throw new Error('CAP: Tavily credit cap reached — request refused');
    }
    used.tavilyCalls++;
    const res = await fetch(url, init);
    const j = await res.clone().json().catch(() => ({}));
    used.tavilyCredits += typeof j?.usage?.credits === 'number' ? j.usage.credits : 1;
    return res;
  },
  log: (l) => logs.push(l),
});
groq.__setGroqDeps({
  fetch: async (url, init) => {
    if (used.groqCalls + 1 > CAP.groqCalls) {
      used.refused.push('groq');
      throw new Error('CAP: Groq call cap reached — request refused');
    }
    used.groqCalls++;
    const res = await fetch(url, init);
    const j = await res.clone().json().catch(() => ({}));
    used.groqTokens += j?.usage?.total_tokens || 0;
    return res;
  },
  log: (l) => logs.push(l),
});

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
console.log(`throwaway DB ${mongoose.connection.name} dropped before the run`);
await Job.init();
await AiUsage.init();

const userId = new mongoose.Types.ObjectId();
await Profile.create({
  user: userId,
  fullName: 'Aarav Mehta',
  senderEmail: 'aarav.test@example.com',
  phone: '+91 98765 43210',
  portfolio: 'https://aaravmehta.dev',
  github: 'https://github.com/aaravmehta',
  summary: 'Full-stack JavaScript developer who builds React Native and MERN apps. I like clean, fast UIs and well-tested REST APIs.',
  skills: ['React Native', 'React', 'JavaScript', 'Node.js', 'Express', 'MongoDB', 'REST APIs'],
  projects: [
    { name: 'ShopEase', description: 'React Native shopping app for Android and iOS with cart, payments and push notifications' },
    { name: 'TaskFlow', description: 'MERN task manager with JWT auth, REST APIs and role-based access' },
    { name: 'DevBoard', description: 'React dashboard with charts and live API integration' },
  ],
});
const rows = [
  { company: 'Freshworks', role: 'backend', about: 'CRM software company' },
  { company: 'BrowserStack', role: 'frontend', about: '' },
  { company: 'Postman', role: 'backend', about: 'API platform' },
];
let order = 0;
for (const r of rows) await Job.create({ user: userId, ...r, companyKey: r.company.toLowerCase(), email: '', order: ++order });

// draft lines from the worker ("[draft] job <id> drafted · N words · T tokens · …") → per-company draft tokens
const draftLog = new Map();
const realLog = console.log;
console.log = (...a) => {
  const line = a.join(' ');
  const m = /^\[draft\] job ([a-f\d]{24}) .*?(\d+) tokens/.exec(line);
  if (m) draftLog.set(m[1], (draftLog.get(m[1]) || 0) + Number(m[2]));
  realLog(...a);
};
const traces = new Map();
fw.findEvents.on('result', (e) => traces.set(String(e.jobId), e));
const t0 = Date.now();
const q = await fw.enqueue(userId); // what POST /jobs/bulk does for rows without an email
console.log(`queued for finding: ${q.started}\n`);
for (;;) {
  const busy = await Job.countDocuments({ user: userId, status: { $in: ['finding', 'drafting'] } });
  if (!busy || Date.now() - t0 > 240_000) break;
  await new Promise((r) => setTimeout(r, 1000));
}

const jobs = await Job.find({ user: userId }).sort({ order: 1 }).lean();
for (const j of jobs) {
  const ev = traces.get(String(j._id));
  const t = ev?.result?.trace;
  console.log(`================ ${j.company} (${j.role}${j.about ? `, about: "${j.about}"` : ''})`);
  if (ev?.error) console.log(`ERROR: ${ev.error.message}`);
  if (t) {
    console.log(`domain: ${t.domain || '—'}  [${t.domainHow || 'not found'}]`);
    for (const step of t.domainSteps || []) console.log(`  · ${step}`);
    console.log(`domain candidates (job boards / social removed): ${t.domainCandidates.join(', ') || 'none'}`);
    console.log('email candidates (filtered, ranked):');
    for (const c of t.candidates) console.log(`  - ${c.email}  [class ${c.class}]  from ${c.sourceUrl}`);
    if (!t.candidates.length) console.log('  (none)');
    if (t.rejected?.length) console.log(`filtered out: ${t.rejected.join(', ')}`);
    console.log(`chosen: ${ev.result.email || '—'} · confidence ${ev.result.confidence || '—'} · reason: ${ev.result.reason || t.aiReason || '—'}`);
    console.log(`MX: ${t.mx === null ? 'not checked' : t.mx ? 'ok' : 'NO MX'} · Tavily: ${t.credits} credits (${t.tavilyCalls} calls) · Groq for finding: ${t.groq.calls} calls / ${t.groq.tokens} tokens`);
  }
  console.log(`final status: ${j.status}${j.error ? ` — ${j.error}` : ''}`);
  console.log(`email saved: ${j.email || '—'}${j.emailSource ? ` (source ${j.emailSource}, ${j.emailConfidence})` : ''}`);
  console.log(`draft: ${j.subject ? `"${j.subject}" · ${countWords(j.body)} words · ${draftLog.get(String(j._id)) || '?'} Groq tokens` : '—'}\n`);
}

const found = jobs.filter((j) => j.email).length;
console.log(`hit rate: ${found}/${jobs.length} companies got an email (${jobs.filter((j) => j.status === 'drafted').length} drafted)`);
const usage = await AiUsage.findOne({ service: 'tavily' }).lean();
console.log('---- totals');
console.log(`Tavily: ${used.tavilyCalls} calls · ${used.tavilyCredits} credits (AiUsage counter: ${usage?.credits ?? 0}) · cap ${CAP.tavilyCredits}`);
console.log(`Groq:   ${used.groqCalls} calls · ${used.groqTokens} tokens · cap ${CAP.groqCalls}`);
console.log(`refused by the caps: ${used.refused.length ? used.refused.join(', ') : 'none'}`);
console.log(`time: ${((Date.now() - t0) / 1000).toFixed(1)}s\n---- service logs (no content, no keys)\n${logs.join('\n')}`);
console.log(`key in logs: ${logs.some((l) => /tvly-|gsk_/.test(l)) ? 'YES ✗' : 'no ✓'}`);

fw.__resetFindWorker();
await mongoose.connection.db.dropDatabase();
console.log('throwaway DB dropped after the run');
await mongoose.disconnect();
process.exit(0);
