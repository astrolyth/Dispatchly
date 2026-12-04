import express from 'express';
const router = express.Router();
guardIdParams(router);
import { guardIdParams } from '../middleware/idParams.ts';
import { requireAuth } from '../middleware/auth.ts';
import { requirePermission } from '../middleware/rbac.ts';
import {
  getStatusBoard,
  getUserStatus,
  updateStatus,
  getStatusHistory,
  getTeamStatusSummary,
  getSchedule,
  upsertSchedule,
  getTeamSchedules,
} from '../controllers/agentStatusController.ts';

// ── Status board ──────────────────────────────────────────────────────────────
router.get('/board', requireAuth, requirePermission('status', 'read:all'), getStatusBoard);
router.get('/summary', requireAuth, requirePermission('status', 'read:all'), getTeamStatusSummary);

// ── Work schedules (must stay above '/:userId', which would swallow '/schedules')
router.get('/schedules', requireAuth, requirePermission('schedule', 'read:all'), getTeamSchedules);
router.get('/schedules/:userId', requireAuth, getSchedule);
router.put('/schedules/:userId', requireAuth, upsertSchedule);

// ── Individual status ─────────────────────────────────────────────────────────
router.get('/:userId', requireAuth, getUserStatus);
router.patch('/:userId', requireAuth, updateStatus);
router.get('/:userId/history', requireAuth, getStatusHistory);

export default router;
