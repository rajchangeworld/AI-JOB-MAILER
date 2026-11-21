import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as auth from '../controllers/auth.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/http.js';

const limiterDefaults = { standardHeaders: 'draft-8', legacyHeaders: false };

// signup + login share one budget: 10 failed attempts per 15 min per IP.
// Successful requests don't count, so a normal user is never locked out by logging in.
const credentialsLimiter = rateLimit({
  ...limiterDefaults,
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  message: { message: 'Bahut zyada try kiye — 15 minute baad dobara karo' },
});

// forgot + reset: 5 per hour per IP
const recoveryLimiter = rateLimit({
  ...limiterDefaults,
  windowMs: 60 * 60 * 1000,
  limit: 5,
  message: { message: 'Bahut zyada try kiye — 1 ghante baad dobara karo' },
});

const router = Router();

router.post('/signup', credentialsLimiter, asyncHandler(auth.signup));
router.post('/login', credentialsLimiter, asyncHandler(auth.login));
router.post('/refresh', asyncHandler(auth.refresh));
router.post('/logout', asyncHandler(auth.logout));
router.post('/logout-all', requireAuth, asyncHandler(auth.logoutAll));
router.get('/me', requireAuth, auth.me);
router.post('/forgot-password', recoveryLimiter, asyncHandler(auth.forgotPassword));
router.post('/reset-password', recoveryLimiter, asyncHandler(auth.resetPassword));
router.post('/change-password', requireAuth, asyncHandler(auth.changePassword));

export default router;
