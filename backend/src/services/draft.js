// Role-specific application email: prompt, validation, one "Fix: …" retry.
import { AiAuthError, AiError, AiFormatError, AiLimitError, chatJSON } from './groq.js';
import { ROLE_MIN, roleTitle } from '../utils/role.js';

export const DRAFT_TEMPERATURE = 0.6;
export const REGENERATE_TEMPERATURE = 0.9; // "write a clearly different version" needs more variety

export const SYSTEM_PROMPT = `You write short, genuine job application emails for a developer.

INPUT (JSON): company, role (the job title exactly as the user wrote it,
e.g. "Flutter Developer", "SDE-1 Backend", "UI/UX Intern"), about
(optional text about the company, may be empty), profile
{ fullName, summary, skills[], projects[{name, description}], portfolio,
github, linkedin, phone }.

RULES:
1. Use ONLY facts from \`profile\`. Never invent experience, years,
   companies, degrees, numbers, links or projects.
2. Match the role: pick the 2–3 projects and the skills from profile
   that fit \`role\` best. Write the role exactly as given. If the role
   names a technology that profile does not list, do NOT claim it —
   show the closest real experience instead.
3. If \`about\` is given, add ONE specific line about the company based
   ONLY on it. If \`about\` is empty, the "why this company" line must be
   exactly: "I'd love to bring this experience to {company}'s team." and
   say nothing else about the company — no praise and no claims about
   what it does, its products, users or market.
4. 90–150 words. Plain text, no markdown, no emojis.
5. Tone: confident, polite, simple English. Avoid "passionate",
   "synergy", "rockstar", "I am writing to express my interest".
6. Structure: greeting → who I am (1–2 lines) → 2–3 projects as "- "
   bullets → why this company (1 line) → "My resume is attached." + only
   the links that exist in profile → one clear ask → sign-off with
   fullName and phone (if present).
7. Greeting: "Hi {company} Hiring Team,"
8. Subject: "Application for {role} – {fullName}", with role exactly
   as given.
9. Describe each project ONLY with the words of its given description.
   Do not add features, libraries or technologies that are not listed
   there or in skills.

OUTPUT: valid JSON only: {"subject": "...", "body": "..."}`;

export const AI_OFF_MESSAGE = 'AI is off — set GROQ_API_KEY in backend/.env';
const LIMIT_PREFIX = 'Groq daily free limit used up';
export const isLimitMessage = (text) => String(text || '').startsWith(LIMIT_PREFIX);

const hhmm = (date) => new Date(date).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export const limitMessage = (resetAt) => `${LIMIT_PREFIX} — drafts resume on their own after the reset (~${hhmm(resetAt)})`;

export class DraftInvalidError extends AiError {
  constructor(problems) {
    super('The AI draft did not pass the rules', 'INVALID', { problems });
    this.name = 'DraftInvalidError';
  }
}

/** Short readable message stored in job.error */
export function draftErrorMessage(err) {
  if (err instanceof AiLimitError) return limitMessage(err.resetAt);
  if (err?.code === 'AI_OFF') return AI_OFF_MESSAGE;
  if (err instanceof AiAuthError) return 'Could not write the draft: GROQ_API_KEY is wrong — check backend/.env';
  if (err instanceof AiFormatError) return 'Could not write the draft: AI returned the wrong format — try again';
  if (err instanceof DraftInvalidError) return 'Could not write the draft: the AI draft did not pass the rules — try again';
  if (err instanceof AiError) return `Could not write the draft: ${err.message}`;
  return 'Could not write the draft: something went wrong — try again';
}

// ---------------------------------------------------------------- input

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** Only these profile fields ever reach the AI (no emails, ids or tokens) */
export function profileInput(profile = {}) {
  return {
    fullName: str(profile.fullName),
    summary: str(profile.summary),
    skills: (profile.skills || []).map(str).filter(Boolean),
    projects: (profile.projects || [])
      .map((p) => ({ name: str(p?.name), description: str(p?.description) }))
      .filter((p) => p.name),
    portfolio: str(profile.portfolio),
    github: str(profile.github),
    linkedin: str(profile.linkedin),
    phone: str(profile.phone),
  };
}

export const draftInput = (job, profile) => ({
  company: job.company,
  role: roleTitle(job.role), // old rows: 'mern' → 'MERN Stack Developer'
  about: str(job.about),
  profile: profileInput(profile),
});

/** Added to the system prompt when the user asks for a new version (Regenerate / Send again) */
export const REGENERATE_RULE = `REGENERATE: the input has \`previousDraft\` — the last email written for this
company. Write a clearly DIFFERENT version: a different opening line,
different sentences and wording all the way through, and a different
closing ask. You may pick or order the projects differently. Keep the
same facts (still only from profile) and every rule above — if about is
empty, the fixed company line from rule 3 stays exactly the same. Do not
copy any other sentence from previousDraft.`;

/** For "is the new draft the same as before?": case, punctuation and spacing ignored */
export const sameDraftText = (a, b) => {
  const n = (t) =>
    String(t || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  return n(a) === n(b);
};

// ---------------------------------------------------------------- example (from the user's own profile)

const ROLE_HINTS = {
  frontend: /react(?!\s*native)|javascript|frontend|front-end|\bui\b|web|css|next/i,
  backend: /node|express|mongo|api|backend|server|database/i,
  mern: /mern|mongo|express|react|node|full.?stack/i,
  'react-native': /react\s*native|android|ios|mobile|\bapp\b/i,
};

/** Projects that mention the role's keywords first */
function relevantProjects(projects, role) {
  const re = ROLE_HINTS[role];
  return [...projects].sort((a, b) => re.test(`${b.name} ${b.description}`) - re.test(`${a.name} ${a.description}`));
}

const firstSentence = (text) => (text.split(/(?<=[.!?])\s+/)[0] || '').slice(0, 220);

export const subjectFor = (role, fullName) => `Application for ${roleTitle(role)} – ${fullName}`;

/** The only thing a draft may say about a company when `about` is empty */
export const fixedCompanyLine = (company) => `I'd love to bring this experience to ${company}'s team.`;

/** Skills that fit the role first, at most 5: "React Native, React, JavaScript and Redux" */
function skillsLine(skills, role) {
  const re = ROLE_HINTS[role];
  const picked = [...skills].sort((a, b) => re.test(b) - re.test(a)).slice(0, 5);
  return picked.length > 1 ? `${picked.slice(0, -1).join(', ')} and ${picked.at(-1)}` : picked[0] || '';
}

const EXAMPLE_ROLE = 'React Native Developer';

/**
 * A sample output for Swiggy / "React Native Developer" with an EMPTY `about`, written only from this profile's facts.
 * It follows the prompt's own rules (structure, ~120 words for a typical profile, the fixed company line)
 * because the model copies it.
 */
export function exampleDraft(p) {
  const lines = ['Hi Swiggy Hiring Team,', ''];
  const skills = skillsLine(p.skills, 'react-native');
  lines.push(
    [
      p.summary
        ? `I'm ${p.fullName}. ${firstSentence(p.summary)}`
        : `I'm ${p.fullName}, and I'd like to apply for the ${EXAMPLE_ROLE} role at Swiggy.`,
      skills && `Day to day I work with ${skills}.`,
    ]
      .filter(Boolean)
      .join(' '),
    '',
  );
  const projects = relevantProjects(p.projects, 'react-native').slice(0, 3);
  if (projects.length) {
    lines.push('A few things I have built:');
    for (const pr of projects) lines.push(`- ${pr.name}${pr.description ? `: ${pr.description}` : ''}`);
    lines.push('');
  }
  lines.push(fixedCompanyLine('Swiggy'), '');
  lines.push('My resume is attached.');
  if (p.portfolio) lines.push(`Portfolio: ${p.portfolio}`);
  if (p.github) lines.push(`GitHub: ${p.github}`);
  if (p.linkedin) lines.push(`LinkedIn: ${p.linkedin}`);
  lines.push(
    '',
    `Could we schedule a short call this week to discuss the ${EXAMPLE_ROLE} role? I would be happy to walk you through ${
      projects.length ? 'any of these projects' : 'my work'
    }.`,
    '',
    'Thanks,',
    p.fullName,
  );
  if (p.phone) lines.push(p.phone);
  return { subject: subjectFor(EXAMPLE_ROLE, p.fullName), body: lines.join('\n') };
}

export function systemPrompt(p) {
  return `${SYSTEM_PROMPT}

EXAMPLE (input: company "Swiggy", role "${EXAMPLE_ROLE}", about "" (empty), and the same profile as in the user message). Follow the format, not the exact words:
${JSON.stringify(exampleDraft(p))}`;
}

// ---------------------------------------------------------------- validation

const PLACEHOLDER = /\{[^{}\n]{1,40}\}|\[[^\][\n]{1,40}\]|<[^<>\n]{1,40}>/;
const MARKDOWN = /\*\*|__|^\s{0,3}#{1,6}\s|```|\[[^\]\n]+\]\([^)\n]+\)/m;
const EMAIL_IN_TEXT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL_IN_TEXT =
  /\b(?:https?:\/\/|www\.)[^\s<>()"']+|\b(?:[a-z0-9-]+\.)+(?:com|in|io|dev|app|me|co|net|org|ai|xyz|tech|site|club|so|page|link)\/[^\s<>()"']*/gi;

export const countWords = (text) => String(text || '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

const normLink = (u) =>
  String(u || '')
    .trim()
    .toLowerCase()
    .replace(/[.,;:!?)]+$/, '')
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');

/** Links / emails in the text that aren't the profile's portfolio, github or linkedin */
function foreignLinks(text, p) {
  const allowed = [p.portfolio, p.github, p.linkedin].filter(Boolean).map(normLink);
  const bad = [...(text.match(EMAIL_IN_TEXT) || [])];
  for (const url of text.match(URL_IN_TEXT) || []) {
    const n = normLink(url);
    if (!allowed.some((a) => n === a || n.startsWith(`${a}/`))) bad.push(url.replace(/[.,;:!?)]+$/, ''));
  }
  return [...new Set(bad)];
}

// Technologies a model likes to sprinkle into project bullets. A bullet may only name one if the project's
// description or the profile's skills already do.
const TECH_TERMS = [
  ['Redux', /\bredux\b/i],
  ['TypeScript', /\btypescript\b/i],
  ['Firebase', /\bfirebase\b/i],
  ['GraphQL', /\bgraphql\b/i],
  ['AWS', /\baws\b|amazon web services/i],
  ['Docker', /\bdocker\b/i],
  ['Kubernetes', /\bkubernetes\b|\bk8s\b/i],
  ['Next.js', /\bnext\.?js\b/i],
  ['Tailwind', /\btailwind/i],
  ['Socket.IO / WebSockets', /socket\.?io|websockets?\b/i],
  ['PostgreSQL', /\bpostgres/i],
  ['MySQL', /\bmysql\b/i],
  ['Redis', /\bredis\b/i],
  ['Jest', /\bjest\b/i],
  ['Expo', /\bexpo\b/i],
  ['Stripe', /\bstripe\b/i],
  ['Python', /\bpython\b/i],
  ['Django', /\bdjango\b/i],
  ['Java', /\bjava\b(?!\s*script)/i],
  ['Flutter', /\bflutter\b/i],
  ['Kotlin', /\bkotlin\b/i],
  ['Vue', /\bvue(\.js)?\b/i],
  ['Angular', /\bangular\b/i],
  ['Prisma', /\bprisma\b/i],
  ['Supabase', /\bsupabase\b/i],
  ['GCP', /\bgcp\b|google cloud/i],
  ['Azure', /\bazure\b/i],
  ['OpenAI', /\bopenai\b/i],
  ['Sass', /\bsass\b|\bscss\b/i],
  ['Material UI', /material[- ]?ui\b|\bmui\b/i],
  ['Bootstrap', /\bbootstrap\b/i],
];

/** Project bullets that name a technology their project description / the skills don't mention */
function inventedTech(body, p) {
  const skills = p.skills.join(' ');
  const problems = [];
  for (const line of body.split('\n')) {
    if (!/^\s*-\s+/.test(line)) continue;
    const project = p.projects.find((pr) => line.toLowerCase().includes(pr.name.toLowerCase()));
    const allowed = `${project ? `${project.name} ${project.description}` : p.projects.map((pr) => pr.description).join(' ')} ${skills}`;
    const extra = TECH_TERMS.filter(([, re]) => re.test(line) && !re.test(allowed)).map(([label]) => label);
    if (extra.length) {
      problems.push(
        `the bullet for "${project?.name || line.trim().slice(2, 30)}" mentions ${extra.join(', ')}, which ${
          extra.length > 1 ? 'are' : 'is'
        } not in its description or the skills — describe the project only with its description`,
      );
    }
  }
  return problems;
}

/** "Swiggy Pvt Ltd" → "Swiggy": the name people actually write */
const companyCore = (company) =>
  company.replace(/[\s,.]+(pvt|private|ltd|limited|inc|llp|technologies|technology|india)\b\.?/gi, '').trim() || company;

/** Normalize line endings and blank lines */
export function normalizeDraft(data = {}) {
  const text = (v) =>
    (typeof v === 'string' ? v : '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u2018\u2019\u02bc]/g, "'") // curly apostrophes → '
      .replace(/[\u201c\u201d]/g, '"')
      .replace(/[\u2010\u2011]/g, '-'); // (non-breaking) hyphens → -
  return {
    subject: text(data.subject).replace(/\s+/g, ' ').trim(),
    body: text(data.body)
      .split('\n')
      .map((l) => l.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  };
}

/** → list of problems (empty = OK). Written as instructions, because they're sent back as "Fix: …" */
// With an empty `about`, none of these may appear outside the profile's own words (praise / company claims)
const CLAIM_WORDS = /\b(reputation|known for|leaders?|leading|renowned|innovative|impressed|admired?|mission|solutions?|products?|platforms?|customers?|users?|market)\b/gi;

/** Praise / claim words in the body, ignoring project bullets and text copied from the profile */
function companyClaims(body, p) {
  let text = body
    .split('\n')
    .filter((l) => !/^\s*-\s+/.test(l))
    .join('\n');
  const own = [p.summary, ...p.summary.split(/(?<=[.!?])\s+/), ...p.projects.map((x) => x.description), ...p.skills];
  for (const frag of own.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(frag).join(' ');
  return [...new Set((text.match(CLAIM_WORDS) || []).map((w) => w.toLowerCase()))];
}

export function validateDraft({ subject, body }, { company, about = '', profile, role = '' }) {
  const problems = [];
  // a long free-text role makes a longer subject — still capped close to "Application for {role} – {name}"
  const maxSubject = Math.max(80, (role ? subjectFor(role, profile.fullName).length : 0) + 10);
  if (subject.length < 10 || subject.length > maxSubject) {
    problems.push(`subject must be 10–${maxSubject} characters (now ${subject.length})`);
  }
  const words = countWords(body);
  if (words < 80 || words > 170) problems.push(`body must be 90–150 words (now ${words})`);
  const lower = body.toLowerCase();
  if (!lower.includes(company.toLowerCase()) && !lower.includes(companyCore(company).toLowerCase())) {
    problems.push(`body must mention the company name "${company}"`);
  }
  const ph = PLACEHOLDER.exec(subject) || PLACEHOLDER.exec(body);
  if (ph) problems.push(`remove the placeholder "${ph[0]}" and use real values or leave it out`);
  const links = foreignLinks(`${subject}\n${body}`, profile);
  if (links.length) problems.push(`remove links/emails that are not in the profile: ${links.join(', ')}`);
  if (MARKDOWN.test(subject) || MARKDOWN.test(body)) problems.push('plain text only — no markdown like ** or ##');
  problems.push(...inventedTech(body, profile));
  if (!String(about || '').trim()) {
    const line = fixedCompanyLine(company);
    if (!body.includes(line) && !body.includes(fixedCompanyLine(companyCore(company)))) {
      problems.push(`about is empty, so the "why this company" line must be exactly: "${line}"`);
    }
    const claims = companyClaims(body, profile);
    if (claims.length) {
      problems.push(`about is empty, so say nothing else about the company — remove: ${claims.join(', ')}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- build

/** Draft errors worth an automatic retry in 30s. Not: settings the user must fix, or Groq's daily limit. */
export function isRetryableDraftError(err) {
  if (err instanceof AiLimitError || err instanceof AiAuthError) return false;
  return !['AI_OFF', 'PROFILE', 'ROLE', 'MODEL', 'DAILY_LIMIT', 'AUTH'].includes(err?.code);
}

/**
 * buildDraft(job, profile, { previous? }) → { subject, body, model, usage, attempts, words, unchanged }
 * `previous` ({ subject, body }) = write a clearly different version of it, at a higher temperature; if the
 * answer is still the same text, one more try. `unchanged` = it was the same both times.
 * Throws AiError subclasses (limit, auth, format, invalid …) — see draftErrorMessage().
 */
export async function buildDraft(job, profile, { previous = null } = {}) {
  const input = draftInput(job, profile);
  if (!input.profile.fullName) throw new AiError('Your Profile has no name — fill in the Profile first', 'PROFILE');
  if (input.role.length < ROLE_MIN) throw new AiError('Add a role for this company first (Edit)', 'ROLE');
  if (!previous?.body) return draftOnce(input, {});

  const opts = { previous: { subject: str(previous.subject), body: str(previous.body) } };
  const first = await draftOnce(input, opts);
  if (!sameDraftText(first.body, opts.previous.body)) return { ...first, unchanged: false };
  const second = await draftOnce(input, opts); // the model gave the same text back → once more
  const usage = Object.fromEntries(Object.keys(first.usage).map((k) => [k, first.usage[k] + second.usage[k]]));
  return { ...second, usage, attempts: first.attempts + second.attempts, unchanged: sameDraftText(second.body, opts.previous.body) };
}

async function draftOnce(baseInput, { previous }) {
  const input = previous ? { ...baseInput, previousDraft: previous } : baseInput;
  const system = previous ? `${systemPrompt(input.profile)}\n\n${REGENERATE_RULE}` : systemPrompt(input.profile);
  const temperature = previous ? REGENERATE_TEMPERATURE : DRAFT_TEMPERATURE;
  let messages = [{ role: 'user', content: JSON.stringify(input) }];
  const usage = { prompt: 0, completion: 0, total: 0, calls: 0 };
  let problems = [];

  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await chatJSON({ system, messages, temperature });
    usage.prompt += res.usage.prompt;
    usage.completion += res.usage.completion;
    usage.total += res.usage.total;
    usage.calls++;
    const draft = normalizeDraft(res.data);
    problems = validateDraft(draft, { company: input.company, about: input.about, profile: input.profile, role: input.role });
    if (!problems.length) {
      return { ...draft, model: res.model, usage, attempts: attempt, words: countWords(draft.body) };
    }
    messages = [
      ...messages,
      { role: 'assistant', content: JSON.stringify(res.data) },
      { role: 'user', content: `Fix: ${problems.join('; ')}. Return the full corrected JSON.` },
    ];
  }
  throw new DraftInvalidError(problems);
}
