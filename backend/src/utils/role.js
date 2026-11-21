// Roles are free text ("Flutter Developer", "SDE-1 Backend", "UI/UX Intern"), used as written in the draft.
// Rows saved before free text have a slug ('frontend', 'mern', …) — shown and drafted with its old title.

export const ROLE_MIN = 2;
export const ROLE_MAX = 80;

const LEGACY_TITLES = {
  frontend: 'Frontend Developer',
  backend: 'Backend Developer',
  mern: 'MERN Stack Developer',
  'react-native': 'React Native Developer',
};

// The old shortcuts, typed as the WHOLE role (bulk paste "Swiggy, careers@swiggy.in, rn") → the old title.
// Anything else is kept exactly as typed.
const SHORTCUTS = {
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

const oneLine = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '').replace(/\s+/g, ' ').trim();

/** Stored role → what the user sees and what the draft uses ('mern' → 'MERN Stack Developer') */
export const roleTitle = (role) => LEGACY_TITLES[role] || oneLine(role);

/**
 * Typed role → { role } or { error }. Trimmed, spaces collapsed, 2–80 characters, at least one letter or digit.
 * A bare old shortcut ("fe", "rn", "full stack") becomes its title; everything else is kept as written.
 */
export function cleanRole(input) {
  const text = oneLine(input);
  if (!text) return { error: 'Role is required' };
  const slug = SHORTCUTS[text.toLowerCase()];
  if (slug) return { role: LEGACY_TITLES[slug] };
  if (text.length < ROLE_MIN) return { error: `Role must be at least ${ROLE_MIN} characters` };
  if (text.length > ROLE_MAX) return { error: `Role max ${ROLE_MAX} characters` };
  if (!/[\p{L}\p{N}]/u.test(text)) return { error: 'Role must contain letters or numbers' };
  return { role: text };
}
