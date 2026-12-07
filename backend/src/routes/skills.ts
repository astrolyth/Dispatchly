import express from 'express';
const router = express.Router();
guardIdParams(router);
import { guardIdParams } from '../middleware/idParams.ts';
import { requireAuth } from '../middleware/auth.ts';
import { requirePermission } from '../middleware/rbac.ts';
import {
  getSkills,
  createSkill,
  updateSkill,
  getUserSkills,
  assignSkillToUser,
  verifyUserSkill,
  removeUserSkill,
  getTicketSkills,
  setTicketSkill,
  removeTicketSkill,
  suggestAgentsForTicket,
} from '../controllers/skillController.ts';

// ── Skill catalogue ───────────────────────────────────────────────────────────
router.get('/', requireAuth, requirePermission('skills', 'read'), getSkills);
router.post('/', requireAuth, requirePermission('skills', 'manage'), createSkill);
router.patch('/:id', requireAuth, requirePermission('skills', 'manage'), updateSkill);

// ── User skills ────────────────────────────────────────────────────────────────
router.get('/users/:userId', requireAuth, requirePermission('skills', 'read'), getUserSkills);
router.post(
  '/users/:userId',
  requireAuth,
  requirePermission('skills', 'assign:own'),
  assignSkillToUser
);
router.patch(
  '/user-skills/:id/verify',
  requireAuth,
  requirePermission('skills', 'assign:reports'),
  verifyUserSkill
);
router.delete(
  '/users/:userId/:skillId',
  requireAuth,
  requirePermission('skills', 'assign:own'),
  removeUserSkill
);

// ── Ticket required skills ────────────────────────────────────────────────────
router.get('/tickets/:ticketId', requireAuth, requirePermission('skills', 'read'), getTicketSkills);
router.post(
  '/tickets/:ticketId',
  requireAuth,
  requirePermission('tickets', 'update:assigned'),
  setTicketSkill
);
router.delete(
  '/tickets/:ticketId/:skillId',
  requireAuth,
  requirePermission('tickets', 'update:assigned'),
  removeTicketSkill
);

// ── Agent suggestions ─────────────────────────────────────────────────────────
router.get(
  '/suggest/:ticketId',
  requireAuth,
  requirePermission('tickets', 'assign'),
  suggestAgentsForTicket
);

export default router;
