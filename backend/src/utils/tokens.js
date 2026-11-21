// Access tokens (JWT, short-lived, kept in memory by the frontend) and refresh sessions
// (opaque httpOnly cookie, 30-day sliding window, rotated on every refresh).
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Session } from '../models/Session.js';
import { User } from '../models/User.js';
import { ApiError } from './http.js';

export const REFRESH_COOKIE = 'ajm_rt';
const DAY_MS = 24 * 60 * 60 * 1000;
// After a rotation, the previous secret is still accepted for this long — enough for two tabs that
// refreshed at the same moment, too short to be useful to someone replaying a stolen cookie later.
const ROTATION_GRACE_MS = 30 * 1000;

export const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const randomToken = (bytes) => crypto.randomBytes(bytes).toString('base64url');

// ---------------------------------------------------------------- access token

export function signAccessToken(userId) {
  return jwt.sign({ sub: String(userId) }, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL,
    algorithm: 'HS256',
  });
}

/** Throws jsonwebtoken errors (TokenExpiredError, JsonWebTokenError) */
export const verifyAccessToken = (token) => jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'] });

// ---------------------------------------------------------------- refresh cookie

function cookieOptions() {
  return {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SAMESITE,
    path: '/api/auth',
  };
}

export function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE, token, { ...cookieOptions(), maxAge: env.REFRESH_TOKEN_DAYS * DAY_MS });
}

export function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE, cookieOptions());
}

/** "<sessionId>.<secret>" → { sessionId, secret } or null */
export function parseRefreshToken(raw) {
  if (typeof raw !== 'string') return null;
  const dot = raw.indexOf('.');
  if (dot < 1) return null;
  const sessionId = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!mongoose.isValidObjectId(sessionId) || secret.length < 32) return null;
  return { sessionId, secret };
}

const sessionExpiry = () => new Date(Date.now() + env.REFRESH_TOKEN_DAYS * DAY_MS);
const clientInfo = (req) => ({
  userAgent: String(req.get('user-agent') || '').slice(0, 300),
  ip: String(req.ip || '').slice(0, 64),
});

// ---------------------------------------------------------------- sessions

/** New session for this browser → refresh token string */
export async function createSession(userId, req) {
  const secret = randomToken(48);
  const session = await Session.create({
    user: userId,
    tokenHash: sha256(secret),
    expiresAt: sessionExpiry(),
    lastUsedAt: new Date(),
    ...clientInfo(req),
  });
  return `${session.id}.${secret}`;
}

export async function revokeAllSessions(userId) {
  await Session.updateMany({ user: userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

/**
 * Starts a session: sets the refresh cookie and returns { user, accessToken } for the JSON body.
 */
export async function startSession(res, req, user) {
  const refreshToken = await createSession(user._id, req);
  setRefreshCookie(res, refreshToken);
  return { user: user.toPublic(), accessToken: signAccessToken(user._id) };
}

const refreshInvalid = (message = 'Session expired — please log in again') =>
  ApiError.unauthorized('REFRESH_INVALID', message);

/**
 * Validates + rotates a refresh token.
 * @returns {{ user, refreshToken: string | null }}  refreshToken is null when answering inside the
 *          rotation grace window (the browser already holds the newer cookie).
 * @throws 401 REFRESH_INVALID
 */
export async function rotateSession(rawToken, req) {
  const parsed = parseRefreshToken(rawToken);
  if (!parsed) throw refreshInvalid();

  const now = new Date();
  const presentedHash = sha256(parsed.secret);
  const newSecret = randomToken(48);

  // Atomic compare-and-set: only one concurrent request can rotate a given secret
  const rotated = await Session.findOneAndUpdate(
    { _id: parsed.sessionId, tokenHash: presentedHash, revokedAt: null, expiresAt: { $gt: now } },
    {
      $set: {
        tokenHash: sha256(newSecret),
        prevTokenHash: presentedHash,
        rotatedAt: now,
        expiresAt: sessionExpiry(), // sliding 30 days
        lastUsedAt: now,
        ...clientInfo(req),
      },
    },
    { returnDocument: 'after' }
  );

  if (rotated) {
    const user = await User.findById(rotated.user);
    if (!user) {
      await Session.updateOne({ _id: rotated._id }, { $set: { revokedAt: now } });
      throw refreshInvalid();
    }
    return { user, refreshToken: `${rotated.id}.${newSecret}` };
  }

  // Didn't rotate — find out why
  const session = await Session.findById(parsed.sessionId);
  if (!session || session.revokedAt || session.expiresAt <= now) throw refreshInvalid();

  const justRotated = session.rotatedAt && now - session.rotatedAt < ROTATION_GRACE_MS;
  if (session.prevTokenHash === presentedHash && justRotated) {
    // Another tab refreshed this session a moment ago: answer without rotating again
    const user = await User.findById(session.user);
    if (!user) throw refreshInvalid();
    return { user, refreshToken: null };
  }

  // A secret that was already rotated away is being used again → the cookie was copied.
  console.warn(`⚠ Refresh token reuse detected for user ${session.user} — revoking all sessions`);
  await revokeAllSessions(session.user);
  throw refreshInvalid('Session ended for security reasons — please log in again');
}

/** Revokes the session behind this cookie (logout). Silent if the cookie is unknown. */
export async function revokeSessionByToken(rawToken) {
  const parsed = parseRefreshToken(rawToken);
  if (!parsed) return;
  const hash = sha256(parsed.secret);
  await Session.updateOne(
    { _id: parsed.sessionId, revokedAt: null, $or: [{ tokenHash: hash }, { prevTokenHash: hash }] },
    { $set: { revokedAt: new Date() } }
  );
}
