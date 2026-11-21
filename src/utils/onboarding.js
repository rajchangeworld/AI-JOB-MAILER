// The onboarding wizard's steps (pure data — tested in test/companies.test.mjs).
// "How will you send emails?" comes first: connecting with Google leaves the page and comes back, and nothing typed
// in later steps can be lost that way. The connected Gmail then fills in the sender address in "Basic".
export const ONBOARDING_STEPS = [
  {
    key: 'gmail',
    title: 'How will you send emails?',
    desc: 'Emails go out from your own Gmail, so replies come back to you.',
    optional: true, // "Skip for now" → Companies shows a "connect your Gmail" banner
  },
  { key: 'basic', title: 'Basic', desc: 'Who you are, and the links recruiters will see.' },
  { key: 'about', title: 'About you', desc: 'AI uses this to write every draft — be specific.' },
  {
    key: 'sending',
    title: 'Resume & sending',
    desc: 'Your resume is attached to every email. Pick a Gmail-safe pace.',
  },
];

/** Back from "Connect with Google" (?gmail=connected / ?gmail_error=…) → open the Gmail step again */
export const stepAfterGoogle = (params) => (params.get('gmail') || params.get('gmail_error') ? 0 : null);
