const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const {
  getBoard,
  getTechnicians,
  suggestTechnician,
} = require('../controllers/dispatchController');
const { CAN_DISPATCH } = require('../config/constants');

router.use(requireAuth);

router.get('/', requireRole(...CAN_DISPATCH), getBoard);
router.get('/technicians', requireRole(...CAN_DISPATCH), getTechnicians);
router.get('/suggest/:ticketId', requireRole(...CAN_DISPATCH), suggestTechnician);

module.exports = router;
