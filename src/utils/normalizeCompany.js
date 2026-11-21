// "One email per company" rules, shared by the Companies preview, the mock API
// (createJobs / updateJob / the send queue) and the Review page warnings.
//
// Two rows are the SAME company when any of these match:
//   1. normalized company name   ("Swiggy", "swiggy pvt ltd", "Swiggy.com" → "swiggy")
//   2. exact email               (hr@swiggy.in)
//   3. email domain              (hr@swiggy.in, careers@swiggy.in → swiggy.in)
//   4. email domain name ↔ company name  ("careers@swiggy.in" ↔ "Swiggy")
// Personal domains (gmail.com, yahoo.com, outlook.com, hotmail.com, …) are ignored for 3 and 4.

import { PERSONAL_EMAIL_DOMAINS } from './constants.js';

// Labels between the name and the TLD (acme.co.in, acme.com.au)
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu']);

// Trailing words that don't change which company it is. Checked repeatedly from the end.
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
  ['llc'],
  ['corp'],
  ['corporation'],
  ['technologies'],
  ['technology'],
  ['tech'],
  ['software'],
  ['solutions'],
  ['labs'],
  ['india'],
];

const WEBSITE_TLD = /\.(com|co\.in|in|io|co|ai|app|dev|net|org)$/;

/** "Swiggy Pvt. Ltd." / "swiggy.com" / " SWIGGY " → "swiggy" */
export function normalizeCompany(name) {
  let s = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
  s = s.replace(WEBSITE_TLD, '');
  let words = s
    .replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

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
  const key = words.join('');
  return key || s.replace(/\s+/g, ''); // non-latin names: fall back to the raw text
}

/** "hr@careers.swiggy.in" → "swiggy.in". '' for personal domains like gmail.com */
export function emailDomain(email) {
  const domain = (
    String(email || '')
      .toLowerCase()
      .split('@')[1] || ''
  ).trim();
  if (!domain || PERSONAL_EMAIL_DOMAINS.includes(domain)) return '';
  const labels = domain.split('.').filter(Boolean);
  const n = labels.length;
  if (n >= 3 && SECOND_LEVEL.has(labels[n - 2])) return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

/** "hr@mail.acme.co.in" → "Acme". '' for personal domains. */
export function companyFromEmail(email) {
  const domain = emailDomain(email);
  if (!domain) return '';
  const base = domain.split('.')[0];
  return base
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Everything that identifies a company for duplicate checks */
export function companyIdentity({ company, email }) {
  const domain = emailDomain(email);
  return {
    key: normalizeCompany(company),
    email: String(email || '')
      .trim()
      .toLowerCase(),
    domain,
    domainName: domain ? normalizeCompany(domain.split('.')[0]) : '',
  };
}

/**
 * Lookup of companies already seen. add() keeps the FIRST item for each key.
 * match() returns { item, reason } or null. Pass `exclude` to ignore one item (itself).
 */
export function createCompanyIndex() {
  const byKey = new Map();
  const byEmail = new Map();
  const byDomain = new Map();
  const byDomainName = new Map();
  const put = (map, k, item) => k && !map.has(k) && map.set(k, item);
  const get = (map, k, exclude) => {
    if (!k) return null;
    const item = map.get(k);
    return item && item !== exclude ? item : null;
  };

  return {
    add(identity, item) {
      put(byKey, identity.key, item);
      put(byEmail, identity.email, item);
      put(byDomain, identity.domain, item);
      put(byDomainName, identity.domainName, item);
    },
    match(identity, exclude) {
      let item;
      if ((item = get(byKey, identity.key, exclude))) return { item, reason: 'same company' };
      if ((item = get(byEmail, identity.email, exclude))) return { item, reason: 'same email' };
      if ((item = get(byDomain, identity.domain, exclude)))
        return { item, reason: `same email domain (${identity.domain})` };
      if ((item = get(byKey, identity.domainName, exclude)))
        return { item, reason: `email domain ${identity.domain} is ${item.company}` };
      if ((item = get(byDomainName, identity.key, exclude))) return { item, reason: 'same company (email domain)' };
      return null;
    },
  };
}

/** Index a list of { company, email } items in order */
export function indexCompanies(items) {
  const index = createCompanyIndex();
  for (const it of items) index.add(companyIdentity(it), it);
  return index;
}
