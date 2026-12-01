const { REQUESTER_ROLES, CAN_DISPATCH } = require('../config/constants');

// The one visibility rule (used by GET /api/tickets and canViewTicket): requesters see
// tickets they created, technicians see tickets assigned to them, other staff see everything.
// Returns { column, value } to restrict on, or null for no restriction.
function ticketVisibilityFilter(user) {
  if (REQUESTER_ROLES.includes(user.role))
    return { column: 'created_by_user_id', value: user.userId };
  if (user.role === 'technician') return { column: 'assigned_to_user_id', value: user.userId };
  return null;
}

function canViewTicket(user, ticket) {
  const f = ticketVisibilityFilter(user);
  return f === null || ticket[f.column] === f.value;
}

// Fields a role may change via PATCH /api/tickets/:id.
function allowedTicketFields(role) {
  const fields = [
    'status',
    'priority',
    'category',
    'title',
    'description',
    'resolution_notes',
    'resolved_at',
    'closed_at',
    'kb_article_id',
  ];
  // Only admin/manager can reassign tickets
  if (['admin', 'manager'].includes(role)) fields.push('assigned_to_user_id');
  // Dispatchers already set this flag via POST /dispatch and the board, so agents get the toggle too
  if (CAN_DISPATCH.includes(role)) fields.push('requires_onsite');
  return fields;
}

// HTML forms post the string "false", which is truthy in JS: coerce explicitly.
const formFlag = (v) => [true, 'true', 'on', '1', 1].includes(v);

module.exports = { canViewTicket, ticketVisibilityFilter, allowedTicketFields, formFlag };
