// Roles are free text ("Flutter Developer", "SDE-1 Backend", "UI/UX Intern"). Same rules as backend/src/utils/role.js.

export const ROLE_MIN = 2;
export const ROLE_MAX = 80;

const LEGACY_TITLES = {
  frontend: 'Frontend Developer',
  backend: 'Backend Developer',
  mern: 'MERN Stack Developer',
  'react-native': 'React Native Developer',
};

// A bare old shortcut typed as the whole role → its old title (anything else is kept as written)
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

/** Shown in the role box's suggestion list (the user can type anything) */
export const ROLE_SUGGESTIONS = [
  'Frontend Developer',
  'Backend Developer',
  'Full Stack Developer',
  'MERN Stack Developer',
  'React Native Developer',
  'React Developer',
  'Node.js Developer',
  'Flutter Developer',
  'Android Developer',
  'iOS Developer',
  'Software Engineer',
  'SDE-1',
  'Software Engineer Intern',
  'UI/UX Designer',
  'UI/UX Intern',
  'DevOps Engineer',
  'QA Engineer',
  'Data Analyst',
];

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Stored role → what the app shows ('mern' on an old row → 'MERN Stack Developer') */
export const roleTitle = (role) => LEGACY_TITLES[role] || oneLine(role);

/** → { role } or { error }. Trimmed, spaces collapsed, 2–80 characters, at least one letter or number. */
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

/** A bare old shortcut ("fe", "rn", "full stack") — recognized anywhere on a pasted line */
export const isRoleShortcut = (text) => Boolean(SHORTCUTS[oneLine(text).toLowerCase()]);

// A short piece of a pasted line reads like a job title when it ENDS with a role word ("Flutter Developer",
// "SDE-1 Backend", "UI/UX Intern") — "a developer tools company" or "Mobile app for food delivery" don't.
const ROLE_END =
  /(?:^|[\s/-])(developer|dev|engineer|intern|internship|designer|analyst|architect|programmer|tester|trainee|fresher|scientist|consultant|specialist|frontend|front-end|backend|back-end|full[ -]?stack|fullstack|mern|mean|devops|sre|qa|sde(?:-?\d+)?|swe(?:-?\d+)?)$/i;

/** "Flutter Developer" / "SDE-1 Backend" → true; "food delivery app" → false. At most 6 words. */
export const looksLikeRole = (text) => {
  const t = oneLine(text).replace(/\s*\([^)]*\)$/, ''); // "(remote)" at the end doesn't count
  return Boolean(t) && t.length <= ROLE_MAX && t.split(' ').length <= 6 && (isRoleShortcut(t) || ROLE_END.test(t));
};

/** Suggestions for the role box: the user's own roles first, then the defaults */
export function roleSuggestions(jobs = []) {
  const seen = new Set();
  const out = [];
  for (const r of [...jobs.map((j) => roleTitle(j.role)), ...ROLE_SUGGESTIONS]) {
    const k = r.toLowerCase();
    if (r && !seen.has(k)) {
      seen.add(k);
      out.push(r);
    }
  }
  return out.slice(0, 40);
}
