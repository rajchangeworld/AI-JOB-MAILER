// "Sending Gmail" texts (Profile page + send bar), pure functions — no browser, no network.   npm test
import {
  APP_PASSWORD_WARNING,
  appPasswordError,
  connectErrorText,
  gmailStatusText,
  loginErrorText,
  methodLabel,
  senderNote,
  GEN_KEY_COMMAND,
  TWO_STEP_URL,
  APP_PASSWORDS_URL,
} from '../src/utils/gmail.js';
import { ONBOARDING_STEPS, stepAfterGoogle } from '../src/utils/onboarding.js';
import { offText, pausedText } from '../src/utils/sendQueue.js';
import { maskEmail } from '../src/utils/format.js';
import * as sendQueue from '../src/utils/sendQueue.js';

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};

// App Password box
check(appPasswordError('abcd efgh ijkl mnop') === '' && appPasswordError('abcdefghijklmnop') === '', 'App Password: 16 letters, spaces allowed');
check(/16 letters/.test(appPasswordError('abcd efgh')) && /this has 8/.test(appPasswordError('abcd efgh')), 'too short → says how many it has');
check(/Paste/.test(appPasswordError('   ')), 'empty → "Paste the 16-letter App Password"');

// status line
check(gmailStatusText({ connected: true, method: 'google', status: 'connected', email: 'r***@gmail.com' }).title === 'Connected with Google ✓ r***@gmail.com', 'Google → "Connected with Google ✓ r***@gmail.com"');
check(gmailStatusText({ connected: true, method: 'app_password', status: 'connected', email: 'r***@gmail.com' }).title === 'Connected with App Password ✓ r***@gmail.com', 'App Password → "Connected with App Password ✓ …"');
const expired = gmailStatusText({ connected: true, method: 'google', status: 'auth_failed', email: 'r***@gmail.com' });
check(/Google access expired/.test(expired.title) && /Connect with Google/.test(expired.help), 'Google access expired → asks to press "Connect with Google" again');
const failed = gmailStatusText({ connected: true, status: 'auth_failed', email: 'r***@gmail.com' });
check(/login failed/.test(failed.title) && /new one/.test(failed.help), 'login failed → asks for a new App Password');
check(gmailStatusText({ connected: false }).title === 'Not connected', 'not connected');
check(GEN_KEY_COMMAND === 'npm run gen-key --prefix backend', 'the command shown when SMTP_ENC_KEY is missing');

// send bar sender line
check(senderNote({ from: 'r***@gmail.com', fromSource: 'profile', senderWarning: null })?.text === 'From: r***@gmail.com', 'own Gmail → "From: r***@gmail.com"');
const warn = senderNote({ from: 's***@gmail.com', fromSource: 'env', senderWarning: 'Emails will go from s***@gmail.com for now — connect your Gmail in Profile' });
check(warn?.tone === 'warning' && warn.text === 'Emails will go from s***@gmail.com for now — connect your Gmail in Profile', 'not connected → the warning to connect Gmail');
check(senderNote(null) === null, 'no queue status yet → nothing');
check(senderNote({ from: 'r***@gmail.com', fromSource: 'profile', fromMethod: 'google' }).text === 'From: r***@gmail.com (Google)', 'own Gmail via Google → "From: r***@gmail.com (Google)"');
const needs = senderNote({ needsGmail: true, fromSource: 'none', from: '', smtpMessage: 'Connect your Gmail in Profile first — emails go out from your own Gmail' });
check(needs.tone === 'error' && needs.connect && /Connect your Gmail in Profile first/.test(needs.text), 'no Gmail (not the owner) → "Connect your Gmail in Profile first" + a Connect Gmail button');
check(warn.connect === true, 'owner on SMTP_USER → the warning also offers "Connect Gmail"');

// Google sign-in / connect errors (?error= / ?gmail_error=)
check(loginErrorText('google_off') === 'Google login is not set up yet' && loginErrorText('') === '' && /try again/.test(loginErrorText('weird_code')), 'login error texts (unknown code → a generic one)');
check(/expired or was opened in another tab/.test(loginErrorText('google_state')) && /cancelled/.test(loginErrorText('google_denied')) && /verified/.test(loginErrorText('google_unverified')), 'state / cancelled / unverified explained');
check(/Send email on your behalf/.test(connectErrorText('google_scope')) && /permissions/.test(connectErrorText('google_no_refresh')), 'connect errors say what to do');
check(methodLabel('google') === 'Google' && methodLabel('app_password') === 'App Password' && methodLabel('') === '', 'method labels');
check(/whole Gmail/.test(APP_PASSWORD_WARNING) && /separate Gmail/.test(APP_PASSWORD_WARNING) && /delete/.test(APP_PASSWORD_WARNING), 'App Password warning: whole Gmail access, use a separate Gmail, can delete it');
check(TWO_STEP_URL === 'https://myaccount.google.com/signinoptions/twosv' && APP_PASSWORDS_URL === 'https://myaccount.google.com/apppasswords', 'guide links: 2-Step Verification + App passwords');

// onboarding: "How will you send emails?" first, skippable; back from Google → that step
check(ONBOARDING_STEPS[0].key === 'gmail' && ONBOARDING_STEPS[0].title === 'How will you send emails?' && ONBOARDING_STEPS[0].optional, 'onboarding starts with "How will you send emails?" (Skip for now allowed)');
check(ONBOARDING_STEPS.map((s) => s.key).join() === 'gmail,basic,about,sending', 'then Basic, About you, Resume & sending');
check(stepAfterGoogle(new URLSearchParams('gmail=connected')) === 0 && stepAfterGoogle(new URLSearchParams('gmail_error=google_scope')) === 0 && stepAfterGoogle(new URLSearchParams('')) === null, 'back from Google (?gmail= / ?gmail_error=) → the Gmail step');

// paused / off texts
check(/Connect your Gmail again in Profile/.test(pausedText({ pausedReason: 'smtp_auth', fromSource: 'profile' }).help), 'paused (own Gmail login failed) → "Connect your Gmail again in Profile"');
check(/backend\/\.env/.test(pausedText({ pausedReason: 'smtp_auth', fromSource: 'env' }).help), 'paused (SMTP_USER login failed) → fix backend/.env');
check(offText({ fromSource: 'profile', smtpReason: 'gmail_auth', smtpMessage: 'Gmail login failed — connect your Gmail again in Profile' }) === 'Gmail login failed — connect your Gmail again in Profile', 'sending off (own Gmail) → the server message');
check(/Connect your Gmail/.test(offText({ fromSource: 'none', smtpReason: 'no_gmail', smtpMessage: 'Connect your Gmail in Profile first — emails go out from your own Gmail' })), 'sending off (no Gmail) → "Connect your Gmail in Profile first"');
check(!('replyRoutingText' in sendQueue), 'the Reply-To warning helper is gone');
check(maskEmail('aarav.personal@example.com') === 'a***@example.com' && maskEmail('nope') === '', 'maskEmail matches the backend');

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
