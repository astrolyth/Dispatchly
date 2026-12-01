const express = require('express');
const router = express.Router();
require('../middleware/idParams').guardIdParams(router);
const { requireAuth, requireRole } = require('../middleware/auth');
const {
  getBoard,
  getTechnicians,
  suggestTechnician,
  getMyJobs,
} = require('../controllers/dispatchController');
const { downloadAttachment, getMileageReport } = require('../controllers/closeoutController');
const { CAN_DISPATCH, CAN_FIELD_WORK } = require('../config/constants');

router.use(requireAuth);

router.get('/mine', requireRole(...CAN_FIELD_WORK), getMyJobs);
router.get('/', requireRole(...CAN_DISPATCH), getBoard);
router.get('/technicians', requireRole(...CAN_DISPATCH), getTechnicians);
router.get('/suggest/:ticketId', requireRole(...CAN_DISPATCH), suggestTechnician);
router.get('/mileage', requireRole(...CAN_DISPATCH), getMileageReport);
router.get('/attachments/:id', downloadAttachment);

module.exports = router;
