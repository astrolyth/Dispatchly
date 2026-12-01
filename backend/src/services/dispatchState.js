const { DISPATCH_STATES } = require('../config/constants');

// action -> permitted source states, resulting state, actor, ticket status it drives.
const TRANSITIONS = {
  en_route: {
    from: ['scheduled'],
    to: 'en_route',
    actor: 'technician',
    needsAccepted: true,
    ticket: 'In Progress',
  },
  on_site: {
    from: ['en_route'],
    to: 'on_site',
    actor: 'technician',
    needsAccepted: false,
    ticket: null,
  },
  work_complete: {
    from: ['on_site'],
    to: 'work_complete',
    actor: 'technician',
    needsAccepted: false,
    ticket: 'Resolved',
  },
  close: {
    from: ['work_complete'],
    to: 'closed',
    actor: 'technician',
    needsAccepted: false,
    ticket: 'Closed',
  },
  cancel: {
    from: DISPATCH_STATES.filter((s) => s !== 'closed' && s !== 'cancelled'),
    to: 'cancelled',
    actor: 'dispatcher',
    needsAccepted: false,
    ticket: null,
  },
};

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function assertTransition(currentState, action, ctx = {}) {
  const t = TRANSITIONS[action];
  if (!t) throw fail(400, `Unknown dispatch action: ${action}`);

  const allowed = t.actor === 'dispatcher' ? ctx.isDispatcher : ctx.isAssignedTechnician;
  if (!allowed) throw fail(403, `Only the ${t.actor} may perform ${action}`);

  if (!t.from.includes(currentState)) {
    throw fail(409, `Cannot ${action} from state ${currentState}`);
  }
  if (t.needsAccepted && ctx.assignmentStatus !== 'accepted') {
    throw fail(409, `Cannot ${action} while assignment is ${ctx.assignmentStatus}`);
  }
  return t.to;
}

function ticketStatusFor(action) {
  return TRANSITIONS[action]?.ticket ?? null;
}

module.exports = { assertTransition, ticketStatusFor };
