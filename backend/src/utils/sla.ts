import { ESCALATION_TEAMS } from '../config/constants.ts';
import type { BusinessHoursConfigRow, SlaDefinitionRow, TicketPriority, TicketStatus } from '../types.ts';

type When = Date | string;

/** What computeSla reads from a ticket row (pause fields default to "never paused"). */
export interface SlaTicket {
  status: TicketStatus;
  priority: TicketPriority;
  created_at: When;
  sla_minutes: number;
  sla_paused_at?: When | null;
  sla_paused_minutes?: number | null;
}

export interface BizHoursConfig {
  startHour: number;
  endHour: number;
  workDays: number[];
  timezone: string;
}

export type SlaResult =
  | {
      status: 'Resolved';
      minutesRemaining: null;
      percentElapsed: number;
      pct: number;
      elapsedMinutes: null;
      isBusinessHours: false;
    }
  | {
      status: 'Breached' | 'At Risk' | 'On Track';
      minutesRemaining: number;
      percentElapsed: number;
      pct: number;
      elapsedMinutes: number;
      isBusinessHours: boolean;
      isPaused: boolean;
      pauseReason: string | null; // the ticket status that stopped the clock, e.g. 'Pending Customer'
    };

// ─── Business Hours Configuration ────────────────────────────────────────────

/**
 * Default business hours config.
 * This is overridden at runtime by the value loaded from business_hours_config table.
 * workDays: 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu,5=Fri,6=Sat
 */
const DEFAULT_BIZ_HOURS: BizHoursConfig = {
  startHour: 9,
  endHour: 17,
  workDays: [1, 2, 3, 4, 5], // Mon–Fri
  timezone: 'UTC',
};

// ─── Wall-clock time in a given IANA time zone ───────────────────────────────

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const _formatters = new Map<string, Intl.DateTimeFormat>(); // tz → Intl.DateTimeFormat (construction is slow; reuse)

function formatterFor(timeZone: string | null | undefined) {
  const tz = timeZone || 'UTC';
  let fmt = _formatters.get(tz);
  if (!fmt) {
    const opts: Intl.DateTimeFormatOptions = {
      weekday: 'short',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    };
    try {
      fmt = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz });
    } catch {
      fmt = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }); // invalid tz string
    }
    _formatters.set(tz, fmt);
  }
  return fmt;
}

/** Local { day (0=Sun), hour, minute, second } of `date` in `timeZone`. Bad zones fall back to UTC. */
function localTime(timeZone: string | null | undefined, date = new Date()) {
  const p = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(date)
      .map((x) => [x.type, x.value])
  );
  return {
    day: WEEKDAYS[p.weekday],
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
  };
}

// Module-level cache — updated by loadBusinessHoursConfig()
let _bizHoursConfig = { ...DEFAULT_BIZ_HOURS };

/**
 * Update the cached business hours config.
 * Called at server startup and periodically by slaMonitor.
 */
function setBusinessHoursConfig(config: Partial<BusinessHoursConfigRow> | null | undefined) {
  if (config) {
    _bizHoursConfig = {
      startHour: config.start_hour ?? DEFAULT_BIZ_HOURS.startHour,
      endHour: config.end_hour ?? DEFAULT_BIZ_HOURS.endHour,
      workDays: config.work_days ?? DEFAULT_BIZ_HOURS.workDays,
      timezone: config.timezone ?? DEFAULT_BIZ_HOURS.timezone,
    };
  }
}

// ─── Business Minutes Calculation ────────────────────────────────────────────

/**
 * Calculate how many business minutes have elapsed between two dates.
 * Only counts minutes that fall within configured business hours.
 *
 * Hours and days are read in config.timezone, not the server clock. Walks in local-hour
 * steps (re-reading the wall clock each step), so DST shifts and :30 zones stay correct.
 * Cost is ~one step per off-hour; fine for tickets open weeks, not years.
 *
 * @param {Date|string} start
 * @param {Date|string} end
 * @param {object} [config]   Defaults to _bizHoursConfig
 * @returns {number} Elapsed business minutes
 */
function businessMinutesElapsed(
  start: Date | string,
  end: Date | string,
  config: BizHoursConfig = _bizHoursConfig
) {
  const { startHour, endHour, workDays, timezone } = config;
  const HOUR = 3600000;
  let t = new Date(start).getTime();
  const endT = new Date(end).getTime();
  let totalMs = 0;

  while (t < endT) {
    const { day, hour, minute, second } = localTime(timezone, new Date(t));
    const intoHour = (minute * 60 + second) * 1000 + (t % 1000);
    const hourStart = t - intoHour; // start of the current local hour

    if (workDays.includes(day) && hour >= startHour && hour < endHour) {
      // Inside business hours — count up to local closing time (or end)
      const segEnd = Math.min(endT, hourStart + (endHour - hour) * HOUR);
      totalMs += segEnd - t;
      t = segEnd;
    } else {
      t = hourStart + HOUR; // jump to the next local hour and re-check
    }
  }

  return totalMs / 60000;
}

// ─── Priorities that respect business hours ───────────────────────────────────

// P1 / P2 = critical / high — SLA clock runs 24/7
// P3 / P4 = standard / low  — SLA clock pauses outside business hours
const BUSINESS_HOURS_PRIORITIES = new Set(['P3', 'P4']);

/** SLA clock minutes between two instants: business minutes for P3/P4, wall-clock minutes otherwise. */
function slaClockMinutes(ticket: Pick<SlaTicket, 'priority'>, start: When, end: When, config = _bizHoursConfig) {
  return BUSINESS_HOURS_PRIORITIES.has(ticket.priority)
    ? businessMinutesElapsed(start, end, config)
    : (new Date(end).getTime() - new Date(start).getTime()) / 60000;
}

// ─── Core SLA computation ────────────────────────────────────────────────────

/**
 * Compute real-time SLA status from a ticket row.
 * Pure JS — no DB call needed.
 *
 * @param {object} ticket   Must have: status, priority, created_at, sla_minutes
 * @param {object} [bizConfig]  Override business hours config (optional)
 * @returns {{ status, minutesRemaining, percentElapsed, pct, elapsedMinutes, isBusinessHours }}
 */
function computeSla(ticket: SlaTicket, bizConfig?: BizHoursConfig, now = new Date()): SlaResult {
  const config = bizConfig ?? _bizHoursConfig;

  if (['Resolved', 'Closed'].includes(ticket.status)) {
    return {
      status: 'Resolved',
      minutesRemaining: null,
      percentElapsed: 100,
      pct: 100,
      elapsedMinutes: null,
      isBusinessHours: false,
    };
  }

  const total = ticket.sla_minutes;
  const useBusinessHours = BUSINESS_HOURS_PRIORITIES.has(ticket.priority);
  // While paused the clock stops at sla_paused_at; time spent in earlier pauses is subtracted.
  const pausedAt = ticket.sla_paused_at ?? null;
  const elapsed =
    slaClockMinutes(ticket, ticket.created_at, pausedAt ?? now, config) - (ticket.sla_paused_minutes ?? 0);

  const remaining = total - elapsed;
  const pct = total > 0 ? Math.min(200, (elapsed / total) * 100) : 0; // cap at 200% for display

  // Determine if we're currently in business hours
  const isInBizHours = isCurrentlyInBusinessHours(config, now);

  return {
    status: remaining < 0 ? 'Breached' : pct >= 75 ? 'At Risk' : 'On Track',
    minutesRemaining: Math.round(remaining),
    percentElapsed: Math.round(Math.min(100, pct)),
    pct: Math.round(pct),
    elapsedMinutes: Math.round(elapsed),
    isBusinessHours: useBusinessHours,
    isPaused: pausedAt !== null || (useBusinessHours && !isInBizHours),
    pauseReason: pausedAt !== null ? ticket.status : null,
  };
}

/**
 * Check if the current moment is within business hours.
 */
function isCurrentlyInBusinessHours(config = _bizHoursConfig, now = new Date()) {
  const { day, hour } = localTime(config.timezone, now);
  return config.workDays.includes(day) && hour >= config.startHour && hour < config.endHour;
}

// ─── Compute SLA for a specific ticket_slas record ───────────────────────────

/**
 * Compute elapsed business minutes for a ticket_slas row.
 * Used by the SLA monitor to check multi-SLA breaches.
 *
 * @param {object} ticketSla  Row from ticket_slas table
 * @param {object} slaDef     Row from sla_definitions table
 * @returns {{ elapsed, remaining, pct, status }}
 */
function computeTicketSla(
  ticketSla: { started_at: When; paused_at?: When | null; paused_minutes?: number | null },
  slaDef: Pick<SlaDefinitionRow, 'target_minutes' | 'applies_business_hours'>,
  now = new Date()
) {
  const config = slaDef.applies_business_hours ? _bizHoursConfig : null;
  const end = ticketSla.paused_at ?? now; // frozen while paused

  const elapsed =
    (config
      ? businessMinutesElapsed(ticketSla.started_at, end, config)
      : (new Date(end).getTime() - new Date(ticketSla.started_at).getTime()) / 60000) -
    (ticketSla.paused_minutes ?? 0);

  const remaining = slaDef.target_minutes - elapsed;
  const pct =
    slaDef.target_minutes > 0 ? Math.min(200, (elapsed / slaDef.target_minutes) * 100) : 0;

  return {
    elapsed: Math.round(elapsed),
    remaining: Math.round(remaining),
    pct: Math.round(pct),
    status: remaining < 0 ? 'breached' : pct >= 75 ? 'at_risk' : 'active',
  };
}

// ─── Enrich helper ───────────────────────────────────────────────────────────

/**
 * Attach computed SLA + suggested escalation team to a ticket row.
 */
function enrich<T extends SlaTicket & { category: string | null }>(
  ticket: T
) {
  // search_vector is an index column (migration 032), not something a client should receive.
  const { search_vector: _sv, ...rest } = ticket as T & { search_vector?: unknown };
  return {
    ...(rest as T),
    sla: computeSla(ticket),
    suggestedEscalationTeam: ticket.category ? (ESCALATION_TEAMS[ticket.category] ?? null) : null,
  };
}

export {
  computeSla,
  computeTicketSla,
  slaClockMinutes,
  enrich,
  businessMinutesElapsed,
  isCurrentlyInBusinessHours,
  localTime,
  setBusinessHoursConfig,
  DEFAULT_BIZ_HOURS,
};
