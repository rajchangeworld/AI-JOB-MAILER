import { Router } from 'express';
import * as replies from '../controllers/replies.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/http.js';

// Every route is scoped to req.user — a user only ever sees their own reply threads.
const router = Router();
router.use(requireAuth);

router.get('/', asyncHandler(replies.listReplies));
router.get('/status', asyncHandler(replies.status)); // fixed paths before /:id
router.post('/check-now', asyncHandler(replies.checkNow));
router.get('/:id', asyncHandler(replies.getThread));
router.patch('/:id/read', asyncHandler(replies.markRead));
router.patch('/:id/archive', asyncHandler(replies.archiveThread));
router.post('/:id/ai-draft', asyncHandler(replies.aiDraft));
router.post('/:id/send', asyncHandler(replies.sendReply));

export default router;
