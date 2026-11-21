// Companies page helpers, pure functions — no browser, no network.   npm test
import { cleanRole, looksLikeRole, roleSuggestions, roleTitle, ROLE_SUGGESTIONS } from '../src/utils/role.js';
import { normalizeCsv, parseBulkText, parseLine } from '../src/utils/parseInput.js';
import { busyReason, isLocked, isOlderVersion, retryInfo, sentDate } from '../src/utils/jobs.js';
import { createRequestGate } from '../src/utils/requestGate.js';
import { SAMPLE_INPUT, STATUS } from '../src/utils/constants.js';

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};

console.log('── role = free text');
check(cleanRole('  Flutter   Developer ').role === 'Flutter Developer', 'trimmed + spaces collapsed');
check(['SDE-1 Backend', 'UI/UX Intern', 'Growth Hacker'].every((r) => cleanRole(r).role === r), 'any role is kept as written');
check(cleanRole('rn').role === 'React Native Developer' && cleanRole('fe').role === 'Frontend Developer', 'bare old shortcuts → old titles (same as the backend)');
check(
  cleanRole('').error === 'Role is required' && /at least 2/.test(cleanRole('x').error) && /max 80/.test(cleanRole('y'.repeat(81)).error) && cleanRole('z'.repeat(80)).role,
  'validation: required, 2–80 characters',
);
check(roleTitle('mern') === 'MERN Stack Developer' && roleTitle('Flutter Developer') === 'Flutter Developer', 'old slug rows show their title');
const sugg = roleSuggestions([{ role: 'Growth Hacker' }, { role: 'flutter developer' }, { role: 'mern' }]);
check(sugg[0] === 'Growth Hacker' && sugg.filter((r) => r.toLowerCase() === 'flutter developer').length === 1 && sugg.includes('MERN Stack Developer'), "suggestions: the user's own roles first, no duplicates");
check(ROLE_SUGGESTIONS.includes('Flutter Developer') && ROLE_SUGGESTIONS.includes('UI/UX Intern'), 'default suggestions include Flutter / UI/UX roles');
check(
  ['Flutter Developer', 'SDE-1 Backend', 'UI/UX Intern', 'Software Engineer Intern', 'Data Analyst', 'rn'].every(looksLikeRole) &&
    !['food delivery app', 'a developer tools company', 'Mobile app for food delivery', 'API platform used by developers'].some(looksLikeRole),
  'role detection: job titles yes, "about" text no',
);

console.log('\n── bulk paste');
const p = (line) => parseLine(line);
let r = p('Zomato, , Growth Hacker, food delivery app, Gurgaon');
check(r.company === 'Zomato' && r.email === '' && r.role === 'Growth Hacker' && r.about === 'food delivery app, Gurgaon', '"Company, , role, about": any role, by position');
r = p('Swiggy, careers@swiggy.in, UI/UX Intern');
check(r.email === 'careers@swiggy.in' && r.role === 'UI/UX Intern', '"Company, email, role"');
r = p('Swiggy, careers@swiggy.in');
check(r.company === 'Swiggy' && r.role === '' && r.email === 'careers@swiggy.in', '"Company, email" → no role (default role used)');
r = p('hr@cred.club, SDE-1 Backend');
check(r.company === '' && r.email === 'hr@cred.club' && r.role === 'SDE-1 Backend', '"email, role" (company comes from the email on the server)');
r = p('Postman | backend | API platform used by developers');
check(r.company === 'Postman' && r.role === 'backend' && r.about === 'API platform used by developers', 'old shortcut anywhere still works ("| backend |")');
r = p('Freshworks, Flutter Developer, CRM software company');
check(r.company === 'Freshworks' && r.role === 'Flutter Developer' && r.about === 'CRM software company', 'no email slot: a part that reads like a job title is the role');
r = p('Acme, a developer tools company');
check(r.company === 'Acme' && r.role === '' && r.about === 'a developer tools company', '…but "about" text is not mistaken for a role');
r = p('frontend, Razorpay');
check(r.company === 'Razorpay' && r.role === 'frontend', 'old shortcut first, company second');
r = p('"Acme, Inc", , "Engineer, Platform", "Payments, India"');
check(r.company === 'Acme, Inc' && r.role === 'Engineer, Platform' && r.about === 'Payments, India', 'quoted values with commas stay together');

const { rows, headerLines } = parseBulkText(`Company, Email, Role, About\nGroww\nZomato, , Growth Hacker\n`, { defaultRole: '  Flutter Developer ' });
check(headerLines.join() === '1' && rows.length === 2, 'header line skipped');
check(rows[0].role === 'Flutter Developer' && rows[0].roleFromDefault && rows[1].role === 'Growth Hacker' && !rows[1].roleFromDefault, 'default role only for lines without one (trimmed)');
const sample = parseBulkText(SAMPLE_INPUT).rows;
check(
  sample.length === 10 && sample.filter((x) => x.company !== 'Groww').every((x) => x.role) && !sample.find((x) => x.company === 'Groww').role && sample.find((x) => x.company === 'BrowserStack').role === 'UI/UX Intern',
  'sample: every line has its role (Groww shows the default-role case)',
  sample.map((x) => x.role || '—').join(' | '),
);

const csv = normalizeCsv('Email,Company,Position,About\ncareers@acme.com,Acme,"SDE-1, Backend",Payments\n,Zomato,Growth Hacker,\n');
const csvRows = parseBulkText(csv).rows;
check(
  csvRows.length === 2 && csvRows[0].company === 'Acme' && csvRows[0].email === 'careers@acme.com' && csvRows[0].role === 'SDE-1, Backend' && csvRows[0].about === 'Payments',
  'CSV with a header in another order: every column lands in its place',
  csv.replace(/\n/g, ' ⏎ '),
);
check(csvRows[1].company === 'Zomato' && csvRows[1].email === '' && csvRows[1].role === 'Growth Hacker', 'CSV: an empty email keeps the role in place');
check(normalizeCsv('Swiggy, careers@swiggy.in, rn\n') === 'Swiggy, careers@swiggy.in, rn\n', 'CSV without a header is left as it is');

console.log('\n── delete / archive / retries');
check(busyReason({ status: 'queued' }).includes('Cancel it first') && busyReason({ status: 'sending' }).includes('Being sent'), 'queued / sending rows: delete + archive disabled, with the reason');
check(busyReason({ status: 'sent' }) === '' && busyReason({ status: 'drafted' }) === '', 'sent and drafted rows can be archived / deleted');
check(isLocked({ status: 'sent' }) && !isLocked({ status: 'draft_failed' }), 'sent stays locked for edits; draft_failed can be edited');
check(STATUS.draft_failed.label === 'Draft failed' && STATUS.queued.label === 'Queued', 'status labels: "Draft failed", "Queued"');
const soon = new Date(Date.now() + 30_000).toISOString();
const d = retryInfo({ status: 'pending', email: 'a@b.com', nextRetryAt: soon, draftAttempts: 2, error: 'Could not write the draft: …' });
check(d.kind === 'draft' && d.label === 'retry 2 of 5' && !d.limit, 'draft retry: "retry 2 of 5"');
const lim = retryInfo({ status: 'pending', email: 'a@b.com', nextRetryAt: soon, draftAttempts: 0, error: 'Groq daily free limit used up — drafts resume on their own after the reset (~14:05)' });
check(lim.limit && lim.label === '', 'Groq daily limit: waits for the reset time, no "x of 5"');
const f = retryInfo({ status: 'not_found', email: '', nextRetryAt: soon, findAttempts: 1 });
check(f.kind === 'find' && f.label === 'search 2 of 3', 'email search retry: "search 2 of 3"');
check(retryInfo({ status: 'not_found', nextRetryAt: null }) === null && retryInfo({ status: 'drafted', nextRetryAt: soon }) === null, 'no retry scheduled → nothing shown');
check(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/.test(sentDate('2026-11-20T10:00:00Z')), 'Send again confirm date: "20 Nov 2026"', sentDate('2026-11-20T10:00:00Z'));

console.log('\n── Regenerate: the new draft is never replaced by an old poll');
const gate = createRequestGate();
const poll = gate.start(); // a list refresh is on its way (read from the DB before the new draft was saved)
gate.invalidate(); // the regenerated draft is put into the list
check(!gate.isCurrent(poll), 'a refresh that was already in flight is ignored after the local update');
const next = gate.start();
check(gate.isCurrent(next), 'the next refresh is used as normal');
const t0 = '2026-11-22T10:00:00.000Z';
const t1 = '2026-11-22T10:00:05.000Z';
check(isOlderVersion(t0, t1) && !isOlderVersion(t1, t0) && !isOlderVersion(t1, t1) && !isOlderVersion('', t1), 'the draft drawer never steps back to an older version');

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
