// Shared domain types. Unions derive from the runtime arrays in config/constants.ts.
import type { Request, RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import type { TICKET_PRIORITIES, TICKET_STATUSES, TICKET_TYPES } from './config/constants.ts';
import { ROLES } from './config/constants.ts';

export type Role = (typeof ROLES)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export type TicketType = (typeof TICKET_TYPES)[number];

/** A pool or a transaction client — anything with .query(). */
export type Db = Pool | PoolClient;

/** req.user, set by requireAuth: JWT claims refreshed with name/role/department from the DB. */
export interface AuthUser {
  userId: number;
  email: string;
  name: string;
  role: Role;
  department: string | null;
  iat?: number;
  exp?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/** The signed-in user; throws a 401 (via the app error handler) on routes missing requireAuth. */
export function authed(req: Request): AuthUser {
  if (!req.user) throw Object.assign(new Error('Authentication required'), { status: 401 });
  return req.user;
}

/**
 * Parsed JSON body: every field is unknown until a controller narrows it. The object itself is
 * not checked (a missing body still throws on destructure, as before), only its fields.
 */
export type Body = Record<string, unknown>;
/** Controller request/handler: route params are strings, body fields are unknown. */
export type Req = Request<Record<string, string>, unknown, Body>;
export type Handler = RequestHandler<Record<string, string>, unknown, Body>;

export const isRole =(x: unknown): x is Role => (ROLES as readonly unknown[]).includes(x);

// ─── Row types (columns from backend/migrations) ─────────────────────────────

export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  name: string;
  role: Role;
  department: string | null;
  is_active: boolean;
  current_status: string;
  department_id: number | null;
  team_id: number | null;
  manager_id: number | null;
  title: string | null;
  password_changed_at: Date; // sessions issued before this are rejected (migration 033)
  mfa_secret_enc: string | null;
  mfa_enabled_at: Date | null;
  mfa_last_step: string | null; // BIGINT arrives as a string
  mfa_recovery_hashes: string[] | null;
  auth_provider: 'password' | 'oidc';
}

export interface TicketRow {
  id: number;
  requester_name: string;
  requester_email: string | null;
  department: string | null;
  location: string | null;
  type: TicketType;
  priority: TicketPriority;
  category: string | null;
  title: string;
  description: string;
  status: TicketStatus;
  sla_minutes: number;
  sla_paused_at: Date | null; // set while the SLA clock is paused (PAUSED_STATUSES)
  sla_paused_minutes: number; // clock minutes already spent paused
  resolution_notes: string | null;
  resolved_at: Date | null;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  kb_article_id: number | null;
  created_by_user_id: number | null;
  assigned_to_user_id: number | null;
  source: string;
  email_message_id: string | null;
  email_from: string | null;
  catalog_item_id: number | null;
  assignment_status: string;
  requires_onsite: boolean;
}

export interface BusinessHoursConfigRow {
  id: number;
  start_hour: number;
  end_hour: number;
  work_days: number[];
  timezone: string;
  updated_at: Date;
}

export interface SlaDefinitionRow {
  id: number;
  name: string;
  type: string;
  description: string | null;
  target_minutes: number;
  priority_filter: string[] | null;
  category_filter: string[] | null;
  is_active: boolean;
  applies_business_hours: boolean;
}

export interface TicketSlaRow {
  id: number;
  ticket_id: number;
  definition_id: number;
  status: string;
  started_at: Date;
  paused_at: Date | null;
  paused_minutes: number;
  breached_at: Date | null;
  met_at: Date | null;
  alert_at_risk_sent: boolean;
  alert_breach_sent: boolean;
}

export interface WorkScheduleRow {
  id: number;
  user_id: number;
  schedule_type: string;
  start_hour: number;
  end_hour: number;
  work_days: number[];
  timezone: string;
}

export interface CatalogItemRow {
  id: number;
  name: string;
  description: string;
  category: string | null;
  icon: string;
  default_priority: TicketPriority;
  estimated_minutes: number | null;
  requires_approval: boolean;
  approver_role: string;
  is_active: boolean;
  sort_order: number;
  created_at: Date;
}

export interface ChangeRequestRow {
  id: number;
  title: string;
  description: string;
  type: 'Standard' | 'Normal' | 'Emergency';
  risk_level: 'Low' | 'Medium' | 'High' | 'Critical';
  status: 'Draft' | 'Submitted' | 'Approved' | 'Rejected' | 'In Progress' | 'Completed' | 'Cancelled';
  requester_id: number | null;
  implementation_plan: string | null;
  rollback_plan: string | null;
  affected_systems: string | null;
  maintenance_window_start: Date | null;
  maintenance_window_end: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** NUMERIC columns arrive from pg as strings. */
export interface DispatchRow {
  id: number;
  ticket_id: number;
  state: string;
  technician_user_id: number | null;
  scheduled_for: Date | null;
  dispatched_at: Date;
  dispatched_by_user_id: number | null;
  en_route_at: Date | null;
  on_site_at: Date | null;
  work_complete_at: Date | null;
  closed_at: Date | null;
  travel_km: string | null;
  travel_minutes: number | null;
  travel_method: string | null;
  travel_route_minutes: number | null;
  prev_ticket_id: number | null;
  chain_km: string | null;
  chain_method: string | null;
  chain_straight_km: string | null;
  straight_km: string | null;
  distance_verified: boolean;
  road_distance_attempts: number;
  road_distance_tried_at: Date | null;
  work_performed: string | null;
  root_cause: string | null;
  recommendations: string | null;
  follow_up_required: boolean;
  follow_up_notes: string | null;
  customer_name: string | null;
  customer_signed_at: Date | null;
  closeout_by_user_id: number | null;
  created_at: Date;
  updated_at: Date;
}

export interface StampRow {
  ticket_id: number;
  user_id: number;
  kind: string;
  lat: number;
  lng: number;
  captured_at: Date;
}
