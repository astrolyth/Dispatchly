import express from 'express';
const router = express.Router();
guardIdParams(router);
import { guardIdParams } from '../middleware/idParams.ts';
import { validate } from '../middleware/validate.ts';
import { requireAuth, requireRole } from '../middleware/auth.ts';
import {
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
  reopenTicket,
  bulkUpdateTickets,
} from '../controllers/ticketController.ts';
import {
  submitCloseout,
  uploadPhoto,
  closeCall,
  upload,
} from '../controllers/closeoutController.ts';
import { getApproval, approveTicket, rejectTicket } from '../controllers/approvalController.ts';
import { getTicketHistory } from '../controllers/auditController.ts';
import { addWatcher, getWatchers, removeWatcher } from '../controllers/watcherController.ts';
import { addAttachments, listAttachments, upload as uploadFiles } from '../controllers/attachmentController.ts';
import { getTimeEntries, logTime } from '../controllers/timeController.ts';
import { getTicketProblems } from '../controllers/problemController.ts';
import {
  getDispatch,
  createDispatch,
  cancelDispatch,
  transition,
} from '../controllers/dispatchController.ts';
import {
  CAN_ESCALATE,
  CAN_CONVERT_KB,
  CAN_DISPATCH,
  CAN_FIELD_WORK,
  STAFF_ROLES,
} from '../config/constants.ts';

// All ticket routes require authentication
router.use(requireAuth);

router.get('/', getTickets);

// Bulk status / priority / assignment (staff; per-ticket visibility and field rights still apply).
// Declared before the /:id routes.
router.post('/bulk', requireRole(...STAFF_ROLES), bulkUpdateTickets);

// All authenticated roles can create tickets
router.post('/', validate(['title', 'description']), createTicket);

router.get('/:id', getTicket);

// Only staff can mutate ticket status/fields
router.patch(
  '/:id',
  requireRole(...STAFF_ROLES),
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
  requireRole(...STAFF_ROLES),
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

// Reopen a resolved ticket (requester or staff); staff can also reopen a recently closed one
router.post('/:id/reopen', requireTicketAccess, reopenTicket);

// Files on the ticket (anyone who can see it; requesters never see internal ones)
router.get('/:id/attachments', requireTicketAccess, listAttachments);
router.post('/:id/attachments', requireTicketAccess, uploadFiles, addAttachments);

// Watchers (people who follow the ticket and may view it)
router.get('/:id/watchers', requireTicketAccess, getWatchers);
router.post('/:id/watchers', requireTicketAccess, addWatcher);
router.delete('/:id/watchers/:watcherId', requireTicketAccess, removeWatcher);

// Field and event history (requesters get a filtered view)
router.get('/:id/history', requireTicketAccess, getTicketHistory);
router.post('/:id/approve', requireRole('admin', 'manager'), approveTicket);
router.post('/:id/reject', requireRole('admin', 'manager'), rejectTicket);

export default router;
