import { guardIdParams } from '../middleware/idParams.ts';
import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import {
  getChanges,
  createChange,
  getChange,
  updateChange,
  submitChange,
  approveChange,
  rejectChange,
  linkChangeTickets,
} from '../controllers/changeController.ts';
import { STAFF_ROLES } from '../config/constants.ts';

const router = Router();
guardIdParams(router);
router.use(requireAuth, requireRole(...STAFF_ROLES));

router.get('/', getChanges);
router.post('/', createChange);
router.get('/:id', getChange);
router.patch('/:id', updateChange);
router.post('/:id/submit', submitChange);
router.post('/:id/approve', requireRole('admin', 'manager'), approveChange);
router.post('/:id/reject', requireRole('admin', 'manager'), rejectChange);
router.post('/:id/link', requireRole('admin', 'manager', 'agent'), linkChangeTickets);

export default router;
