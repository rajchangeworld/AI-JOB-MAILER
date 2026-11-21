// Shared constants: roles, job statuses, reply categories, filters.

export const ROLES = [
  { value: 'auto', label: 'Auto', title: 'Auto (AI decides)' },
  { value: 'frontend', label: 'Frontend', title: 'Frontend Developer' },
  { value: 'backend', label: 'Backend', title: 'Backend Developer' },
  { value: 'mern', label: 'MERN', title: 'MERN Stack Developer' },
  { value: 'react-native', label: 'React Native', title: 'React Native Developer' },
];

export const ROLE_VALUES = ROLES.map((r) => r.value);
// What a company row can have (the backend requires one of these — no "auto")
export const JOB_ROLES = ROLES.filter((r) => r.value !== 'auto');
export const JOB_ROLE_LABEL = Object.fromEntries(JOB_ROLES.map((r) => [r.value, r.label]));
export const ROLE_LABEL = Object.fromEntries(ROLES.map((r) => [r.value, r.label]));
export const ROLE_TITLE = Object.fromEntries(ROLES.map((r) => [r.value, r.title]));

// Words people type for a role -> canonical role value
export const ROLE_ALIASES = {
  frontend: 'frontend',
  'front end': 'frontend',
  'front-end': 'frontend',
  fe: 'frontend',
  react: 'frontend',
  reactjs: 'frontend',
  'react.js': 'frontend',
  backend: 'backend',
  'back end': 'backend',
  'back-end': 'backend',
  be: 'backend',
  node: 'backend',
  nodejs: 'backend',
  'node.js': 'backend',
  mern: 'mern',
  fullstack: 'mern',
  'full stack': 'mern',
  'full-stack': 'mern',
  'react native': 'react-native',
  'react-native': 'react-native',
  reactnative: 'react-native',
  rn: 'react-native',
  auto: 'auto',
};

// Job lifecycle:
// pending → finding → (not_found | drafting) → drafted → queued → sending → (sent | failed | skipped)
// Approving a draft puts it straight into the queue. Nothing is sent without approval.
export const STATUS = {
  pending: { label: 'Pending', tone: 'muted' },
  finding: { label: 'Email dhoond raha', tone: 'info', spin: true },
  not_found: { label: 'Email nahi mila', tone: 'warning' },
  drafting: { label: 'Drafting', tone: 'info', spin: true },
  drafted: { label: 'Draft ready', tone: 'accent' },
  queued: { label: 'Queue me', tone: 'accent-outline', icon: 'clock' },
  sending: { label: 'Bhej raha', tone: 'info', spin: true },
  sent: { label: 'Sent', tone: 'success' },
  failed: { label: 'Failed', tone: 'error' },
  skipped: { label: 'Skipped', tone: 'outline' },
};

// Something is happening in the background → poll listJobs
export const ACTIVE_STATUSES = ['finding', 'drafting', 'queued', 'sending'];
// Read-only: no edit / regenerate / approve. "sent" is locked forever.
export const LOCKED_STATUSES = ['queued', 'sending', 'sent', 'skipped'];
// Can't be deleted
export const UNDELETABLE_STATUSES = ['queued', 'sending', 'sent'];
// Rows the "Find emails + Draft" button runs on
export const PROCESSABLE_STATUSES = ['pending', 'failed'];

export const JOB_FILTERS = [
  { key: 'all', label: 'All', match: () => true },
  { key: 'pending', label: 'Pending', match: (j) => ['pending', 'finding', 'drafting'].includes(j.status) },
  { key: 'drafted', label: 'Draft ready', match: (j) => j.status === 'drafted' },
  { key: 'queued', label: 'Queued', match: (j) => j.status === 'queued' || j.status === 'sending' },
  { key: 'sent', label: 'Sent', match: (j) => j.status === 'sent' },
  { key: 'not_found', label: 'Email nahi mila', match: (j) => j.status === 'not_found' },
  { key: 'failed', label: 'Failed', match: (j) => j.status === 'failed' },
  { key: 'skipped', label: 'Skipped', match: (j) => j.status === 'skipped' },
  { key: 'replied', label: 'Replied', match: (j) => j.hasReply },
];

// Sending limits. Gmail personal accounts allow max 500 emails in a rolling 24h window.
export const DAILY_LIMIT_DEFAULT = 400;
export const DAILY_LIMIT_MAX = 500;
export const DAILY_LIMIT_WARMUP = 100; // above this: warm-up warning
export const DAILY_LIMIT_DANGER = 450; // above this: block-risk warning
export const GAP_DEFAULT = 3;
export const GAP_MIN = 1;
export const GAP_MAX = 30;

export const CATEGORIES = {
  interview: { label: 'Interview', tone: 'success' },
  positive: { label: 'Positive', tone: 'accent' },
  need_info: { label: 'Need info', tone: 'warning' },
  rejected: { label: 'Rejected', tone: 'error' },
  auto_reply: { label: 'Auto-reply', tone: 'muted' },
  bounce: { label: 'Bounce', tone: 'bounce' }, // the address doesn't exist (no AI)
  unclassified: { label: 'Unclassified', tone: 'outline' }, // waiting for AI (e.g. Groq's daily limit)
};

export const REPLY_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'unread', label: 'Unread' },
  ...Object.entries(CATEGORIES).map(([key, c]) => ({ key, label: c.label })),
];

export const CONFIDENCE = {
  high: { label: 'High', tone: 'success' },
  medium: { label: 'Medium', tone: 'accent' },
  low: { label: 'Low · check karo', tone: 'warning' },
};

export const EMAIL_RE = /^[^\s@,;|<>"]+@[^\s@,;|<>"]+\.[a-z]{2,}$/i;

export const PERSONAL_EMAIL_DOMAINS = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.in',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'proton.me',
  'protonmail.com',
  'rediffmail.com',
];

export const RESUME_MAX_BYTES = 5 * 1024 * 1024;

export const DEFAULT_PROJECTS = [
  { name: 'SchoolSphere', description: 'School management app (React Native + Express/MongoDB)' },
  { name: 'TalkMe', description: 'WhatsApp-style real-time chat app' },
  { name: 'MiniGPT', description: 'ChatGPT-style app with LLM integration (Android, iOS, web)' },
];

export const SKILL_SUGGESTIONS = [
  'React Native',
  'React',
  'JavaScript',
  'TypeScript',
  'Node.js',
  'Express',
  'MongoDB',
  'REST APIs',
  'Redux',
  'Firebase',
];

// Bulk-add sample: Company, email, role, about. Shows a given email, AI lookups, every separator,
// a company name taken from the email, a duplicate (Swiggy Pvt Ltd) and a line without a role (Groww).
export const SAMPLE_INPUT = `Razorpay, careers@razorpay.com, frontend, Payments gateway for Indian businesses
Zomato, , react native, Food delivery app
Swiggy, hr@swiggy.in, mern
Freshworks, , backend, CRM software company
hr@cred.club, mern
Postman | backend | API platform used by developers
Chargebee; fe
BrowserStack\tfull stack
Swiggy Pvt Ltd, , react native
Groww`;
