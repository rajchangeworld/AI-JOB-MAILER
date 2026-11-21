// Groq chat client (OpenAI-compatible endpoint, plain fetch). JSON-mode only.
// Logs model, status, time and token counts — never the API key or prompt text.
import { env } from '../config/env.js';

const TIMEOUT_MS = 30_000;
const MAX_TRIES = 3; // network errors, 5xx and per-minute 429s
const MAX_MINUTE_WAIT_MS = 65_000;
const DEFAULT_DAILY_WAIT_MS = 60 * 60_000; // when a daily 429 doesn't say when it resets

export class AiError extends Error {
  constructor(message, code = 'AI_ERROR', extra = {}) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    Object.assign(this, extra);
  }
}
export class AiAuthError extends AiError {
  constructor() {
    super('GROQ_API_KEY galat hai', 'AUTH');
    this.name = 'AiAuthError';
  }
}
/** Daily quota (TPD / RPD) used up. `resetAt` = when drafting can start again. */
export class AiLimitError extends AiError {
  constructor(resetAt) {
    super('Groq ki aaj ki free limit poori', 'DAILY_LIMIT', { resetAt });
    this.name = 'AiLimitError';
  }
}
export class AiFormatError extends AiError {
  constructor() {
    super('AI ne galat format diya', 'FORMAT');
    this.name = 'AiFormatError';
  }
}

// Swappable for unit tests (fake fetch, instant sleep, captured logs)
const realDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  log: (line) => console.log(line),
};
const deps = { ...realDeps };
export function __setGroqDeps(overrides) {
  Object.assign(deps, overrides || realDeps);
}

/** "2m59.56s" / "7.66s" / "1h2m3s" / "120ms" / "3" (seconds) → milliseconds, or null */
export function parseDuration(text) {
  if (text === null || text === undefined || text === '') return null;
  const s = String(text).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  let ms = 0;
  let found = false;
  for (const [, n, u] of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    found = true;
    ms += Number(n) * unit[u];
  }
  return found ? Math.round(ms) : null;
}

const safeJSON = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function rateHeaders(res) {
  const h = (k) => res.headers.get(k);
  const num = (k) => (h(k) === null ? null : Number(h(k)));
  return {
    requestsPerDay: num('x-ratelimit-limit-requests'),
    requestsLeftToday: num('x-ratelimit-remaining-requests'),
    tokensPerMinute: num('x-ratelimit-limit-tokens'),
    tokensLeftThisMinute: num('x-ratelimit-remaining-tokens'),
  };
}

function logCall({ model, status, ms, usage, rate, code }) {
  const parts = [`[ai] ${model} ${status} ${ms}ms`];
  if (usage) parts.push(`tokens ${usage.total_tokens ?? '?'} (in ${usage.prompt_tokens ?? '?'} / out ${usage.completion_tokens ?? '?'})`);
  if (rate?.requestsLeftToday !== null && rate?.requestsLeftToday !== undefined) {
    parts.push(`left: ${rate.requestsLeftToday} req today, ${rate.tokensLeftThisMinute} tok this min`);
  }
  if (code) parts.push(`code=${code}`);
  deps.log(parts.join(' · '));
}

const backoff = (attempt) => 2000 * 2 ** (attempt - 1); // 2s, 4s

/** 429 → is it the daily quota (stop for hours) or the per-minute one (wait a few seconds)? */
function classify429(res, message) {
  const wait =
    parseDuration(res.headers.get('retry-after')) ?? parseDuration(/try again in ([\d.hms]+)/i.exec(message)?.[1]);
  const daily =
    /per day|\bTPD\b|\bRPD\b|daily/i.test(message) ||
    res.headers.get('x-ratelimit-remaining-requests') === '0' ||
    (wait !== null && wait > 5 * 60_000); // no per-minute limit makes you wait that long
  return { daily, wait };
}

/**
 * One JSON-mode chat completion.
 * @param {{ system: string, user?: string, messages?: Array<{role, content}>, maxTokens?: number,
 *           temperature?: number, model?: string }} opts  — `messages` (after the system one) replaces `user`
 * @returns {Promise<{ data: object, usage: { prompt, completion, total }, model: string, ms: number, rate: object }>}
 */
export async function chatJSON({ system, user, messages, maxTokens = 900, temperature = 0.6, model = env.GROQ_MODEL } = {}) {
  if (!env.AI_ENABLED) throw new AiError('AI off hai — backend/.env me GROQ_API_KEY daalo', 'AI_OFF');

  const payload = {
    model,
    messages: [{ role: 'system', content: system }, ...(messages || [{ role: 'user', content: user }])],
    response_format: { type: 'json_object' },
    temperature,
    max_completion_tokens: maxTokens,
  };
  if (/gpt-oss/i.test(model)) {
    payload.reasoning_effort = 'low'; // a short email needs little reasoning; saves free-tier tokens
    payload.include_reasoning = false;
  }

  const usage = { prompt: 0, completion: 0, total: 0 };
  const started = deps.now();
  let tries = 0;
  let formatRetried = false;

  for (;;) {
    tries++;
    const t0 = deps.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    let text;
    try {
      res = await deps.fetch(env.GROQ_API_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (err) {
      const timeout = err?.name === 'AbortError';
      logCall({ model, status: timeout ? 'timeout' : 'network-error', ms: deps.now() - t0 });
      if (tries < MAX_TRIES) {
        await deps.sleep(backoff(tries));
        continue;
      }
      throw new AiError(
        timeout ? 'AI ne 30 sec me jawab nahi diya' : 'Groq tak pahunch nahi paaye (network)',
        timeout ? 'TIMEOUT' : 'NETWORK',
      );
    } finally {
      clearTimeout(timer);
    }

    const ms = deps.now() - t0;
    const json = safeJSON(text);
    const apiMessage = String(json?.error?.message || '');
    const apiCode = String(json?.error?.code || '');
    const rate = rateHeaders(res);

    if (res.ok) {
      const u = json?.usage || {};
      usage.prompt += u.prompt_tokens || 0;
      usage.completion += u.completion_tokens || 0;
      usage.total += u.total_tokens || 0;
      logCall({ model, status: res.status, ms, usage: u, rate });
      const choice = json?.choices?.[0];
      const data = choice && choice.finish_reason !== 'length' ? safeJSON(choice.message?.content) : null;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        return { data, usage, model: json.model || model, ms: deps.now() - started, rate };
      }
      if (!formatRetried) {
        formatRetried = true;
        continue;
      }
      throw new AiFormatError();
    }

    logCall({ model, status: res.status, ms, rate, code: apiCode || undefined });

    if (res.status === 401) throw new AiAuthError();

    if (res.status === 429) {
      const { daily, wait } = classify429(res, apiMessage);
      if (daily) throw new AiLimitError(new Date(deps.now() + (wait ?? DEFAULT_DAILY_WAIT_MS)));
      if (tries < MAX_TRIES) {
        await deps.sleep(Math.min(MAX_MINUTE_WAIT_MS, (wait ?? backoff(tries)) + 250));
        continue;
      }
      throw new AiError('Groq abhi busy hai (per-minute limit) — thodi der baad try karo', 'RATE_LIMIT');
    }

    if (res.status === 404 || /model_not_found|model_decommissioned/i.test(apiCode)) {
      throw new AiError(`Model "${model}" Groq par nahi mila — backend/.env me GROQ_MODEL check karo`, 'MODEL');
    }

    if (res.status === 400) {
      const badJson =
        apiCode === 'json_validate_failed' ||
        json?.error?.failed_generation !== undefined ||
        /failed to generate json|valid json/i.test(apiMessage);
      if (badJson) {
        if (!formatRetried) {
          formatRetried = true;
          continue;
        }
        throw new AiFormatError();
      }
      throw new AiError(`Groq ne request reject ki (model ${model}): ${apiMessage.slice(0, 160)}`, 'BAD_REQUEST');
    }

    if (res.status >= 500 || res.status === 408) {
      if (tries < MAX_TRIES) {
        await deps.sleep(backoff(tries));
        continue;
      }
      throw new AiError('Groq abhi down hai — thodi der baad try karo', 'UPSTREAM');
    }

    throw new AiError(`Groq error ${res.status}: ${apiMessage.slice(0, 160)}`, 'HTTP');
  }
}
