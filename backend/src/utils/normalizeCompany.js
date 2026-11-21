// "One company = one email, ever" helpers, used by /api/jobs for duplicate checks.

// Personal mailboxes: their domain says nothing about the company
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.in',
  'yahoo.co.in',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'rediffmail.com',
]);

// Labels between the name and the TLD (acme.co.in, acme.com.au)
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu']);

// Trailing words that don't change which company it is. Stripped repeatedly from the end.
const SUFFIXES = [
  ['private', 'limited'],
  ['private', 'ltd'],
  ['pvt', 'limited'],
  ['pvt', 'ltd'],
  ['pvt'],
  ['ltd'],
  ['limited'],
  ['inc'],
  ['llp'],
  ['technologies'],
  ['technology'],
  ['tech'],
  ['india'],
];

const WEBSITE_TLD = /\.(co\.in|com|in|io)$/;

/**
 * Company name → comparison key.
 * "Swiggy" / "swiggy pvt ltd" / "Swiggy.com" / "Swiggy Technologies India Pvt. Ltd." → "swiggy"
 * Returns '' when nothing usable is left (e.g. "!!!").
 */
export function normalizeCompany(name) {
  let s = String(name ?? '')
    .toLowerCase()
    .trim();
  if (/^(https?:\/\/|www\.)/.test(s)) {
    s = s.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  }
  s = s.replace(WEBSITE_TLD, '');

  // split on spaces, dots, dashes, commas, & and any other punctuation
  let words = s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

  let changed = true;
  while (changed && words.length > 1) {
    changed = false;
    for (const suffix of SUFFIXES) {
      const n = suffix.length;
      if (words.length > n && suffix.every((w, i) => words[words.length - n + i] === w)) {
        words = words.slice(0, -n);
        changed = true;
        break;
      }
    }
  }
  return words.join('');
}

/**
 * "hr@careers.swiggy.in" → "swiggy.in" (the registrable domain, so subdomains match).
 * '' for personal domains (gmail.com, yahoo.com, outlook.com, …) and for anything without a domain.
 */
export function emailDomain(email) {
  const domain = (String(email ?? '').trim().toLowerCase().split('@')[1] || '').trim();
  if (!domain) return '';
  const labels = domain.split('.').filter(Boolean);
  if (labels.length < 2) return '';
  const n = labels.length;
  const base = (n >= 3 && SECOND_LEVEL.has(labels[n - 2]) ? labels.slice(-3) : labels.slice(-2)).join('.');
  if (FREE_EMAIL_DOMAINS.has(domain) || FREE_EMAIL_DOMAINS.has(base)) return '';
  return base;
}

/** "hr@cred.club" → "Cred", "jobs@acme-labs.co.in" → "Acme Labs". '' for personal domains. */
export function companyFromEmail(email) {
  const domain = emailDomain(email);
  if (!domain) return '';
  return domain
    .split('.')[0]
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

const ROLE_ALIASES = {
  frontend: 'frontend',
  'front end': 'frontend',
  'front-end': 'frontend',
  fe: 'frontend',
  react: 'frontend',
  reactjs: 'frontend',
  'react.js': 'frontend',
  'react js': 'frontend',

  backend: 'backend',
  'back end': 'backend',
  'back-end': 'backend',
  be: 'backend',
  node: 'backend',
  nodejs: 'backend',
  'node.js': 'backend',
  'node js': 'backend',

  mern: 'mern',
  fullstack: 'mern',
  'full stack': 'mern',
  'full-stack': 'mern',

  rn: 'react-native',
  'react native': 'react-native',
  'react-native': 'react-native',
  reactnative: 'react-native',
};

/**
 * Free text → 'frontend' | 'backend' | 'mern' | 'react-native', or null.
 * "React Native developer", "rn", "Full Stack", "FE" all work.
 */
export function normalizeRole(text) {
  const t = String(text ?? '')
    .toLowerCase()
    .replace(/[\s_]+/g, ' ')
    .trim()
    .replace(/\s*\b(developer|dev|engineer|role)$/, '')
    .trim();
  return ROLE_ALIASES[t] ?? null;
}
