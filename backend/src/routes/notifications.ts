import { guardIdParams } from '../middleware/idParams.ts';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.ts';
import {
  getNotifications,
  markRead,
  markAllRead,
} from '../controllers/notificationController.ts';

const router = Router();
guardIdParams(router);
router.use(requireAuth);

router.get('/', getNotifications);
router.patch('/read-all', markAllRead);
router.patch('/:id/read', markRead);

export default router;
