// Reply-To warning text (Profile page + send bar), pure functions — no browser, no network.   npm test
import { replyRoutingText } from '../src/utils/sendQueue.js';
import { maskEmail } from '../src/utils/format.js';

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};

const status = { from: 'c***@gmail.com', senderMismatch: true, replyTo: null };
const w = replyRoutingText(status);
check(w?.text === 'Companies ke reply SMTP_USER (c***@gmail.com) par aayenge — app wahi inbox padhta hai' && w.tone === 'info', 'senderEmail ≠ SMTP_USER, default → "Companies ke reply SMTP_USER (c***@gmail.com) par aayenge — app wahi inbox padhta hai"');
const on = replyRoutingText({ ...status, replyTo: 'a***@example.com' });
check(on?.tone === 'warning' && on.text === 'Reply-To ON: companies ke reply a***@example.com par jayenge — wo app me NAHI dikhenge', 'opt-in on → warning that replies will NOT show in the app');
check(replyRoutingText({ ...status, senderMismatch: false }) === null, 'senderEmail = SMTP_USER → no warning');
check(replyRoutingText(null) === null, 'no queue status yet → nothing');
check(replyRoutingText(status, { mismatch: true, replyTo: null })?.tone === 'info' && replyRoutingText({ ...status, senderMismatch: false }, { mismatch: true })?.text.startsWith('Companies ke reply'), 'Profile page: unsaved typed email can override the saved mismatch');
check(maskEmail('aarav.personal@example.com') === 'a***@example.com' && maskEmail('nope') === '', 'maskEmail matches the backend');

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
