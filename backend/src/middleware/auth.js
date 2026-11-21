import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { ApiError, asyncHandler } from '../utils/http.js';
import { verifyAccessToken } from '../utils/tokens.js';

/**
 * Requires "Authorization: Bearer <accessToken>". Sets req.user.
 * 401 details.code: NO_TOKEN | TOKEN_EXPIRED (frontend then calls /auth/refresh) | TOKEN_INVALID
 */
export const requireAuth = asyncHandler(async (req, _res, next) => {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
  if (!match) throw ApiError.unauthorized('NO_TOKEN', 'Login required');

  let payload;
  try {
    payload = verifyAccessToken(match[1]);
  } catch (err) {
    if (err.name === 'TokenExpiredError') throw ApiError.unauthorized('TOKEN_EXPIRED', 'Access token expired');
    throw ApiError.unauthorized('TOKEN_INVALID', 'Invalid access token');
  }

  if (!mongoose.isValidObjectId(payload.sub)) throw ApiError.unauthorized('TOKEN_INVALID', 'Invalid access token');
  const user = await User.findById(payload.sub);
  if (!user) throw ApiError.unauthorized('TOKEN_INVALID', 'Account no longer exists');

  req.user = user;
  next();
});
