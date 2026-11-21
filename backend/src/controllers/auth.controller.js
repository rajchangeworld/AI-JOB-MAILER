import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { DUMMY_HASH, User } from '../models/User.js';
import { Profile } from '../models/Profile.js';
import { ApiError } from '../utils/http.js';
import { sendPasswordResetEmail } from '../utils/mailer.js';
import { isEmail, normalizeEmail, passwordError, throwIfErrors, validateSignup } from '../utils/validate.js';
import {
  REFRESH_COOKIE,
  clearRefreshCookie,
  createSession,
  randomToken,
  revokeAllSessions,
  revokeSessionByToken,
  rotateSession,
  setRefreshCookie,
  sha256,
  signAccessToken,
  startSession,
} from '../utils/tokens.js';

const LOGIN_FAILED = 'Wrong email or password';
const RESET_INVALID = 'This reset link has expired or is invalid — request a new one';
const FORGOT_REPLY = 'If this email is registered, a reset link has been sent';
const RESET_TTL_MS = 30 * 60 * 1000;

/** POST /api/auth/signup { name, email, password } → 201 { user, accessToken } */
export async function signup(req, res) {
  const { name, email, password } = validateSignup(req.body);
  if (await User.exists({ email })) throw ApiError.conflict('This email is already registered — please log in');

  const user = new User({ name, email, lastLoginAt: new Date() });
  await user.setPassword(password);
  await user.save(); // a parallel signup with the same email hits the unique index → 409
  await Profile.create({ user: user._id, fullName: name, senderEmail: email });

  res.status(201).json(await startSession(res, req, user));
}

/** POST /api/auth/login { email, password } → { user, accessToken } */
export async function login(req, res) {
  const email = normalizeEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  throwIfErrors({
    email: email ? '' : 'Email is required',
    password: password ? '' : 'Password is required',
  });

  const user = await User.findOne({ email }).select('+passwordHash');
  // Same work and the same answer whether or not the email exists (or has no password: a Google-only account)
  const ok = user?.passwordHash ? await user.checkPassword(password) : (await bcrypt.compare(password, DUMMY_HASH), false);
  if (!ok) throw new ApiError(401, LOGIN_FAILED);

  user.lastLoginAt = new Date();
  await user.save();
  res.json(await startSession(res, req, user));
}

/** POST /api/auth/refresh (cookie) → rotates the session → { user, accessToken } + new cookie */
export async function refresh(req, res) {
  try {
    const { user, refreshToken } = await rotateSession(req.cookies?.[REFRESH_COOKIE], req);
    if (refreshToken) setRefreshCookie(res, refreshToken);
    res.json({ user: user.toPublic(), accessToken: signAccessToken(user._id) });
  } catch (err) {
    if (err.status === 401) clearRefreshCookie(res);
    throw err;
  }
}

/** POST /api/auth/logout (cookie) → ends this browser's session */
export async function logout(req, res) {
  await revokeSessionByToken(req.cookies?.[REFRESH_COOKIE]);
  clearRefreshCookie(res);
  res.json({ ok: true });
}

/** POST /api/auth/logout-all 🔒 → ends every session of this user */
export async function logoutAll(req, res) {
  await revokeAllSessions(req.user._id);
  clearRefreshCookie(res);
  res.json({ ok: true });
}

/** GET /api/auth/me 🔒 */
export function me(req, res) {
  res.json({ user: req.user.toPublic() });
}

/** POST /api/auth/forgot-password { email } → always the same answer */
export async function forgotPassword(req, res) {
  const raw = req.body?.email;
  if (!isEmail(raw)) throw ApiError.fields({ email: 'Enter a valid email address' });

  const user = await User.findOne({ email: normalizeEmail(raw) });
  if (user) {
    const token = randomToken(32);
    user.resetTokenHash = sha256(token);
    user.resetTokenExpires = new Date(Date.now() + RESET_TTL_MS);
    await user.save();
    const link = `${env.FRONTEND_URLS[0]}/reset-password?token=${encodeURIComponent(token)}`;
    // Not awaited: SMTP time would otherwise reveal whether the account exists
    sendPasswordResetEmail({ to: user.email, name: user.name, link }).catch((err) =>
      console.error(`✖ Reset email to ${user.email} failed: ${err.message}`)
    );
  }
  res.json({ ok: true, message: FORGOT_REPLY });
}

/** POST /api/auth/reset-password { token, password } → logged in on this browser, everywhere else out */
export async function resetPassword(req, res) {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const password = req.body?.password;
  if (!token) throw ApiError.badRequest(RESET_INVALID);

  const user = await User.findOne({
    resetTokenHash: sha256(token),
    resetTokenExpires: { $gt: new Date() },
  }).select('+resetTokenHash +resetTokenExpires');
  if (!user) throw ApiError.badRequest(RESET_INVALID);

  throwIfErrors({ password: passwordError(password) });

  await user.setPassword(password);
  user.resetTokenHash = undefined; // single use
  user.resetTokenExpires = undefined;
  user.lastLoginAt = new Date();
  await user.save();

  await revokeAllSessions(user._id);
  res.json(await startSession(res, req, user));
}

/**
 * POST /api/auth/change-password 🔒 { currentPassword, newPassword } → { ok, accessToken, user }
 * A Google-only account (no password yet) sets its first password here: no current password is asked.
 */
export async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body || {};
  const user = await User.findById(req.user._id).select('+passwordHash');
  const settingFirst = !user.passwordHash;

  if (!settingFirst && !(await user.checkPassword(currentPassword))) {
    throw ApiError.fields({ currentPassword: 'Current password is wrong' }, 'Current password is wrong');
  }
  const pwErr = passwordError(newPassword);
  throwIfErrors({
    newPassword: pwErr || (!settingFirst && newPassword === currentPassword ? 'Use a different password from the current one' : ''),
  });

  await user.setPassword(newPassword);
  await user.save();

  // Every other device is logged out; this browser gets a fresh session
  await revokeAllSessions(user._id);
  setRefreshCookie(res, await createSession(user._id, req));
  res.json({ ok: true, accessToken: signAccessToken(user._id), user: user.toPublic() });
}

/** GET /api/auth/providers → { google } — is "Continue with Google" set up on this server? */
export function providers(_req, res) {
  res.json({ google: env.GOOGLE_ENABLED });
}
