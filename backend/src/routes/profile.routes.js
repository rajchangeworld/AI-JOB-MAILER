import { Router } from 'express';
import * as profile from '../controllers/profile.controller.js';
import * as google from '../controllers/google.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { uploadResume } from '../middleware/upload.js';
import { asyncHandler } from '../utils/http.js';

const router = Router();
router.use(requireAuth);

router.get('/', asyncHandler(profile.getProfile));
router.post('/', uploadResume, asyncHandler(profile.saveProfile));
router.put('/', uploadResume, asyncHandler(profile.saveProfile));
router.get('/resume', asyncHandler(profile.getResume));
router.post('/gmail', asyncHandler(profile.connectGmail)); // "Connect & test" / change the App Password (JSON body)
router.delete('/gmail', asyncHandler(profile.disconnectGmail));
router.get('/gmail/google/start', google.startConnect); // "Connect with Google" → { url } (fetch, then go there)

export default router;
