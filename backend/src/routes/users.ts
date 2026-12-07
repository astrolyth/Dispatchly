import { guardIdParams } from '../middleware/idParams.ts';
import { Router } from 'express';
import {
  getUsers,
  getUser,
  createUser,
  updateUser,
  deactivateUser,
  getStaff,
  updateAvailability,
  updateSkills,
} from '../controllers/userController.ts';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import { STAFF_ROLES } from '../config/constants.ts';

const router = Router();
guardIdParams(router);
router.use(requireAuth);

// Staff listing — admin + manager can access
router.get(
  '/staff',
  requireRole(...STAFF_ROLES),
  getStaff
);

// Own availability update — any authenticated staff
router.patch('/me/availability', updateAvailability);

// Admin-only routes
router.use(requireRole('admin'));

router.get('/', getUsers);
router.post('/', createUser);
router.get('/:id', getUser);
router.patch('/:id', updateUser);
router.patch('/:id/skills', updateSkills);
router.delete('/:id', deactivateUser);

export default router;
