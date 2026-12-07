import { CAN_DISPATCH, REQUESTER_ROLES } from '../config/constants.ts';
import type { AuthUser, Role, TicketRow } from '../types.ts';

type Viewer = Pick<AuthUser, 'role' | 'userId'>;
type VisibilityColumn = 'created_by_user_id' | 'assigned_to_user_id';

// The one visibility rule (used by GET /api/tickets and canViewTicket): requesters see
// tickets they created, technicians see tickets assigned to them, other staff see everything.
// Anyone restricted here also sees tickets they watch (ticket_watchers.user_id).
// Returns { column, value } to restrict on, or null for no restriction.
function ticketVisibilityFilter(
  user: Viewer
): { column: VisibilityColumn; value: number } | null {
  if (REQUESTER_ROLES.includes(user.role))
    return { column: 'created_by_user_id', value: user.userId };
  if (user.role === 'technician') return { column: 'assigned_to_user_id', value: user.userId };
  return null;
}

function canViewTicket(
  user: Viewer,
  ticket: Pick<TicketRow, VisibilityColumn>,
  watcherUserIds: readonly number[] = []
) {
  const f = ticketVisibilityFilter(user);
  return f === null || ticket[f.column] === f.value || watcherUserIds.includes(user.userId);
}

// Fields a role may change via PATCH /api/tickets/:id.
function allowedTicketFields(role: Role) {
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
const formFlag = (v: unknown) => ([true, 'true', 'on', '1', 1] as unknown[]).includes(v);

export { canViewTicket, ticketVisibilityFilter, allowedTicketFields, formFlag };
