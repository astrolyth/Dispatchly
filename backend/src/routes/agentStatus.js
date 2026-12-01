const express = require('express');
const router = express.Router();
require('../middleware/idParams').guardIdParams(router);
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const {
  getStatusBoard,
  getUserStatus,
  updateStatus,
  getStatusHistory,
  getTeamStatusSummary,
  getSchedule,
  upsertSchedule,
  getTeamSchedules,
} = require('../controllers/agentStatusController');

// ── Status board ──────────────────────────────────────────────────────────────
router.get('/board',   requireAuth, requirePermission('status','read:all'), getStatusBoard);
router.get('/summary', requireAuth, requirePermission('status','read:all'), getTeamStatusSummary);

// ── Work schedules (must stay above '/:userId', which would swallow '/schedules')
router.get('/schedules',           requireAuth, requirePermission('schedule','read:all'), getTeamSchedules);
router.get('/schedules/:userId',   requireAuth, getSchedule);
router.put('/schedules/:userId',   requireAuth, upsertSchedule);

// ── Individual status ─────────────────────────────────────────────────────────
router.get('/:userId',         requireAuth, getUserStatus);
router.patch('/:userId',       requireAuth, updateStatus);
router.get('/:userId/history', requireAuth, getStatusHistory);

module.exports = router;
