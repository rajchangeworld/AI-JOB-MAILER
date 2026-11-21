// Groq for replies: classify an incoming reply, and draft my answer.
// Only company, role, my original subject and THEIR reply text (quoted history stripped, ≤ 4,000 chars) are sent —
// plus, for a draft, my name / phone / links. Never email addresses, ids or the rest of the profile.
import { AiError, chatJSON } from './groq.js';

const MAX_REPLY_CHARS = 4000;
const CATEGORIES = ['interview', 'positive', 'need_info', 'rejected', 'auto_reply'];

export const CLASSIFY_PROMPT = `Classify a reply to a job application email.
INPUT: company, role, mySubject, theirReply.
OUTPUT JSON only:
{ "category": "interview"|"positive"|"need_info"|"rejected"|"auto_reply",
  "summary": "1–2 lines, simple English",
  "nextStep": "one concrete action for the candidate",
  "deadline": "ISO date if a date/time is mentioned, else null" }
Rules: auto_reply = out-of-office / "we received your application" bots.
interview = they propose or ask to schedule a call/interview/test.
need_info = they ask for something (CTC, notice period, portfolio…).
Base everything ONLY on theirReply. Don't assume.`;

export const DRAFT_REPLY_PROMPT = `You write a short, polite reply from a job applicant to a company's email.
INPUT (JSON): company, role, category, theirReply, me { fullName, phone, portfolio, github, linkedin }.
RULES:
1. 60–120 words. Plain text, no markdown, no emojis. Simple, polite English.
2. Answer only what theirReply says. Use ONLY facts from \`me\`. Never invent experience, numbers, dates,
   times, salary, notice period, availability or links.
3. interview → thank them, say I'm happy to talk, offer to share my availability and ask for their preferred
   slots. Never propose specific days or times.
4. need_info → answer only with facts from \`me\`; for anything not in \`me\` (CTC, notice period, …) write
   the exact placeholder [fill this] so I can fill it in myself.
5. rejected → thank them briefly and ask to be considered for future roles.
6. Greet with "Hi," (or "Hi <name>," only if theirReply is signed with a name). Sign off with fullName and phone (if present).
OUTPUT JSON only: { "body": "..." }`;

const clip = (s, n) => String(s || '').slice(0, n);

/** "2026-11-24T15:00:00+05:30" → Date (only plausible dates within ~2 years), else null */
function toDeadline(value) {
  if (!value || typeof value !== 'string') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const years = Math.abs(d.getTime() - Date.now()) / (365 * 24 * 60 * 60_000);
  return years <= 2 ? d : null;
}

/** → { category, summary, nextStep, deadline, tokens } — throws AiLimitError / AiError */
export async function classifyReply({ company, role, mySubject, theirReply }) {
  const input = { company: clip(company, 120), role: clip(role, 40), mySubject: clip(mySubject, 200), theirReply: clip(theirReply, MAX_REPLY_CHARS) };
  const res = await chatJSON({ system: CLASSIFY_PROMPT, user: JSON.stringify(input), maxTokens: 400, temperature: 0.2 });
  const d = res.data || {};
  if (!CATEGORIES.includes(d.category)) throw new AiError('AI returned an invalid category', 'FORMAT');
  return {
    category: d.category,
    summary: clip(String(d.summary || '').trim(), 300),
    nextStep: clip(String(d.nextStep || '').trim(), 200),
    deadline: toDeadline(d.deadline),
    tokens: res.usage.total,
  };
}

const LINK_RE = /\b(?:https?:\/\/|www\.)[^\s<>()"']+|\b(?:[a-z0-9-]+\.)+(?:com|in|io|dev|app|me|co|net|org|ai)\/[^\s<>()"']*/gi;
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const norm = (u) => String(u).toLowerCase().replace(/[.,;:!?)]+$/, '').replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
const words = (t) => String(t).split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** Problems with an AI reply draft (empty = OK) */
export function checkReplyDraft(body, me) {
  const problems = [];
  const n = words(body);
  if (n < 30 || n > 170) problems.push(`body must be 60–120 words (now ${n})`);
  if (/\*\*|^#{1,6}\s|```/m.test(body)) problems.push('plain text only, no markdown');
  const allowed = [me.portfolio, me.github, me.linkedin].filter(Boolean).map(norm);
  const badLinks = (body.match(LINK_RE) || []).filter((u) => !allowed.some((a) => norm(u) === a || norm(u).startsWith(`${a}/`)));
  if (badLinks.length) problems.push(`remove links that are not in me: ${badLinks.join(', ')}`);
  if ((body.match(EMAIL_RE) || []).length) problems.push('do not include email addresses');
  return problems;
}

/** → { body, needsFill } — one "Fix: …" retry if the first draft breaks the rules */
export async function draftReply({ company, role, category, theirReply, me }) {
  const input = {
    company: clip(company, 120),
    role: clip(role, 40),
    category: category || 'unclassified',
    theirReply: clip(theirReply, MAX_REPLY_CHARS),
    me: { fullName: me.fullName || '', phone: me.phone || '', portfolio: me.portfolio || '', github: me.github || '', linkedin: me.linkedin || '' },
  };
  let messages = [{ role: 'user', content: JSON.stringify(input) }];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await chatJSON({ system: DRAFT_REPLY_PROMPT, messages, maxTokens: 600, temperature: 0.5 });
    const body = String(res.data?.body || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const problems = checkReplyDraft(body, input.me);
    if (!problems.length) return { body, needsFill: body.includes('[fill this]') };
    messages = [...messages, { role: 'assistant', content: JSON.stringify(res.data) }, { role: 'user', content: `Fix: ${problems.join('; ')}. Return the full corrected JSON.` }];
  }
  throw new AiError('The AI reply draft did not pass the rules — try again', 'INVALID');
}
