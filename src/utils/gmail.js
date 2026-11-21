// "Sending Gmail" texts — pure functions, used by the Profile page and the send bar (tested in test/sender.test.mjs).

export const GEN_KEY_COMMAND = 'npm run gen-key --prefix backend';

/** Gmail shows App Passwords as "abcd efgh ijkl mnop": 16 letters, spaces are fine. → error text or '' */
export function appPasswordError(input) {
  const v = String(input || '').replace(/\s+/g, '');
  if (!v) return 'Paste the 16-letter App Password';
  if (!/^[A-Za-z0-9]{16}$/.test(v)) return `App Password = 16 letters (spaces are fine) — this has ${v.length}`;
  return '';
}

/** 'google' → 'Google', 'app_password' → 'App Password' */
export const methodLabel = (method) => (method === 'google' ? 'Google' : method === 'app_password' ? 'App Password' : '');

/** profile.gmail → { title, help } for the status line */
export function gmailStatusText(g) {
  if (!g?.connected) return { title: 'Not connected', help: 'Connect a Gmail so emails go out from it.' };
  if (g.status === 'auth_failed') {
    return g.method === 'google'
      ? { title: `Google access expired — ${g.email}`, help: 'Press "Connect with Google" again to keep sending (Google asks again after a while).' }
      : { title: `Gmail login failed — ${g.email}`, help: 'The App Password stopped working. Enter a new one (Change password) to send again.' };
  }
  return { title: `Connected with ${methodLabel(g.method) || 'App Password'} ✓ ${g.email}`, help: '' };
}

/**
 * The send bar's sender line (GET /jobs/queue-status) → { tone, text, connect } | null
 *   own Gmail → "From: r***@gmail.com (Google)" · owner without one → the SMTP_USER warning ·
 *   anyone else without one → sending is off until they connect (connect: true → a "Connect Gmail" button)
 */
export function senderNote(status) {
  if (!status) return null;
  if (status.needsGmail) return { tone: 'error', text: status.smtpMessage || 'Connect your Gmail in Profile first', connect: true };
  if (!status.from) return null;
  if (status.senderWarning) return { tone: 'warning', text: status.senderWarning, connect: true };
  const how = status.fromSource === 'profile' ? methodLabel(status.fromMethod) : '';
  return { tone: 'info', text: `From: ${status.from}${how ? ` (${how})` : ''}`, connect: false };
}

// ---------------------------------------------------------------- Google

const LOGIN_ERRORS = {
  google_off: 'Google login is not set up yet',
  google_state: 'The Google sign-in expired or was opened in another tab — try again',
  google_denied: 'Google sign-in was cancelled',
  google_unverified: 'Your Google account has no verified email address',
  google_conflict: 'This email is already linked to a different Google account',
  google_network: "Couldn't reach Google — check your internet connection",
  google_config: 'Google login is set up wrong on the server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)',
  google_failed: 'Could not sign in with Google — try again',
};
/** /login?error=<code> → the message ('' for none) */
export const loginErrorText = (code) => (code ? LOGIN_ERRORS[code] || LOGIN_ERRORS.google_failed : '');

const CONNECT_ERRORS = {
  google_off: 'Google login is not set up yet',
  google_scope: 'Gmail was not connected: on the Google screen, tick "Send email on your behalf" — then try again',
  google_no_refresh: "Google didn't give lasting access. Remove the app at myaccount.google.com/permissions, then connect again",
  google_denied: 'Connecting was cancelled',
  google_state: 'The Google screen expired or was opened in another tab — press "Connect with Google" again',
  google_unverified: 'That Google account has no verified email address',
  google_network: "Couldn't reach Google — check your internet connection",
  google_config: 'Google is set up wrong on the server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)',
  google_failed: 'Could not connect with Google — try again',
};
/** ?gmail_error=<code> (Profile / onboarding) → the message ('' for none) */
export const connectErrorText = (code) => (code ? CONNECT_ERRORS[code] || CONNECT_ERRORS.google_failed : '');

export const TWO_STEP_URL = 'https://myaccount.google.com/signinoptions/twosv';
export const APP_PASSWORDS_URL = 'https://myaccount.google.com/apppasswords';

export const APP_PASSWORD_WARNING =
  'An App Password lets the app read and send from your whole Gmail. Using a separate Gmail for job applications is better. You can delete it any time in your Google Account.';
