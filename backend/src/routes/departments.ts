import express from 'express';
const router = express.Router();
guardIdParams(router);
import { guardIdParams } from '../middleware/idParams.ts';
import { requireAuth } from '../middleware/auth.ts';
import { requirePermission } from '../middleware/rbac.ts';
import {
  getDepartments,
  getDepartment,
  createDepartment,
  updateDepartment,
  deleteDepartment,
  getTeams,
  getTeam,
  createTeam,
  updateTeam,
  addTeamMember,
  removeTeamMember,
  getOrgChart,
  getUserHierarchy,
} from '../controllers/departmentController.ts';

// ── Org chart ────────────────────────────────────────────────────────────────
router.get('/org-chart', requireAuth, requirePermission('departments', 'read'), getOrgChart);
router.get(
  '/hierarchy/:userId',
  requireAuth,
  requirePermission('departments', 'read'),
  getUserHierarchy
);
router.get('/hierarchy', requireAuth, requirePermission('departments', 'read'), getUserHierarchy);

// ── Teams (must stay above '/:id', which would swallow '/teams') ─────────────
router.get('/teams', requireAuth, requirePermission('departments', 'read'), getTeams);
router.get('/teams/:id', requireAuth, requirePermission('departments', 'read'), getTeam);
router.post('/teams', requireAuth, requirePermission('departments', 'manage'), createTeam);
router.patch('/teams/:id', requireAuth, requirePermission('departments', 'manage'), updateTeam);

// ── Team membership ────────────────────────────────────────────────────────────
router.post(
  '/teams/:team_id/members',
  requireAuth,
  requirePermission('departments', 'manage'),
  addTeamMember
);
router.delete(
  '/teams/:team_id/members/:user_id',
  requireAuth,
  requirePermission('departments', 'manage'),
  removeTeamMember
);

// ── Departments ───────────────────────────────────────────────────────────────
router.get('/', requireAuth, requirePermission('departments', 'read'), getDepartments);
router.get('/:id', requireAuth, requirePermission('departments', 'read'), getDepartment);
router.post('/', requireAuth, requirePermission('departments', 'manage'), createDepartment);
router.patch('/:id', requireAuth, requirePermission('departments', 'manage'), updateDepartment);
router.delete('/:id', requireAuth, requirePermission('departments', 'manage'), deleteDepartment);

export default router;
