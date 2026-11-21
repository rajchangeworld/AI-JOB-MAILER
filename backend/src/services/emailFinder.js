// Email finder: official domain → public hiring emails → filter → Groq picks → MX check → duplicate check.
// Only the company name, `about` and domains ever go to Tavily / Groq — never the user's name, email,
// profile or any id.
import dns from 'node:dns';
import { env } from '../config/env.js';
import { Job } from '../models/Job.js';
import { emailDomain, normalizeCompany } from '../utils/normalizeCompany.js';
import { AiLimitError, chatJSON } from './groq.js';
import { costOf, extract as tavilyExtract, search as tavilySearch } from './tavily.js';
import { aiPausedUntil, pauseDrafts } from './draftWorker.js';

export const NOT_FOUND = {
  domain: 'Official company website not found',
  email: 'No public HR email found',
  mx: 'The email domain does not receive mail',
};

// Sites that list companies but aren't the company's own website (matched on the domain's name part)
const NOISE = new Set([
  'linkedin', 'glassdoor', 'naukri', 'indeed', 'ambitionbox', 'crunchbase', 'wikipedia', 'facebook',
  'instagram', 'x', 'twitter', 'youtube', 'justdial', 'zaubacorp', 'tofler', 'google', 'bing', 'medium', 'github',
  // seen in real runs: the search provider itself, review / software-directory / company-data sites
  'tavily', 'trustpilot', 'techjockey', 'g2', 'capterra', 'getapp', 'softwaresuggest', 'zoominfo', 'rocketreach',
  'owler', 'tracxn', 'pitchbook', 'producthunt',
]);
// Never an address for a job application
const DENY = [
  'support', 'sales', 'privacy', 'legal', 'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'press', 'media',
  'abuse', 'security', 'billing', 'accounts?', 'grievances?', 'compliance', 'investors?', 'ir', 'pr', 'webmaster', 'admin',
  'postmaster', 'dpo', 'gdpr', 'unsubscribe',
];
const END = '(?:[._+-]|\\d|$)';
const DENY_RE = new RegExp(`^(?:${DENY.join('|')})${END}`);
const HIRING_RE = new RegExp(`^(?:careers?|jobs?|hiring|recruit\\w*|talent\\w*|hr|people|joinus|join-us|join|workwithus)${END}`);
const GENERAL_RE = new RegExp(`^(?:contact|info|hello|hi|enquir\\w*|inquir\\w*|connect|reachus)${END}`);
const ROLE_WORDS = /^(team|office|mail|email|desk|service|services|marketing|partners?|partnerships?|business|bd|events?|community|feedback|help|ops|operations|finance)$/;
const CAREERS_SEGMENT = /^(careers?|jobs?|join(-us)?|joinus|hiring|work-with-us|life-at-\w+)$/i;
/** careers.acme.com/… or acme.com/(company/)careers|jobs|join-us/… — not a news post that mentions careers */
export function isCareersPage(url) {
  try {
    const u = new URL(url);
    if (/^(ir|investors?|news|press|blog)\./i.test(u.hostname)) return false;
    if (/^(careers?|jobs?)\./i.test(u.hostname)) return true;
    return u.pathname.split('/').some((seg) => CAREERS_SEGMENT.test(seg));
  } catch {
    return false;
  }
}
const PAGE_HINT = /careers?|jobs?|contact|about|join/i;
// A local part that is a role word (not a person) — used to strip digits glued on from a phone number
const ROLE_LOCAL = new RegExp(`^(?:${DENY.join('|')}|careers?|jobs?|hiring|recruit\\w*|talent\\w*|hr|people|contact|info|hello|enquir\\w*|team)${END}`);

// Swappable for unit tests (Tavily / Groq are faked at their own fetch level)
const realDeps = {
  resolveMx: (domain) => dns.promises.resolveMx(domain),
  resolveHost: (domain) => dns.promises.lookup(domain),
  fetchHomepage,
};

/** GET https://<domain>/ → { finalUrl, title } or null. Reads at most 300 KB; sends nothing about the user. */
async function fetchHomepage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; JobMailerSiteCheck/1.0)', Accept: 'text/html' },
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    while (html.length < 300_000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      if (/<\/title>/i.test(html)) break;
    }
    reader.cancel().catch(() => {});
    const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '';
    const title = raw
      .replace(/&amp;/g, '&')
      .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();
    return { finalUrl: res.url || url, title };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
const deps = { ...realDeps };
export function __setFinderDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

// ---------------------------------------------------------------- helpers

/** "https://careers.freshworks.com/jobs" → "freshworks.com" */
export function siteDomain(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    return emailDomain(`x@${host}`);
  } catch {
    return '';
  }
}
const nameOf = (domain) => domain.split('.')[0];
const pathOf = (url) => {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
};

/** "careers [at] acme [dot] com", "careers (at) acme.com", "careers AT acme DOT com" → plain addresses */
export function deobfuscate(text) {
  let s = String(text || '')
    .replace(/\s*[[({<]\s*at\s*[\])}>]\s*/gi, '@')
    .replace(/\s*[[({<]\s*dot\s*[\])}>]\s*/gi, '.')
    .replace(/([a-z0-9._-])\s+AT\s+([a-z0-9-])/g, '$1@$2');
  let prev;
  do {
    prev = s;
    s = s.replace(/(@[a-z0-9.-]+)\s+DOT\s+([a-z0-9-])/gi, '$1.$2');
  } while (s !== prev);
  return s;
}

const EMAIL_RE = /[a-z0-9][a-z0-9._%+-]*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}/gi;
const IMAGE_LIKE = /\.(png|jpe?g|gif|svg|webp|ico|css|js)$|@\d+x\./i;

/** → [{ email, context }] with ~200 chars of surrounding text */
export function extractEmails(text) {
  const clean = deobfuscate(text);
  const out = [];
  for (const m of clean.matchAll(EMAIL_RE)) {
    let email = m[0].toLowerCase().replace(/[._-]+$/, '');
    const glued = /^[\d().+-]*\d([a-z][a-z._-]*)@(.+)$/.exec(email); // "832-3016sales@" ← a phone number glued on
    if (glued && ROLE_LOCAL.test(glued[1])) email = `${glued[1]}@${glued[2]}`;
    if (IMAGE_LIKE.test(email)) continue;
    const context = clean
      .slice(Math.max(0, m.index - 100), m.index + m[0].length + 100)
      .replace(/\s+/g, ' ')
      .trim();
    out.push({ email, context });
  }
  return out;
}

/**
 * Priority of an address for a job application (lower = better), or null when it must never be used.
 * 1 careers/jobs/hiring/recruit/talent/hr/people · 2 a person on a careers page · 3 contact/info/hello · 4 other
 */
export function emailClass(email, sourceUrl = '') {
  const local = email.split('@')[0];
  if (DENY_RE.test(local)) return null;
  if (HIRING_RE.test(local)) return 1;
  if (GENERAL_RE.test(local)) return 3;
  const personLike = /^[a-z]{2,20}([._-][a-z]{1,20})?$/.test(local) && !ROLE_WORDS.test(local);
  if (personLike && isCareersPage(sourceUrl)) return 2;
  return 4;
}

export const onDomain = (email, domain) => {
  const d = email.split('@')[1] || '';
  return d === domain || d.endsWith(`.${domain}`);
};

/** Filter (same domain, not on the deny list) and sort by priority, then by where it was found first */
export function rankCandidates(found, domain) {
  return [...found.values()]
    .filter((c) => onDomain(c.email, domain))
    .map((c, i) => ({ ...c, class: emailClass(c.email, c.sourceUrl), seen: i }))
    .filter((c) => c.class !== null)
    .sort((a, b) => a.class - b.class || a.seen - b.seen);
}

const LOWER = { high: 'medium', medium: 'low', low: 'low' };

/** Code-only choice (used when Groq's daily limit is used up): best of classes 1–3, one confidence level lower */
export function codePick(candidates) {
  const best = candidates.find((c) => c.class <= 3);
  if (!best) return null;
  const base = best.class === 1 ? (isCareersPage(best.sourceUrl) ? 'high' : 'medium') : best.class === 2 ? 'medium' : 'low';
  return { email: best.email, sourceUrl: best.sourceUrl, confidence: LOWER[base], reason: 'Picked by rules (AI paused for today)' };
}

async function hasMx(domain) {
  try {
    const records = await Promise.race([
      deps.resolveMx(domain),
      new Promise((_, reject) => setTimeout(() => reject(new Error('MX timeout')), 5000)),
    ]);
    return Array.isArray(records) && records.length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- prompts

const DOMAIN_PROMPT = `You pick a company's official website domain.
INPUT (JSON): company, about (may be empty), candidates [{ domain, title, url }] from a web search.
RULES:
1. Return ONLY a domain that appears exactly in candidates. Never create, guess or modify a domain.
2. The official website belongs to the company itself — not a job board, directory, news site, app store or social network.
3. If no candidate is clearly the company's own website, return null.
OUTPUT JSON: { "domain": string|null, "reason": "short" }`;

export const EMAIL_PROMPT = `You pick the best email address to send a job application to.
INPUT: company, officialDomain, candidates [{ email, sourceUrl, context }].
RULES:
1. Return ONLY an email that appears exactly in candidates. Never
   create, guess or modify an email.
2. Prefer careers/jobs/hiring/recruitment/talent/hr addresses, then a
   recruiter named on the official careers page, then contact/info/hello.
3. If nothing is suitable for a job application, return null.
4. If there is no hiring address, a general contact/info/hello address
   on the official domain IS acceptable — return it with confidence "low".
OUTPUT JSON: { "email": string|null, "sourceUrl": string|null,
"confidence": "high"|"medium"|"low", "reason": "short" }
confidence: high = careers/jobs/hr on the official domain's careers
page; medium = hiring address on the official domain elsewhere;
low = only a general contact/info address.`;

// ---------------------------------------------------------------- searches (a retry never repeats one)

// Each step has a few wordings. A retry takes the first one this row hasn't run yet, so every search is new.
// The first wording of each step is what the very first search of a company uses.
export const QUERY_VARIANTS = {
  website: (c, about) => [`${c} official website${about ? ` ${about}` : ''}`, `${c} company website`, `${c} careers`, `${c} jobs`],
  name: (c) => [c, `${c} about us`, `${c} homepage`],
  domainEmail: (c) => [`${c} careers email`, `${c} hr email`, `${c} jobs contact`, `${c} recruitment email`, `${c} talent acquisition email`],
  broad: (c, d) => [`${c} hr email jobs ${d}`, `${c} hiring email ${d}`, `${c} careers contact ${d}`, `${c} recruiter email ${d}`],
};
/** What `findQueries` stores for one search / extract / the free DNS guess */
export const searchKey = (query, domain = '') => `search:${query.toLowerCase().replace(/\s+/g, ' ').trim()}${domain ? ` @${domain}` : ''}`;
const extractKey = (url) => `extract:${url}`;
const GUESS_KEY = 'guess:dns';

/** Tavily calls that refuse to go over this company's credit cap, and never run a search this row already ran */
function creditBudget(max, trace, used) {
  const remember = (key) => {
    used.add(key);
    trace.queries.push(key);
  };
  return {
    canAfford: (n) => trace.credits + n <= max,
    /** first wording of `variants` not run yet → the search, or null (all run / over the cap) */
    async searchNew(variants, opts = {}) {
      const domain = opts.includeDomains?.[0] || '';
      const query = variants.find((q) => !used.has(searchKey(q, domain)));
      if (!query || trace.credits + costOf.search() > max) return null;
      const r = await tavilySearch({ ...opts, query });
      remember(searchKey(query, domain));
      trace.credits += r.credits;
      trace.tavilyCalls++;
      return r;
    },
    async extract(allUrls) {
      const urls = allUrls.filter((u) => !used.has(extractKey(u)));
      if (!urls.length || trace.credits + costOf.extract(urls.length) > max) return null;
      const r = await tavilyExtract({ urls });
      urls.forEach((u) => remember(extractKey(u)));
      trace.credits += r.credits;
      trace.tavilyCalls++;
      return r;
    },
    usedGuess: () => used.has(GUESS_KEY),
    markGuess: () => remember(GUESS_KEY),
  };
}

async function askAi(trace, system, input, maxTokens) {
  const res = await chatJSON({ system, user: JSON.stringify(input), maxTokens, temperature: 0.2 });
  trace.groq.calls++;
  trace.groq.tokens += res.usage.total;
  return res.data;
}

/** domain → { domain, title, url } for every non-noise result, in rank order */
function domainsOf(res, trace) {
  const seen = new Map();
  for (const r of res?.results || []) {
    const d = siteDomain(r.url);
    if (d && !NOISE.has(nameOf(d)) && !seen.has(d)) seen.set(d, { domain: d, title: r.title.slice(0, 120), url: r.url });
  }
  trace.pages.push(...(res?.results || []).map((r) => r.url));
  for (const d of seen.keys()) if (!trace.domainCandidates.includes(d)) trace.domainCandidates.push(d);
  return seen;
}
const byName = (seen, key) => [...seen.keys()].find((d) => normalizeCompany(nameOf(d)) === key);

const GUESS_TLDS = ['com', 'io', 'in', 'co', 'ai'];
const squash = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

async function within(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}

/**
 * Free fallback when search didn't surface the site: <name>.com/.io/.in/.co/.ai — only for distinctive
 * names (6+ letters, so "Cred" can't land on someone else's cred.com), and only when the homepage
 * <title> contains the company name.
 */
async function guessDomain(key, trace, budget) {
  if (budget.usedGuess()) {
    trace.domainSteps.push('DNS guess: already tried by an earlier search');
    return null;
  }
  budget.markGuess();
  if (!/^[a-z0-9]+$/.test(key) || key.replace(/[^a-z]/g, '').length < 6) {
    trace.domainSteps.push('DNS guess skipped (name has fewer than 6 letters)');
    return null;
  }
  for (const tld of GUESS_TLDS) {
    const domain = `${key}.${tld}`;
    try {
      await within(deps.resolveHost(domain), 3000);
    } catch {
      continue; // doesn't resolve
    }
    const page = await within(deps.fetchHomepage(`https://${domain}/`), 8000).catch(() => null);
    if (!page) {
      trace.domainSteps.push(`${domain}: resolves, but the homepage didn't load`);
      continue;
    }
    if (!squash(page.title).includes(key)) {
      trace.domainSteps.push(`${domain}: homepage title "${page.title.slice(0, 50)}" doesn't contain the name`);
      continue;
    }
    const final = siteDomain(page.finalUrl);
    const chosen = final && normalizeCompany(nameOf(final)) === key ? final : domain; // follow a redirect to .com etc.
    trace.domainHow = `DNS guess: ${domain} → homepage title "${page.title.slice(0, 60)}"`;
    return chosen;
  }
  trace.domainSteps.push('DNS guess: no <name>.com/.io/.in/.co/.ai with a matching homepage');
  return null;
}

/**
 * Step A: the company's own domain.
 * 1. a search result whose domain is the company name
 * 2. free DNS guess (distinctive names, homepage title must match)
 * 3. Groq picks from the search results (never outside them)
 * 4. one extra 1-credit search for just the company name — accepted only on a name match
 */
async function findDomain(job, budget, trace) {
  const about = (job.about || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const key = normalizeCompany(job.company);

  const seen = domainsOf(await budget.searchNew(QUERY_VARIANTS.website(job.company, about), { maxResults: 8 }), trace);
  const exact = byName(seen, key);
  if (exact) {
    trace.domainHow = 'name match';
    return exact;
  }
  trace.domainSteps.push('search: no result on a domain named after the company');

  const guessed = await guessDomain(key, trace, budget);
  if (guessed) return guessed;

  if (seen.size) {
    if (aiPausedUntil()) {
      // no AI today: accept a single partial name match (getpostman.com ↔ Postman)
      const partial = [...seen.keys()].filter((d) => {
        const n = normalizeCompany(nameOf(d));
        return key.length >= 4 && (n.includes(key) || key.includes(n));
      });
      if (partial.length === 1) {
        trace.domainHow = 'partial name match (AI paused)';
        return partial[0];
      }
      trace.domainSteps.push('AI paused: no single partial name match');
    } else {
      const out = await askAi(trace, DOMAIN_PROMPT, { company: job.company, about, candidates: [...seen.values()] }, 250);
      const picked = typeof out.domain === 'string' ? out.domain.toLowerCase().replace(/^www\./, '') : null;
      const reason = String(out.reason || '').slice(0, 120);
      if (picked && seen.has(picked)) {
        trace.domainHow = `AI: ${reason}`;
        return picked;
      }
      trace.domainSteps.push(`AI: ${picked ? `"${picked}" is not in the list → rejected` : reason || 'none'}`);
    }
  }

  const seen2 = domainsOf(await budget.searchNew(QUERY_VARIANTS.name(job.company), { maxResults: 8 }), trace);
  const exact2 = byName(seen2, key);
  if (exact2) {
    trace.domainHow = 'second search (company name only): name match';
    return exact2;
  }
  trace.domainSteps.push('second search (company name only): no name match');
  return null;
}

/** Step B: public emails on / about that domain, within the credit cap */
async function collectEmails(job, domain, budget, trace) {
  const found = new Map(); // email → { email, sourceUrl, context }
  const scanned = new Set();
  const scan = (text, url) => {
    scanned.add(url);
    for (const c of extractEmails(text)) if (!found.has(c.email)) found.set(c.email, { ...c, sourceUrl: url });
  };
  const hasHiring = () => rankCandidates(found, domain).some((c) => c.class === 1);
  const seenUrls = [...trace.pages];

  // 1. same-domain search, full page text included (no extra credits)
  const r1 = await budget.searchNew(QUERY_VARIANTS.domainEmail(job.company), { includeDomains: [domain], maxResults: 5, rawContent: true });
  for (const r of r1?.results || []) {
    seenUrls.push(r.url);
    scan(`${r.content}\n${r.rawContent}`, r.url);
  }
  if (hasHiring()) return found;

  // 2. extract up to 3 careers / contact / about pages of that domain (failed pages cost nothing)
  const pages = [...new Set(seenUrls)].filter((u) => siteDomain(u) === domain && PAGE_HINT.test(pathOf(u)) && !scanned.has(u));
  for (const guess of [`https://${domain}/careers`, `https://${domain}/contact`, `https://${domain}/contact-us`]) {
    if (pages.length >= 3) break;
    if (!pages.includes(guess) && !scanned.has(guess)) pages.push(guess);
  }
  const ex = await budget.extract(pages.slice(0, 3));
  for (const r of ex?.results || []) scan(r.rawContent, r.url);
  if (rankCandidates(found, domain).some((c) => c.class <= 3)) return found; // something usable already

  // 3. only if nothing usable yet: one broader search (any site) — emails still have to be on the official domain
  const r2 = await budget.searchNew(QUERY_VARIANTS.broad(job.company, domain), { maxResults: 5, rawContent: true });
  for (const r of r2?.results || []) scan(`${r.content}\n${r.rawContent}`, r.url);
  return found;
}

/**
 * findEmail(job, { maxCredits, usedQueries, knownDomain })
 *   → { status: 'found' | 'not_found' | 'skipped', email?, sourceUrl?, confidence?, reason?, error?, trace }
 * usedQueries: `findQueries` of earlier tries — those searches / pages are not run again.
 * knownDomain: the official domain an earlier try found — reused instead of searching for it again.
 * trace.queries = what this try ran (to add to `findQueries`). Errors carry `.trace` too (credits already spent).
 * Throws TavilyError / TavilyLimitError / AiError for the worker to handle.
 */
export async function findEmail(job, { maxCredits = env.FIND_MAX_CREDITS, usedQueries = [], knownDomain = '' } = {}) {
  const trace = { domain: null, domainHow: '', domainSteps: [], domainCandidates: [], pages: [], candidates: [], credits: 0, tavilyCalls: 0, groq: { calls: 0, tokens: 0 }, mx: null, aiReason: '', queries: [] };
  try {
    return await findEmailSteps(job, trace, creditBudget(maxCredits, trace, new Set(usedQueries)), knownDomain);
  } catch (err) {
    err.trace = trace;
    throw err;
  }
}

async function findEmailSteps(job, trace, budget, knownDomain) {
  const notFound = (error) => ({ status: 'not_found', error, trace });

  // A — official domain (an earlier try's domain is reused: it costs nothing)
  let domain = knownDomain || null;
  if (domain) trace.domainHow = 'found by an earlier search';
  else domain = await findDomain(job, budget, trace);
  trace.domain = domain;
  if (!domain) return notFound(NOT_FOUND.domain);

  // B + C — collect, filter, rank
  const found = await collectEmails(job, domain, budget, trace);
  const candidates = rankCandidates(found, domain).slice(0, 10);
  trace.candidates = candidates.map(({ email, sourceUrl, class: cls }) => ({ email, sourceUrl, class: cls }));
  trace.rejected = [...found.keys()].filter((e) => !candidates.some((c) => c.email === e));
  if (!candidates.length) return notFound(NOT_FOUND.email);

  // D — Groq picks (or code rules while Groq's daily limit is used up)
  let pick = null;
  if (aiPausedUntil()) pick = codePick(candidates);
  else {
    try {
      const out = await askAi(
        trace,
        EMAIL_PROMPT,
        { company: job.company, officialDomain: domain, candidates: candidates.map(({ email, sourceUrl, context }) => ({ email, sourceUrl, context })) },
        300,
      );
      const email = typeof out.email === 'string' ? out.email.trim().toLowerCase() : null;
      const match = email && candidates.find((c) => c.email === email); // exact, from the list only
      trace.aiReason = String(out.reason || '').slice(0, 160);
      if (email && !match) trace.aiReason = `AI returned an address that is not in the candidates (${email}) → rejected`;
      if (match) {
        pick = {
          email: match.email,
          sourceUrl: match.sourceUrl,
          confidence: ['high', 'medium', 'low'].includes(out.confidence) ? out.confidence : 'low',
          reason: trace.aiReason,
        };
      }
    } catch (err) {
      if (!(err instanceof AiLimitError)) throw err;
      pauseDrafts(err.resetAt); // the daily Groq limit is shared with drafting
      pick = codePick(candidates);
    }
  }
  if (!pick) return notFound(NOT_FOUND.email);
  trace.chosen = pick.email;

  // E — the domain must accept mail
  const mailDomain = pick.email.split('@')[1];
  trace.mx = await hasMx(mailDomain);
  if (!trace.mx) return notFound(NOT_FOUND.mx);

  // F — one company = one email: not already used by another row of this user
  const others = await Job.find({ user: job.user, _id: { $ne: job._id }, email: { $nin: ['', null] } })
    .select('company email')
    .lean();
  const dom = emailDomain(pick.email);
  const dup = others.find((o) => o.email === pick.email || (dom && emailDomain(o.email) === dom));
  if (dup) {
    return { status: 'skipped', error: `This email is already in the list for ${dup.company} — one email per company`, ...pick, trace };
  }
  return { status: 'found', ...pick, trace };
}
