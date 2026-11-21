// Tavily client (plain fetch). Per docs.tavily.com:
//   POST https://api.tavily.com/search | /extract, header "Authorization: Bearer tvly-…"
//   credits: search basic 1 / advanced 2 per request; extract basic 1 / advanced 2 per 5 SUCCESSFUL urls
//   (failed urls are free); `include_usage: true` → response.usage.credits
//   errors: 401 bad/missing key · 429 rate limit (Retry-After) · 432 plan limit · 433 pay-as-you-go limit ·
//           434 flex capacity · 400/422 bad request · 500
// Every call's credits are added to the AiUsage counter. Never logs the key or page content.
import { env } from '../config/env.js';
import { addCredits, firstOfNextMonth } from '../models/AiUsage.js';

const TIMEOUT_MS = 20_000;
const SEARCH_COST = { basic: 1, fast: 1, 'ultra-fast': 1, advanced: 2 };
const EXTRACT_COST_PER_5 = { basic: 1, advanced: 2 };

export class TavilyError extends Error {
  constructor(message, code = 'TAVILY') {
    super(message);
    this.name = 'TavilyError';
    this.code = code;
  }
}
export class TavilyAuthError extends TavilyError {
  constructor() {
    super('TAVILY_API_KEY galat hai', 'AUTH');
    this.name = 'TavilyAuthError';
  }
}
/** Out of credits / plan or pay-as-you-go limit. `resetAt` = 1st of next month. */
export class TavilyLimitError extends TavilyError {
  constructor(resetAt = firstOfNextMonth()) {
    super('Tavily ki is mahine ki free limit poori', 'LIMIT');
    this.name = 'TavilyLimitError';
    this.resetAt = resetAt;
  }
}

// Swappable for unit tests
const realDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (line) => console.log(line),
  recordCredits: (n) => addCredits('tavily', n),
};
const deps = { ...realDeps };
export function __setTavilyDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

const safeJSON = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
const detail = (json) =>
  String(json?.detail?.error || (Array.isArray(json?.detail) ? json.detail.map((d) => d.msg).join('; ') : '') || '');

async function post(path, body, { kind, estimate }) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await deps.fetch(`${env.TAVILY_API_URL}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TAVILY_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, include_usage: true }),
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (err) {
      const timeout = err?.name === 'AbortError';
      deps.log(`[tavily] ${kind} ${timeout ? 'timeout' : 'network-error'} ${Date.now() - t0}ms`);
      if (attempt < 2) {
        await deps.sleep(1500);
        continue;
      }
      throw new TavilyError(timeout ? 'Tavily ne 20 sec me jawab nahi diya' : 'Tavily tak pahunch nahi paaye (network)', 'NETWORK');
    } finally {
      clearTimeout(timer);
    }

    const ms = Date.now() - t0;
    const json = safeJSON(text);
    if (res.ok) {
      const credits = typeof json?.usage?.credits === 'number' ? json.usage.credits : estimate(json);
      await deps.recordCredits(credits);
      deps.log(`[tavily] ${kind} 200 ${ms}ms · ${credits} credit${credits === 1 ? '' : 's'} · ${json?.results?.length ?? 0} results`);
      return { json: json || {}, credits };
    }

    deps.log(`[tavily] ${kind} ${res.status} ${ms}ms`);
    if (res.status === 401) throw new TavilyAuthError();
    if (res.status === 432 || res.status === 433) throw new TavilyLimitError();
    if ((res.status === 429 || res.status === 434 || res.status >= 500) && attempt < 2) {
      const wait = Number(res.headers.get('retry-after'));
      await deps.sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 30) * 1000 : 2000);
      continue;
    }
    if (res.status === 429 || res.status === 434) throw new TavilyError('Tavily abhi busy hai — thodi der baad try karo', 'RATE_LIMIT');
    if (res.status >= 500) throw new TavilyError('Tavily abhi down hai — thodi der baad try karo', 'UPSTREAM');
    throw new TavilyError(`Tavily ne request reject ki (${res.status}): ${detail(json).slice(0, 120)}`, 'BAD_REQUEST');
  }
  throw new TavilyError('Tavily request fail hui', 'UNKNOWN'); // not reached
}

/**
 * @returns {Promise<{ results: Array<{ url, title, content, rawContent }>, credits: number }>}
 * rawContent (full page text) costs nothing extra, per the credits docs.
 */
export async function search({ query, maxResults = 5, includeDomains, depth = 'basic', rawContent = false }) {
  const body = { query, search_depth: depth, max_results: maxResults };
  if (includeDomains?.length) body.include_domains = includeDomains;
  if (rawContent) body.include_raw_content = 'text';
  const { json, credits } = await post('/search', body, { kind: `search(${depth})`, estimate: () => SEARCH_COST[depth] ?? 1 });
  return {
    results: (json.results || []).map((r) => ({
      url: String(r.url || ''),
      title: String(r.title || ''),
      content: String(r.content || ''),
      rawContent: String(r.raw_content || ''),
    })),
    credits,
  };
}

/** Up to 20 urls; only successful extractions are charged (1 credit per 5 on basic). */
export async function extract({ urls, depth = 'basic' }) {
  const { json, credits } = await post(
    '/extract',
    { urls, extract_depth: depth, format: 'text' },
    { kind: `extract(${urls.length})`, estimate: (j) => Math.ceil((j?.results?.length || 0) / 5) * EXTRACT_COST_PER_5[depth] },
  );
  return {
    results: (json.results || []).map((r) => ({ url: String(r.url || ''), rawContent: String(r.raw_content || '') })),
    failed: (json.failed_results || []).map((r) => String(r.url || '')),
    credits,
  };
}

/** Worst-case credits, for budget checks before a call */
export const costOf = { search: (depth = 'basic') => SEARCH_COST[depth] ?? 1, extract: (n, depth = 'basic') => Math.ceil(n / 5) * EXTRACT_COST_PER_5[depth] };
