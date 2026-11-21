// Pure helpers for scripts/setup-google.mjs (unit-tested in test/google.test.mjs). Nothing here prints anything.

export const GOOGLE_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SMTP_FALLBACK_USERS'];

/** "1234-abc.apps.googleusercontent.com" (a public id, shown on the Google Cloud page) */
export const isClientId = (v) => /^[0-9]+-[a-z0-9_]+\.apps\.googleusercontent\.com$/i.test(String(v || '').trim());

/** Google client secrets look like "GOCSPX-…"; anything without spaces and long enough is accepted */
export const isClientSecret = (v) => /^\S{10,200}$/.test(String(v || '').trim());

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;

/** "a@x.com, B@Y.com ;c@z.com" → { emails: ['a@x.com', 'b@y.com', 'c@z.com'], bad: [] } (bad = not an email) */
export function parseFallbackUsers(input) {
  const parts = String(input || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const emails = [...new Set(parts.filter((p) => EMAIL_RE.test(p)))];
  return { emails, bad: parts.filter((p) => !EMAIL_RE.test(p)) };
}

/** The redirect URI the backend uses (to register in Google Cloud): GOOGLE_REDIRECT_URI, else FRONTEND_URL's first entry */
export function redirectUriFrom(values = {}) {
  if (values.GOOGLE_REDIRECT_URI) return values.GOOGLE_REDIRECT_URI.trim();
  const base = (String(values.FRONTEND_URL || 'http://localhost:5173').split(',')[0] || 'http://localhost:5173').trim().replace(/\/$/, '');
  return `${base}/api/auth/google/callback`;
}
