// localStorage that never throws (private mode, blocked storage, quota). Per-browser conveniences
// only: drafts, filters, last page. Never tokens.

export function readLocal(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

export function writeLocal(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

export const keys = {
  lastPage: (userId) => `ajm.lastPage.${userId}`,
  onboarding: (userId) => `ajm.onboarding.${userId}`,
  companiesDraft: (userId) => `ajm.companies.draft.${userId}`,
  companiesDefaultRole: (userId) => `ajm.companies.defaultRole.${userId}`,
  companiesTab: (userId) => `ajm.companies.tab.${userId}`,
  reviewFilter: (userId) => `ajm.review.filter.${userId}`,
};

/** Only allow internal app paths as a post-login destination (no open redirects). */
export function safeNextPath(next) {
  if (typeof next !== 'string') return null;
  if (!next.startsWith('/') || next.startsWith('//')) return null;
  return next.startsWith('/app') || next.startsWith('/onboarding') ? next : null;
}
