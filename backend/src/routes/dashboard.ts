import express from 'express';
const router = express.Router();
guardIdParams(router);
import { guardIdParams } from '../middleware/idParams.ts';
import {
  getDashboard,
  getAnalytics,
  getBusinessHours,
  updateBusinessHours,
  getSlaDefinitions,
  createSlaDefinition,
  updateSlaDefinition,
} from '../controllers/dashboardController.ts';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import { STAFF_ROLES } from '../config/constants.ts';

// Standard dashboard (all roles)
router.get('/', requireAuth, getDashboard);

// Full analytics (staff only)
router.get(
  '/analytics',
  requireAuth,
  requireRole(...STAFF_ROLES),
  getAnalytics
);

// Business hours config
router.get('/business-hours', requireAuth, requireRole('admin', 'manager'), getBusinessHours);
router.patch('/business-hours', requireAuth, requireRole('admin'), updateBusinessHours);

// SLA definitions
router.get(
  '/sla-definitions',
  requireAuth,
  requireRole(...STAFF_ROLES),
  getSlaDefinitions
);
router.post('/sla-definitions', requireAuth, requireRole('admin', 'manager'), createSlaDefinition);
router.patch(
  '/sla-definitions/:id',
  requireAuth,
  requireRole('admin', 'manager'),
  updateSlaDefinition
);

export default router;
