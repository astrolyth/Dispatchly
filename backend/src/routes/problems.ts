import { guardIdParams } from '../middleware/idParams.ts';
import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import {
  getProblems,
  createProblem,
  getProblem,
  updateProblem,
  linkTickets,
  unlinkTicket,
  resolveProblem,
} from '../controllers/problemController.ts';
import { STAFF_ROLES } from '../config/constants.ts';

const router = Router();
guardIdParams(router);
router.use(requireAuth, requireRole(...STAFF_ROLES));

router.get('/', getProblems);
router.post('/', requireRole('admin', 'manager', 'agent'), createProblem);
router.get('/:id', getProblem);
router.patch('/:id', requireRole('admin', 'manager', 'agent'), updateProblem);
router.post('/:id/link', requireRole('admin', 'manager', 'agent'), linkTickets);
router.delete('/:id/tickets/:ticketId', requireRole('admin', 'manager', 'agent'), unlinkTicket);
router.post('/:id/resolve', requireRole('admin', 'manager'), resolveProblem);

export default router;
