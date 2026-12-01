const express = require('express');
const router = express.Router();
require('../middleware/idParams').guardIdParams(router);
const { validate } = require('../middleware/validate');
const { requireAuth, requireRole } = require('../middleware/auth');
const {
  getTickets,
  getTicket,
  createTicket,
  updateTicket,
  escalateTicket,
  addComment,
  convertToKb,
  acceptAssignment,
  declineAssignment,
  requireTicketAccess,
} = require('../controllers/ticketController');
const {
  submitCloseout,
  uploadPhoto,
  closeCall,
  upload,
} = require('../controllers/closeoutController');
const { getApproval, approveTicket, rejectTicket } = require('../controllers/approvalController');
const { getTimeEntries, logTime } = require('../controllers/timeController');
const { getTicketProblems } = require('../controllers/problemController');
const {
  getDispatch,
  createDispatch,
  cancelDispatch,
  transition,
} = require('../controllers/dispatchController');
const {
  CAN_ESCALATE,
  CAN_RESOLVE,
  CAN_CONVERT_KB,
  CAN_DISPATCH,
  CAN_FIELD_WORK,
} = require('../config/constants');

// All ticket routes require authentication
router.use(requireAuth);

router.get('/', getTickets);

// All authenticated roles can create tickets
router.post('/', validate(['title', 'description']), createTicket);

router.get('/:id', getTicket);

// Only staff can mutate ticket status/fields
router.patch(
  '/:id',
  requireRole('admin', 'manager', 'agent', 'technician', 'specialist'),
  requireTicketAccess,
  updateTicket
);

// Escalate: agent-level and above only
router.post('/:id/escalate', requireRole(...CAN_ESCALATE), escalateTicket);

// Anyone who can see the ticket can comment
router.post('/:id/comments', requireTicketAccess, addComment);

// Convert resolved ticket to KB: agent-level specialists
router.post('/:id/convert-to-kb', requireRole(...CAN_CONVERT_KB), convertToKb);

// Linked problems
router.get('/:id/problems', requireTicketAccess, getTicketProblems);

// Time tracking
router.get('/:id/time', requireTicketAccess, getTimeEntries);
router.post(
  '/:id/time',
  requireRole('admin', 'manager', 'agent', 'technician', 'specialist'),
  requireTicketAccess,
  logTime
);

// Field dispatch
router.get('/:id/dispatch', requireTicketAccess, getDispatch);
router.post('/:id/dispatch', requireRole(...CAN_DISPATCH), requireTicketAccess, createDispatch);
router.post(
  '/:id/dispatch/cancel',
  requireRole(...CAN_DISPATCH),
  requireTicketAccess,
  cancelDispatch
);
router.post(
  '/:id/dispatch/en-route',
  requireRole(...CAN_FIELD_WORK),
  requireTicketAccess,
  transition('en_route')
);
router.post(
  '/:id/dispatch/on-site',
  requireRole(...CAN_FIELD_WORK),
  requireTicketAccess,
  transition('on_site')
);

router.post(
  '/:id/dispatch/closeout',
  requireRole(...CAN_FIELD_WORK),
  requireTicketAccess,
  // After auth on purpose: only an authorised caller may make us parse 2MB. index.js skips the global parser here.
  express.json({ limit: '2mb' }),
  submitCloseout
);
router.post(
  '/:id/dispatch/photos',
  requireRole(...CAN_FIELD_WORK),
  requireTicketAccess,
  upload,
  uploadPhoto
);
router.post('/:id/dispatch/close', requireRole(...CAN_FIELD_WORK), requireTicketAccess, closeCall);

// Assignment accept / decline — technicians only
router.post('/:id/accept', requireRole('technician', 'agent', 'specialist'), acceptAssignment);
router.post('/:id/decline', requireRole('technician', 'agent', 'specialist'), declineAssignment);

// Approval workflow (managers and admins only)
router.get('/:id/approval', requireTicketAccess, getApproval);
router.post('/:id/approve', requireRole('admin', 'manager'), approveTicket);
router.post('/:id/reject', requireRole('admin', 'manager'), rejectTicket);

module.exports = router;
