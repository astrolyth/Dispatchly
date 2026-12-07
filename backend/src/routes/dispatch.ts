import { requireAuth, requireRole } from '../middleware/auth.ts';
import { getBoard, getTechnicians, suggestTechnician, getMyJobs } from '../controllers/dispatchController.ts';
import { downloadAttachment, getMileageReport } from '../controllers/closeoutController.ts';
import { CAN_DISPATCH, CAN_FIELD_WORK } from '../config/constants.ts';
import express from 'express';
import { guardIdParams } from '../middleware/idParams.ts';
const router = express.Router();
guardIdParams(router);

router.use(requireAuth);

router.get('/mine', requireRole(...CAN_FIELD_WORK), getMyJobs);
router.get('/', requireRole(...CAN_DISPATCH), getBoard);
router.get('/technicians', requireRole(...CAN_DISPATCH), getTechnicians);
router.get('/suggest/:ticketId', requireRole(...CAN_DISPATCH), suggestTechnician);
router.get('/mileage', requireRole(...CAN_DISPATCH), getMileageReport);
router.get('/attachments/:id', downloadAttachment);

export default router;
