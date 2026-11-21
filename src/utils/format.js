export function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "aarav.mehta@gmail.com" → "a***@gmail.com" (same as the backend) */
export const maskEmail = (email) => {
  const [local, domain] = String(email || '').split('@');
  return local && domain ? `${local[0]}***@${domain}` : '';
};

export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** "https://www.acme.com/careers/" -> "acme.com/careers" */
export function prettyUrl(url) {
  if (!url) return '';
  return url
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');
}

/** Adds https:// to bare domains like "github.com/raj" */
export function normalizeUrl(url) {
  const u = (url || '').trim();
  if (!u) return '';
  return /^https?:\/\//i.test(u) ? u : `https://${u}`;
}

export const firstName = (name) => (name || '').trim().split(/\s+/)[0] || '';
