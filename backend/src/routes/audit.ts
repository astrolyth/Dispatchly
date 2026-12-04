import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import { getAuditLog } from '../controllers/auditController.ts';

const router = Router();

// Admin only: the log includes login IPs and changes to every user and ticket.
router.get('/', requireAuth, requireRole('admin'), getAuditLog);

export default router;
