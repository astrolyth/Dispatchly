import type { Role, TicketPriority } from '../types.ts';

// SLA target resolution times in minutes (ITIL-aligned)
const SLA_MINUTES: Record<TicketPriority, number> = {
  P1: 60, // 1 hour  — Critical, major service impact
  P2: 240, // 4 hours — High, significant degradation
  P3: 480, // 8 hours — Medium, one business day
  P4: 4320, // 72 hours — Low, 3 business days
};

// Category → suggested Tier 2 escalation team mapping
const ESCALATION_TEAMS: Partial<Record<string, string>> = {
  Network: 'Network Infrastructure Team',
  'Clinical Application': 'Clinical Systems Team',
  Hardware: 'Desktop Support Team',
  Software: 'Application Support Team',
  'Account Access': 'Identity & Access Management Team',
};

const TICKET_STATUSES = [
  'New',
  'In Progress',
  'Escalated',
  'Resolved',
  'Closed',
  'Pending Approval',
  'Pending Customer',
  'On Hold',
] as const;

// Statuses that stop the SLA clock. Resolved/Closed pause too, so a reopen resumes instead of breaching.
const PAUSED_STATUSES: readonly string[] = ['Pending Customer', 'On Hold', 'Resolved', 'Closed'];
const TICKET_TYPES = ['Incident', 'Service Request'] as const;
const TICKET_PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;

// User roles — ordered from highest to lowest privilege
const ROLES = ['admin', 'manager', 'agent', 'technician', 'specialist', 'hr', 'client'] as const;

// Roles that have access to the full staff dashboard and all tickets
const STAFF_ROLES: readonly Role[] = ['admin', 'manager', 'agent', 'technician', 'specialist'];

// Roles that can only see tickets they submitted
const REQUESTER_ROLES: readonly Role[] = ['hr', 'client'];

// Roles that can escalate tickets
const CAN_ESCALATE: readonly Role[] = ['admin', 'manager', 'agent'];

// Roles that can resolve / close tickets
const CAN_RESOLVE: readonly Role[] = ['admin', 'manager', 'agent', 'technician', 'specialist'];

// Roles that can manage KB articles (create, edit, delete)
const CAN_MANAGE_KB: readonly Role[] = ['admin', 'manager', 'specialist'];

// Roles that can convert a ticket to a KB article
const CAN_CONVERT_KB: readonly Role[] = ['admin', 'manager', 'agent', 'specialist'];

// Dispatch lifecycle states (ticket_dispatch.state)
const DISPATCH_STATES = [
  'scheduled',
  'en_route',
  'on_site',
  'work_complete',
  'closed',
  'cancelled',
];

// GET /api/tickets query keys a saved view may store (pagination is never saved)
const TICKET_VIEW_KEYS = [
  'status',
  'priority',
  'type',
  'category',
  'search',
  'assigned',
  'created_from',
  'created_to',
  'sort',
] as const;

// Roles that can dispatch a technician to a ticket
const CAN_DISPATCH: readonly Role[] = ['admin', 'manager', 'agent'];

// Roles that can perform field work (depart / arrive / close-out)
const CAN_FIELD_WORK: readonly Role[] = ['technician', 'agent', 'specialist'];

// How far back (hours) to look for a technician's previous stop when chaining travel
const DISPATCH_LOOKBACK_HOURS = 16;

// GPS stamps with worse accuracy (metres) than this are flagged unverified
const GPS_ACCURACY_LIMIT_M = 200;

// Closing-call uploads: per-file size cap (bytes), photos per ticket, signature cap, accepted types
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const UPLOAD_MAX_PHOTOS = 12;
const SIGNATURE_MAX_BYTES = 1024 * 1024;
const UPLOAD_MIME_ALLOWLIST = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

// Road distances: retry cap per visit, cache key precision (decimal places), engine timeout
const ROAD_DISTANCE_MAX_ATTEMPTS = 3;
const CACHE_COORD_DP = 4;
const ROUTE_ENGINE_TIMEOUT_MS = 5000;

export {
  SLA_MINUTES,
  ESCALATION_TEAMS,
  TICKET_STATUSES,
  PAUSED_STATUSES,
  TICKET_TYPES,
  TICKET_PRIORITIES,
  ROLES,
  STAFF_ROLES,
  REQUESTER_ROLES,
  CAN_ESCALATE,
  CAN_RESOLVE,
  CAN_MANAGE_KB,
  CAN_CONVERT_KB,
  DISPATCH_STATES,
  CAN_DISPATCH,
  CAN_FIELD_WORK,
  TICKET_VIEW_KEYS,
  DISPATCH_LOOKBACK_HOURS,
  GPS_ACCURACY_LIMIT_M,
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_PHOTOS,
  SIGNATURE_MAX_BYTES,
  UPLOAD_MIME_ALLOWLIST,
  ROAD_DISTANCE_MAX_ATTEMPTS,
  CACHE_COORD_DP,
  ROUTE_ENGINE_TIMEOUT_MS,
};
