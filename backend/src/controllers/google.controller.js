// Google, two flows through ONE callback (GET /api/auth/google/callback — the only redirect URI to register):
//   - "Continue with Google": sign in / sign up (scopes openid email profile). No Google token is kept.
//   - "Connect with Google": send from the user's Gmail with the Gmail API (gmail.send, + gmail.readonly when
//     "Show replies in the app" is on). The refresh token is kept, AES-256-GCM encrypted.
// Both: state + PKCE (S256) + nonce in a signed httpOnly cookie (10 min, single use); the id_token is verified.
// Tokens never appear in a URL, a response, a log line or an error.
import { env } from '../config/env.js';
import { Profile } from '../models/Profile.js';
import { User } from '../models/User.js';
import { ApiError } from '../utils/http.js';
import { maskEmail } from '../utils/mask.js';
import { STATE_COOKIE, newPkce, openState, randomValue, sameValue, sealState, stateCookieOptions } from '../utils/oauthState.js';
import { encKeyStatus } from '../utils/secretBox.js';
import { startSession } from '../utils/tokens.js';
import { authUrl, exchangeCode, revokeToken, SCOPES, verifyIdToken } from '../services/google.js';
import { GMAIL_MESSAGES, sealRefreshToken, storedRefreshToken } from '../services/mailAccount.js';
import { accountChanged } from '../services/sendWorker.js';

export const GOOGLE_OFF_MESSAGE = 'Google login is not set up yet';
const frontend = (path) => `${env.FRONTEND_URLS[0]}${path}`;
const returnPath = (to) => (to === 'onboarding' ? '/onboarding' : '/app/profile');

// GoogleError code → the short code the frontend turns into a message (?error= / ?gmail_error=)
const ERROR_CODE = {
  nonce: 'google_state',
  email_unverified: 'google_unverified',
  network: 'google_network',
  client: 'google_config',
};

/** New state / PKCE / nonce → cookie; → the consent URL */
function begin(res, { scopes, offline, loginHint, ...flow }) {
  const { verifier, challenge } = newPkce();
  const state = randomValue(24);
  const nonce = randomValue(24);
  res.cookie(STATE_COOKIE, sealState({ ...flow, s: state, v: verifier, n: nonce }), stateCookieOptions());
  return authUrl({ scopes, state, challenge, nonce, offline, loginHint });
}

/** GET /api/auth/google/start → 302 to Google (sign in / sign up) */
export function startLogin(_req, res) {
  if (!env.GOOGLE_ENABLED) return res.redirect(frontend('/login?error=google_off'));
  return res.redirect(begin(res, { p: 'login', scopes: SCOPES.login, offline: false }));
}

/**
 * GET /api/profile/gmail/google/start?replies=1&returnTo=profile|onboarding 🔒 → { url }
 * Called with fetch (the access token lives in memory, a plain link can't carry it); the page then goes to `url`.
 */
export function startConnect(req, res) {
  if (!env.GOOGLE_ENABLED) throw new ApiError(503, GOOGLE_OFF_MESSAGE);
  if (encKeyStatus() !== 'set') throw new ApiError(503, GMAIL_MESSAGES.noKey);
  const replies = !['0', 'false', 'off', 'no'].includes(String(req.query.replies ?? '1').toLowerCase());
  const scopes = ['openid', 'email', SCOPES.send, ...(replies ? [SCOPES.read] : [])];
  const url = begin(res, {
    p: 'connect',
    u: String(req.user._id),
    r: replies,
    t: req.query.returnTo === 'onboarding' ? 'onboarding' : 'profile',
    scopes,
    offline: true, // a refresh token
    loginHint: req.user.googleId ? req.user.email : undefined, // signed up with Google → suggest that account
  });
  res.json({ url });
}

/** GET /api/auth/google/callback?code&state (both flows) → 302 to the app; never a token in the URL */
export async function callback(req, res) {
  const flow = openState(req.cookies?.[STATE_COOKIE]);
  const { maxAge, ...clear } = stateCookieOptions();
  void maxAge;
  res.clearCookie(STATE_COOKIE, clear); // single use
  const back = (code) =>
    res.redirect(frontend(flow?.p === 'connect' ? `${returnPath(flow.t)}?gmail_error=${code}` : `/login?error=${code}`));

  if (!env.GOOGLE_ENABLED) return back('google_off');
  if (!flow || !sameValue(req.query.state, flow.s)) return back('google_state'); // forged / old / other tab
  if (req.query.error) return back(req.query.error === 'access_denied' ? 'google_denied' : 'google_failed');
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  if (!code) return back('google_failed');

  let tokens;
  let claims;
  try {
    tokens = await exchangeCode({ code, verifier: flow.v }); // PKCE: Google checks the verifier
    claims = await verifyIdToken(tokens.idToken, { nonce: flow.n });
  } catch (err) {
    console.log(`[google] ${flow.p} rejected · ${err.code || 'error'}`); // a code only
    return back(ERROR_CODE[err.code] || 'google_failed');
  }
  try {
    if (flow.p === 'connect') return await finishConnect(req, res, flow, claims, tokens, back);
    return await finishLogin(req, res, claims, back);
  } catch (err) {
    console.error(`✖ google ${flow.p}: ${err.code || err.name || 'error'}`);
    return back('google_failed');
  }
}

const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** Find by Google id → else by the verified email (link it) → else a new account. Then a normal session. */
async function finishLogin(req, res, claims, back) {
  const email = String(claims.email).trim().toLowerCase();
  let how = 'login';
  let user = await User.findOne({ googleId: claims.sub });
  if (!user) {
    user = await User.findOne({ email });
    if (user) {
      if (user.googleId && user.googleId !== claims.sub) return back('google_conflict');
      user.googleId = claims.sub; // same verified email → the same person
      how = 'linked';
    } else {
      const name = cleanName(claims.name || claims.given_name) || cleanName(email.split('@')[0]) || 'Friend';
      try {
        user = await User.create({ name, email, googleId: claims.sub, passwordHash: null, passwordSet: false, lastLoginAt: new Date() });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        user = await User.findOne({ $or: [{ googleId: claims.sub }, { email }] }); // a parallel sign-up won
        if (!user) throw err;
      }
      await Profile.create({ user: user._id, fullName: user.name, senderEmail: email }).catch((err) => {
        if (err?.code !== 11000) throw err;
      });
      how = 'signup';
    }
  }
  user.lastLoginAt = new Date();
  await user.save();
  await startSession(res, req, user); // refresh cookie (ajm_rt) — exactly like a password login
  console.log(`[google] ${how} · ${maskEmail(email)}`);
  return res.redirect(frontend('/auth/google/done')); // the app calls /auth/refresh from there
}

/** Save the Gmail + its refresh token (encrypted); App Password data goes (one method at a time) */
async function finishConnect(_req, res, flow, claims, tokens, back) {
  const user = await User.findById(flow.u).select('_id').lean();
  if (!user) return back('google_failed');
  if (!tokens.refreshToken) return back('google_no_refresh');
  const granted = tokens.scope.split(/\s+/).filter(Boolean);
  if (!granted.includes(SCOPES.send)) {
    await revokeToken(tokens.refreshToken); // unusable without "send email": don't keep a grant around
    return back('google_scope');
  }
  const repliesEnabled = granted.includes(SCOPES.read);
  const email = String(claims.email).trim().toLowerCase();
  const previous = await storedRefreshToken(user._id);
  await Profile.updateOne(
    { user: user._id },
    {
      $set: {
        'gmail.method': 'google',
        'gmail.address': email,
        'gmail.tokenEnc': sealRefreshToken(user._id, tokens.refreshToken),
        'gmail.scopes': granted.filter((s) => s.startsWith('https://www.googleapis.com/auth/gmail')),
        'gmail.repliesEnabled': repliesEnabled,
        'gmail.connectedAt': new Date(),
        'gmail.status': 'connected',
        'gmail.lastError': '',
        senderEmail: email, // the signature too
      },
      $unset: { 'gmail.passEnc': 1 },
    },
    { upsert: true },
  );
  if (previous && previous !== tokens.refreshToken) await revokeToken(previous); // the old grant isn't needed
  accountChanged(user._id);
  console.log(`[gmail] user ${user._id} · connected with Google ${maskEmail(email)}${repliesEnabled ? ' (+ replies)' : ' (send only)'}`);
  return res.redirect(frontend(`${returnPath(flow.t)}?gmail=connected`));
}
