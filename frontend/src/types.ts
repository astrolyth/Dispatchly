// API response shapes the pages use. Mirrors backend/src/types.ts (separate package, so copied);
// dates arrive as ISO strings over JSON.

export type Role = 'admin' | 'manager' | 'agent' | 'technician' | 'specialist' | 'hr' | 'client';
export type TicketStatus =
  | 'New'
  | 'In Progress'
  | 'Escalated'
  | 'Resolved'
  | 'Closed'
  | 'Pending Approval'
  | 'Pending Customer'
  | 'On Hold';
export type TicketPriority = 'P1' | 'P2' | 'P3' | 'P4';
export type TicketType = 'Incident' | 'Service Request';

/** GET /api/auth/me → { user } */
export interface AuthUser {
  userId: number;
  email: string;
  name: string;
  role: Role;
  department: string | null;
}

/** computeSla() result attached to tickets as `sla`. */
export interface Sla {
  status: 'Resolved' | 'Breached' | 'At Risk' | 'On Track';
  /** null only when Resolved */
  minutesRemaining: number | null;
  percentElapsed: number;
  isPaused?: boolean;
  /** Set while a status stops the clock, e.g. 'Pending Customer' */
  pauseReason?: string | null;
}

/** Error body the API sends on 4xx/5xx. */
export interface ApiError {
  error?: string;
}

export interface Notification {
  id: number;
  type: string;
  message: string;
  ticket_id: number | null;
  is_read: boolean;
  created_at: string;
}

// ─── Tickets ────────────────────────────────────────────────────────────────

/** Ticket row as listed by GET /api/tickets (enriched with `sla`). */
export interface Ticket {
  id: number;
  title: string;
  description: string;
  requester_name: string;
  requester_email: string | null;
  department: string | null;
  location: string | null;
  type: TicketType;
  priority: TicketPriority;
  category: string | null;
  status: TicketStatus;
  sla_minutes: number;
  sla: Sla | null;
  resolution_notes: string | null;
  resolved_at: string | null;
  created_at: string;
  assigned_to_user_id: number | null;
  created_by_user_id: number | null;
  assignment_status: string;
  requires_onsite: boolean;
}

export interface TicketList {
  tickets: Ticket[];
  total: number;
  page: number;
  totalPages: number;
}

export interface TicketComment {
  id: number;
  author: string;
  body: string;
  is_internal: boolean;
  created_at: string;
}

export interface Escalation {
  id: number;
  reason: string;
  escalated_by: string;
  escalated_to_team: string | null;
  escalated_at: string;
}

export interface TimeEntry {
  id: number;
  minutes: number;
  description: string | null;
  user_name: string | null;
  created_at: string;
}

/** GET /api/tickets/:id */
export interface TicketDetail extends Ticket {
  assigned_to_name: string | null;
  suggestedEscalationTeam?: string | null;
  comments: TicketComment[];
  escalations: Escalation[];
  kbArticle: KbArticle | null;
}

/** GET /api/tickets/:id/dispatch. Requesters get only the state, times and technician name. */
export interface Dispatch {
  state: string;
  technician_name: string | null;
  en_route_at: string | null;
  on_site_at: string | null;
  work_complete_at: string | null;
  closed_at: string | null;
  technician_user_id?: number | null;
  travel_km?: string | null;
  travel_minutes?: number | null;
  travel_method?: string | null;
  prev_ticket_id?: number | null;
  chain_km?: string | null;
  distance_verified?: boolean;
  work_performed?: string | null;
  root_cause?: string | null;
  recommendations?: string | null;
  follow_up_required?: boolean;
  follow_up_notes?: string | null;
  customer_name?: string | null;
  customer_signed_at?: string | null;
  parts?: {
    id: number;
    part_name: string;
    part_number: string | null;
    quantity: string;
    unit: string;
    notes: string | null;
  }[];
  attachments?: { id: number; kind: string; mime: string; caption: string | null }[];
}

/** Minimal ticket shape embedded in problems / changes / KB / dashboard. */
export interface TicketSummary {
  id: number;
  title: string;
  status: TicketStatus;
  priority: TicketPriority;
  created_at: string;
}

// ─── Users ──────────────────────────────────────────────────────────────────

/** GET /api/users, /api/users/staff (SAFE_FIELDS). */
export interface User {
  id: number;
  email: string;
  name: string;
  role: Role;
  department: string | null;
  is_active: boolean;
  availability_status: string;
  skills: string[] | null;
  /** Admin user list only: whether two-step sign-in is on */
  mfa_enabled?: boolean;
}

// ─── Knowledge base ─────────────────────────────────────────────────────────

export interface KbArticle {
  id: number;
  title: string;
  symptoms: string;
  resolution_steps: string;
  category: string | null;
  author: string;
  created_at: string;
  tags: string[];
}

export interface KbList {
  articles: KbArticle[];
  total: number;
  page: number;
  totalPages: number;
}

/** GET /api/kb/:id */
export interface KbArticleDetail extends KbArticle {
  sourceTicket: TicketSummary | null;
}

// ─── Problems & changes ─────────────────────────────────────────────────────

export interface Problem {
  id: number;
  title: string;
  description: string;
  status: string;
  root_cause: string | null;
  workaround: string | null;
  resolution: string | null;
  assigned_to_user_id: number | null;
  assigned_to_name: string | null;
  created_by_name: string | null;
  created_at: string;
  resolved_at: string | null;
  /** list only: pg COUNT → string */
  linked_tickets_count?: string;
}

/** GET /api/problems/:id → { problem } */
export interface ProblemDetail extends Problem {
  tickets: TicketSummary[];
}

/** GET /api/tickets/:id/problems */
export interface LinkedProblem {
  id: number;
  title: string;
  status: string;
}

export interface Change {
  id: number;
  title: string;
  description: string;
  type: string;
  risk_level: string;
  status: string;
  requester_id: number | null;
  requester_name: string | null;
  affected_systems: string | null;
  implementation_plan: string | null;
  rollback_plan: string | null;
  maintenance_window_start: string | null;
  maintenance_window_end: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChangeApproval {
  id: number;
  status: string;
  approver_name: string | null;
  comment: string | null;
  reviewed_at: string | null;
}

/** GET /api/changes/:id → { change } */
export interface ChangeDetail extends Change {
  approvals: ChangeApproval[];
  tickets: TicketSummary[];
}

// ─── Service catalog ────────────────────────────────────────────────────────

export interface CatalogField {
  id: number;
  field_name: string;
  field_label: string;
  field_type: string;
  is_required: boolean;
  placeholder: string | null;
  /** JSONB: an array, or (older rows) a JSON-encoded string */
  options: string[] | string | null;
}

export interface CatalogItem {
  id: number;
  name: string;
  description: string;
  category: string | null;
  icon: string | null;
  requires_approval: boolean;
  estimated_minutes: number | null;
  fields: CatalogField[];
}

// ─── On-call ────────────────────────────────────────────────────────────────

export interface OnCallStaff {
  id: number;
  name: string;
  email: string;
  role: Role;
  availability_status: string;
  skills: string[] | null;
}

export interface OnCallSchedule {
  id: number;
  user_id: number;
  user_name: string;
  label: string | null;
  start_time: string;
  end_time: string;
}

export interface OnCallData {
  staff: OnCallStaff[];
  schedules: OnCallSchedule[];
  currentOncall: (OnCallStaff & { label: string | null; start_time: string; end_time: string })[];
}

// ─── Org, agent status, schedules, skills ───────────────────────────────────

export interface OrgMember {
  id: number;
  name: string;
  email: string;
  role: Role;
  title: string | null;
  current_status: string | null;
}

export interface OrgTeam {
  id: number;
  name: string;
  lead_name: string | null;
  members: OrgMember[];
}

export interface OrgDepartment {
  id: number;
  name: string;
  code: string | null;
  description: string | null;
  head_name: string | null;
  children: OrgDepartment[];
  teams: OrgTeam[];
}

export interface OrgChart {
  tree: OrgDepartment[];
  users: OrgMember[];
}

export interface AgentStatusRow {
  id: number;
  name: string;
  role: Role;
  title: string | null;
  department_name: string | null;
  team_name: string | null;
  current_status: string;
  current_status_reason: string | null;
  current_status_since: string | null;
  schedule_type: string | null;
  start_hour: number | null;
  end_hour: number | null;
  open_tickets: number;
}

export interface AgentStatusSummary {
  byStatus: Record<string, number>;
  total: number;
}

/** GET /api/agent-status/schedules row: user joined with their (optional) work schedule. */
export interface ScheduleEntry {
  id: number;
  name: string;
  role: Role;
  title: string | null;
  department_name: string | null;
  team_name: string | null;
  schedule_type: string | null;
  start_hour: number | null;
  end_hour: number | null;
  work_days: number[] | null;
  timezone: string | null;
  shift_label: string | null;
  effective_until: string | null;
  notes: string | null;
  set_by_name: string | null;
}

export interface Skill {
  id: number;
  name: string;
  category: string;
  description: string | null;
  user_count: number;
}

export interface UserSkill {
  id: number;
  skill_id: number;
  skill_name: string;
  category: string;
  proficiency_level: number;
  verified_by_name: string | null;
}

// ─── Dashboard ──────────────────────────────────────────────────────────────

export interface DashboardSla {
  breached: number;
  atRisk: number;
  onTrack: number;
  total: number;
  complianceRate: number;
}

/** GET /api/dashboard */
export interface DashboardData {
  totals: { total: number; open: number; resolved: number };
  sla: DashboardSla;
  avgResolutionMinutes: number | null;
  byPriority: { priority: string; count: number }[];
  byStatus: { status: string; count: number }[];
  recentTickets: TicketSummary[];
  viewAs: Role;
}

/** GET /api/dashboard/analytics */
export interface Analytics {
  volumeTrend: { day: string; created: number; resolved: number }[];
  slaComplianceByPriority: { priority: string; total: number; met: number; rate: number | null }[];
  mttrTrend: { week: string; avgMinutes: number | null; count: number }[];
  agentPerformance: {
    id: number;
    name: string;
    role: Role;
    assigned: number;
    resolved: number;
    avgResolutionMinutes: number | null;
    slaRate: number | null;
  }[];
  categoryPerformance: { category: string; total: number; resolved: number }[];
  summary: {
    pendingApprovals: number;
    overdueTickets: number;
    escalatedTickets: number;
    avgFirstResponseMinutes: number | null;
  };
  multiSlaSummary: {
    name: string;
    type: string;
    total: number;
    breached: number;
    met: number;
    active: number;
    complianceRate: number | null;
  }[];
}

// ─── SLA settings ───────────────────────────────────────────────────────────

export interface BusinessHoursConfig {
  start_hour: number;
  end_hour: number;
  work_days: number[];
  timezone: string;
}

export interface SlaDefinition {
  id: number;
  name: string;
  type: string;
  description: string | null;
  target_minutes: number;
  priority_filter: string[] | null;
  category_filter: string[] | null;
  is_active: boolean;
  applies_business_hours: boolean;
  /** pg COUNT → string */
  met_count: string;
  breached_count: string;
  active_count: string;
}

/** What intent-based actions return to their fetcher / useActionData. */
export interface ActionResult {
  ok?: boolean;
  error?: string;
  intent?: FormDataEntryValue | null;
}

// One audit_events row (GET /api/tickets/:id/history, GET /api/audit)
export interface AuditEvent {
  id: number;
  entity_type: string;
  entity_id: number | null;
  action: string;
  field: string | null;
  old_value: string | null;
  new_value: string | null;
  actor_user_id: number | null;
  actor_name: string;
  ip?: string | null;
  created_at: string;
}

// A file on a ticket (GET /api/tickets/:id/attachments)
export interface TicketAttachment {
  id: number;
  ticket_id: number;
  comment_id: number | null;
  uploaded_by_user_id: number | null;
  uploaded_by_name: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  is_internal: boolean;
  created_at: string;
}

// Someone following a ticket (GET /api/tickets/:id/watchers); name is null for non-users
export interface TicketWatcher {
  id: number;
  email: string;
  user_id: number | null;
  name: string | null;
}

// Saved ticket-list filters (GET /api/views); filters use the /tickets URL keys
export interface SavedView {
  id: number;
  user_id: number;
  name: string;
  filters: Record<string, string>;
  is_shared: boolean;
  created_at: string;
}

// ─── Field dispatch ─────────────────────────────────────────────────────────

/** A ticket row with its dispatch state (GET /api/dispatch board, GET /api/dispatch/mine). */
export interface DispatchJob extends Ticket {
  dispatch_state: string | null;
  technician_user_id?: number | null;
  technician_name?: string | null;
}

/** GET /api/dispatch/technicians. Coordinates are NUMERIC, so they arrive as strings. */
export interface FieldTechnician {
  id: number;
  name: string;
  role: Role;
  current_status: string;
  open_tickets: number;
  current_ticket_id: number | null;
  current_dispatch_state: string | null;
  last_lat: string | null;
  last_lng: string | null;
  last_seen_at: string | null;
}

/** GET /api/dispatch/mileage. Kilometres are NUMERIC sums, so they arrive as strings. */
export interface MileageReport {
  from: string;
  to: string;
  technicians: {
    technician_id: number;
    technician_name: string;
    visits: number;
    travel_km: string;
    chain_km: string;
    travel_km_unverified: string;
    chain_km_unverified: string;
    unverified_visits: number;
  }[];
}

/** The position body sent with a field transition (POST …/dispatch/en-route etc.). */
export type Stamp =
  | { lat: number; lng: number; accuracy_m: number; source: 'gps'; device_captured_at: string }
  | { source: 'unavailable'; device_captured_at: string };
