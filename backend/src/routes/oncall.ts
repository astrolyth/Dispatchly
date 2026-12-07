import { guardIdParams } from '../middleware/idParams.ts';
import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import {
  getOncall,
  createSchedule,
  deleteSchedule,
  pageUser,
} from '../controllers/oncallController.ts';

const router = Router();
guardIdParams(router);
router.use(requireAuth);

// All authenticated staff can view the on-call schedule
router.get('/', getOncall);

// Admin + manager can manage schedules and page users
router.post('/', requireRole('admin', 'manager'), createSchedule);
router.delete('/:id', requireRole('admin', 'manager'), deleteSchedule);
router.post('/page/:userId', requireRole('admin', 'manager'), pageUser);

export default router;
