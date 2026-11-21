import { Router } from 'express';
import * as jobs from '../controllers/jobs.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler } from '../utils/http.js';

// Every route is scoped to req.user — a user only ever sees or changes their own rows.
const router = Router();
router.use(requireAuth);

router.get('/', asyncHandler(jobs.listJobs));
router.get('/stats', asyncHandler(jobs.getStats));
router.get('/ai-status', asyncHandler(jobs.aiStatus));
router.get('/send-preview', asyncHandler(jobs.sendPreview));
router.get('/queue-status', asyncHandler(jobs.queueStatus));
router.post('/send', asyncHandler(jobs.startSend));
router.post('/queue/pause', asyncHandler(jobs.pauseSending));
router.post('/queue/resume', asyncHandler(jobs.resumeSending));
router.post('/reset-test-sends', asyncHandler(jobs.resetTestSends));
router.post('/preview', asyncHandler(jobs.previewJobs));
router.post('/bulk', asyncHandler(jobs.bulkCreate));
router.post('/process', asyncHandler(jobs.processJobs));
router.post('/bulk-action', asyncHandler(jobs.bulkAction)); // archive / unarchive / delete many
router.patch('/reorder', asyncHandler(jobs.reorderJobs)); // fixed paths before /:id, or they'd be taken as ids
router.patch('/:id', asyncHandler(jobs.updateJob));
router.delete('/:id', asyncHandler(jobs.deleteJob));
router.patch('/:id/archive', asyncHandler(jobs.archiveJob));
router.post('/:id/send-again', asyncHandler(jobs.sendAgain));
router.post('/:id/regenerate', asyncHandler(jobs.regenerateDraft));
router.post('/:id/find', asyncHandler(jobs.findAgain));
router.post('/:id/cancel', asyncHandler(jobs.cancelJob));
router.post('/:id/retry', asyncHandler(jobs.retryJob));

export default router;
