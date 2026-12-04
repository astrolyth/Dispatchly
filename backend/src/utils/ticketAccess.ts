import { REQUESTER_ROLES } from '../config/constants.ts';
import type { AuthUser, TicketRow } from '../types.ts';

// Same visibility rule as GET /api/tickets: requesters see their own tickets,
// technicians see tickets assigned to them, other staff see everything.
function canViewTicket(
  user: Pick<AuthUser, 'role' | 'userId'>,
  ticket: Pick<TicketRow, 'created_by_user_id' | 'assigned_to_user_id'>
) {
  if (REQUESTER_ROLES.includes(user.role)) return ticket.created_by_user_id === user.userId;
  if (user.role === 'technician') return ticket.assigned_to_user_id === user.userId;
  return true;
}

export { canViewTicket };
