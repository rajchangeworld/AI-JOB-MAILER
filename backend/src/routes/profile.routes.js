import { Router } from 'express';
import * as profile from '../controllers/profile.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { uploadResume } from '../middleware/upload.js';
import { asyncHandler } from '../utils/http.js';

const router = Router();
router.use(requireAuth);

router.get('/', asyncHandler(profile.getProfile));
router.post('/', uploadResume, asyncHandler(profile.saveProfile));
router.put('/', uploadResume, asyncHandler(profile.saveProfile));
router.get('/resume', asyncHandler(profile.getResume));

export default router;
