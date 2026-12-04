import { format, formatDistanceToNow } from 'date-fns';
import { useEffect, useRef, useState } from 'react';
import {
  type ActionFunctionArgs,
  Link,
  type LoaderFunctionArgs,
  useFetcher,
  useLoaderData,
} from 'react-router-dom';
import { PageHeader } from '../components/layout/Layout';
import { PriorityBadge, SlaBadge, StatusBadge, TypeBadge } from '../components/ui/Badge';
import { SlaBar } from '../components/ui/SlaBar';
import {
  CAN_DISPATCH,
  CAN_ESCALATE,
  CAN_RESOLVE,
  REQUESTER_ROLES,
  STAFF_ROLES,
  useCurrentUser,
} from '../context/AuthContext';
import type {
  ActionResult,
  ApiError,
  AuditEvent,
  Dispatch,
  LinkedProblem,
  TicketAttachment,
  TicketDetail,
  TicketWatcher,
  TimeEntry,
  User,
} from '../types';

// ─── Loader ──────────────────────────────────────────────────────────────────

export async function ticketDetailLoader({ params }: LoaderFunctionArgs): Promise<
  TicketDetail & {
    timeEntries: TimeEntry[];
    totalMinutes: number;
    linkedProblems: LinkedProblem[];
    staff: User[];
    dispatch: Dispatch | null;
    history: AuditEvent[];
    attachments: TicketAttachment[];
    watchers: TicketWatcher[];
  }
> {
  const res = await fetch(`/api/tickets/${params.id}`, { credentials: 'include' });
  if (!res.ok) throw new Response('Ticket not found', { status: res.status });
  const ticket: TicketDetail = await res.json();

  const [timeRes, problemsRes, staffRes, dispatchRes, historyRes, attachmentsRes, watchersRes] = await Promise.all([
    fetch(`/api/tickets/${params.id}/time`, { credentials: 'include' }),
    fetch(`/api/tickets/${params.id}/problems`, { credentials: 'include' }),
    fetch('/api/users/staff', { credentials: 'include' }),
    fetch(`/api/tickets/${params.id}/dispatch`, { credentials: 'include' }),
    fetch(`/api/tickets/${params.id}/history`, { credentials: 'include' }),
    fetch(`/api/tickets/${params.id}/attachments`, { credentials: 'include' }),
    fetch(`/api/tickets/${params.id}/watchers`, { credentials: 'include' }),
  ]);

  const timeData: { entries: TimeEntry[]; totalMinutes: number } = timeRes.ok
    ? await timeRes.json()
    : { entries: [], totalMinutes: 0 };
  const problemsData: { problems: LinkedProblem[] } = problemsRes.ok
    ? await problemsRes.json()
    : { problems: [] };
  const staffData: User[] = staffRes.ok ? await staffRes.json() : [];
  // 404 = no dispatch record, which is the normal case
  const dispatch: Dispatch | null = dispatchRes.ok ? await dispatchRes.json() : null;
  const history: AuditEvent[] = historyRes.ok ? (await historyRes.json()).events : [];
  const attachments: TicketAttachment[] = attachmentsRes.ok ? (await attachmentsRes.json()).attachments : [];
  const watchers: TicketWatcher[] = watchersRes.ok ? (await watchersRes.json()).watchers : [];

  return {
    ...ticket,
    timeEntries: timeData.entries,
    totalMinutes: timeData.totalMinutes,
    linkedProblems: problemsData.problems,
    staff: staffData,
    dispatch,
    history,
    attachments,
    watchers,
  };
}

// ─── Action — intent-based mutations ─────────────────────────────────────────

export async function ticketDetailAction({
  request,
  params,
}: ActionFunctionArgs): Promise<ActionResult> {
  const formData = await request.formData();
  const intent = formData.get('_intent');

  const json = (data: unknown) =>
    fetch(`/api/tickets/${params.id}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });

  switch (intent) {
    case 'assign': {
      const assignedId = formData.get('assigned_to_user_id');
      const res = await json({
        assigned_to_user_id: assignedId ? Number(assignedId) : null,
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'set_onsite': {
      const res = await json({ requires_onsite: formData.get('requires_onsite') === 'true' });
      const result = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'accept_assignment': {
      const res = await fetch(`/api/tickets/${params.id}/accept`, {
        method: 'POST',
        credentials: 'include',
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'decline_assignment': {
      const res = await fetch(`/api/tickets/${params.id}/decline`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: formData.get('reason') }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'log_time': {
      const res = await fetch(`/api/tickets/${params.id}/time`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          minutes: formData.get('minutes'),
          description: formData.get('description'),
        }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'escalate': {
      const res = await fetch(`/api/tickets/${params.id}/escalate`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reason: formData.get('reason'),
          escalated_to_team: formData.get('escalated_to_team'),
        }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'resolve': {
      await json({
        status: 'Resolved',
        resolution_notes: formData.get('resolution_notes'),
      });
      if (formData.get('convert_to_kb') === 'true') {
        await fetch(`/api/tickets/${params.id}/convert-to-kb`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: formData.get('kb_title'),
            symptoms: formData.get('kb_symptoms'),
            resolution_steps: formData.get('kb_steps'),
          }),
        });
      }
      return { ok: true, intent };
    }

    case 'close':
      await json({ status: 'Closed' });
      return { ok: true, intent };

    case 'upload': {
      // Re-send the picked files to the API as multipart; the browser sets the boundary.
      const body = new FormData();
      for (const f of formData.getAll('files')) if (f instanceof File && f.size > 0) body.append('files', f);
      if (formData.get('is_internal') === 'true') body.append('is_internal', 'true');
      const res = await fetch(`/api/tickets/${params.id}/attachments`, { method: 'POST', credentials: 'include', body });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error ?? `Upload failed (${res.status})`, intent };
    }

    case 'delete_attachment': {
      const res = await fetch(`/api/attachments/${formData.get('id')}`, { method: 'DELETE', credentials: 'include' });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'add_watcher': {
      const res = await fetch(`/api/tickets/${params.id}/watchers`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: formData.get('email') }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'remove_watcher': {
      const res = await fetch(`/api/tickets/${params.id}/watchers/${formData.get('id')}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'reopen': {
      const res = await fetch(`/api/tickets/${params.id}/reopen`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: formData.get('reason') }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'set_status': {
      const res = await json({ status: formData.get('status') });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'comment': {
      const res = await fetch(`/api/tickets/${params.id}/comments`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: formData.get('body') }),
      });
      return res.ok ? { ok: true, intent } : { error: 'Failed to post comment', intent };
    }

    case 'approve': {
      const res = await fetch(`/api/tickets/${params.id}/approve`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: formData.get('comment') }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    case 'reject': {
      const res = await fetch(`/api/tickets/${params.id}/reject`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: formData.get('comment') }),
      });
      const result: ApiError = await res.json();
      return res.ok ? { ok: true, intent } : { error: result.error, intent };
    }

    default:
      return { error: 'Unknown intent' };
  }
}

// ─── Escalate modal ───────────────────────────────────────────────────────────

function EscalateModal({ ticket, onClose }: { ticket: TicketDetail; onClose: () => void }) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const busy = fetcher.state !== 'idle';
  useEffect(() => {
    if (fetcher.data?.ok && fetcher.data?.intent === 'escalate') onClose();
  }, [fetcher.data, onClose]);

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="card w-full max-w-md p-6">
        <h2 className="text-base font-semibold text-gray-900 mb-1">Escalate to Tier 2</h2>
        <p className="text-sm text-gray-500 mb-4">Status will change to Escalated.</p>
        <fetcher.Form method="post" className="space-y-4">
          <input type="hidden" name="_intent" value="escalate" />
          <div>
            <label className="label">Escalate To</label>
            <input
              className="input"
              name="escalated_to_team"
              defaultValue={ticket.suggestedEscalationTeam ?? ''}
              placeholder="Team or individual name"
            />
          </div>
          <div>
            <label className="label">
              Reason <span className="text-red-500">*</span>
            </label>
            <textarea
              className="input min-h-[100px] resize-y"
              name="reason"
              required
              placeholder="What was tried and why Tier 2 is needed…"
            />
          </div>
          {fetcher.data?.error && <p className="text-sm text-red-600">{fetcher.data.error}</p>}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={onClose} className="btn-secondary">
              Cancel
            </button>
            <button type="submit" disabled={busy} className="btn-danger">
              {busy ? 'Escalating…' : 'Escalate Ticket'}
            </button>
          </div>
        </fetcher.Form>
      </div>
    </div>
  );
}

// ─── Resolve modal ────────────────────────────────────────────────────────────

function ResolveModal({ ticket, onClose }: { ticket: TicketDetail; onClose: () => void }) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const busy = fetcher.state !== 'idle';
  const [convertKb, setConvertKb] = useState(false);
  useEffect(() => {
    if (fetcher.data?.ok && fetcher.data?.intent === 'resolve') onClose();
  }, [fetcher.data, onClose]);

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4 overflow-y-auto">
      <div className="card w-full max-w-lg p-6 my-8">
        <h2 className="text-base font-semibold text-gray-900 mb-4">Resolve Ticket</h2>
        <fetcher.Form method="post" className="space-y-4">
          <input type="hidden" name="_intent" value="resolve" />
          {convertKb && <input type="hidden" name="convert_to_kb" value="true" />}
          <div>
            <label className="label">
              Resolution Notes <span className="text-red-500">*</span>
            </label>
            <textarea
              className="input min-h-[100px] resize-y"
              name="resolution_notes"
              required
              placeholder="What was done to resolve this issue?"
            />
          </div>
          <label className="flex items-center gap-3 p-3 bg-blue-50 rounded-lg cursor-pointer hover:bg-blue-100 transition-colors">
            <input
              type="checkbox"
              checked={convertKb}
              onChange={(e) => setConvertKb(e.target.checked)}
              className="w-4 h-4 accent-blue-600"
            />
            <div>
              <span className="text-sm font-medium text-blue-800">Convert to KB Article</span>
              <p className="text-xs text-blue-600">Publish this resolution to the Knowledge Base</p>
            </div>
          </label>
          {convertKb && (
            <div className="space-y-3 bg-gray-50 rounded-lg p-4 border border-gray-200">
              <div>
                <label className="label">Article Title</label>
                <input className="input" name="kb_title" defaultValue={ticket.title} />
              </div>
              <div>
                <label className="label">Symptoms</label>
                <textarea
                  className="input min-h-[80px] resize-y"
                  name="kb_symptoms"
                  defaultValue={ticket.description}
                />
              </div>
              <div>
                <label className="label">Resolution Steps</label>
                <textarea className="input min-h-[80px] resize-y" name="kb_steps" />
              </div>
            </div>
          )}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={onClose} className="btn-secondary">
              Cancel
            </button>
            <button type="submit" disabled={busy} className="btn-primary">
              {busy ? 'Saving…' : 'Mark Resolved'}
            </button>
          </div>
        </fetcher.Form>
      </div>
    </div>
  );
}

// ─── Approval banner ─────────────────────────────────────────────────────────

function ApprovalBanner({ ticket, canApprove }: { ticket: TicketDetail; canApprove: boolean }) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const [showComment, setShowComment] = useState(false);
  const [intent, setIntent] = useState<'approve' | 'reject' | null>(null);
  const busy = fetcher.state !== 'idle';
  if (ticket.status !== 'Pending Approval') return null;

  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-5">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 text-xl">📋</span>
        <div className="flex-1">
          <p className="font-semibold text-amber-900">Awaiting Approval</p>
          {canApprove ? (
            <p className="mt-0.5 text-sm text-amber-700">
              This request needs your approval before work can begin.
            </p>
          ) : (
            <p className="mt-0.5 text-sm text-amber-700">
              Your request is waiting for manager approval. You'll be notified once a decision is
              made.
            </p>
          )}
          {canApprove && (
            <div className="mt-4 space-y-3">
              {showComment && (
                <fetcher.Form method="post" className="space-y-3">
                  <input type="hidden" name="_intent" value={intent ?? undefined} />
                  <textarea
                    name="comment"
                    rows={2}
                    placeholder={
                      intent === 'approve'
                        ? 'Optional approval note…'
                        : 'Reason for rejection (recommended)'
                    }
                    className="w-full resize-none rounded-lg border border-amber-300 bg-white px-3 py-2 text-sm focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
                  />
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={busy}
                      className={`btn flex-1 ${intent === 'approve' ? 'btn-primary' : 'btn-danger'}`}
                    >
                      {busy
                        ? 'Saving…'
                        : intent === 'approve'
                          ? '✓ Confirm Approval'
                          : '✗ Confirm Rejection'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowComment(false);
                        setIntent(null);
                      }}
                      className="btn btn-ghost"
                    >
                      Cancel
                    </button>
                  </div>
                </fetcher.Form>
              )}
              {!showComment && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIntent('approve');
                      setShowComment(true);
                    }}
                    className="btn btn-primary"
                  >
                    ✓ Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIntent('reject');
                      setShowComment(true);
                    }}
                    className="btn btn-danger"
                  >
                    ✗ Reject
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Assignment banner (technician) ──────────────────────────────────────────

function AssignmentBanner({
  ticket,
  currentUserId,
}: {
  ticket: TicketDetail;
  currentUserId: number | undefined;
}) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const [showDecline, setShowDecline] = useState(false);
  const busy = fetcher.state !== 'idle';

  if (
    ticket.assignment_status !== 'pending_acceptance' ||
    ticket.assigned_to_user_id !== currentUserId
  )
    return null;

  return (
    <div className="rounded-xl border border-blue-200 bg-blue-50 p-5">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 text-xl">📌</span>
        <div className="flex-1">
          <p className="font-semibold text-blue-900">You've been assigned this ticket</p>
          <p className="mt-0.5 text-sm text-blue-700">
            Accept to take ownership, or decline if you're unable to handle it.
          </p>
          {!showDecline ? (
            <div className="flex gap-2 mt-4">
              <fetcher.Form method="post">
                <input type="hidden" name="_intent" value="accept_assignment" />
                <button type="submit" disabled={busy} className="btn btn-primary">
                  {busy ? 'Saving…' : '✓ Accept'}
                </button>
              </fetcher.Form>
              <button
                type="button"
                onClick={() => setShowDecline(true)}
                className="btn btn-ghost text-red-600 hover:bg-red-50"
              >
                ✗ Decline
              </button>
            </div>
          ) : (
            <fetcher.Form method="post" className="mt-4 space-y-3">
              <input type="hidden" name="_intent" value="decline_assignment" />
              <textarea
                name="reason"
                rows={2}
                placeholder="Reason for declining (optional)"
                className="w-full resize-none rounded-lg border border-blue-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <div className="flex gap-2">
                <button type="submit" disabled={busy} className="btn btn-danger flex-1">
                  {busy ? 'Saving…' : 'Confirm Decline'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowDecline(false)}
                  className="btn btn-ghost"
                >
                  Cancel
                </button>
              </div>
            </fetcher.Form>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Time Tracking ────────────────────────────────────────────────────────────

function TimeTracker({
  entries,
  totalMinutes,
}: {
  ticketId: number;
  entries: TimeEntry[];
  totalMinutes: number;
}) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const minsRef = useRef<HTMLInputElement>(null);
  const descRef = useRef<HTMLInputElement>(null);
  const busy = fetcher.state !== 'idle';

  useEffect(() => {
    if (fetcher.data?.ok && fetcher.data?.intent === 'log_time') {
      if (minsRef.current) minsRef.current.value = '';
      if (descRef.current) descRef.current.value = '';
    }
  }, [fetcher.data]);

  function fmtMins(m: number) {
    if (!m) return '0m';
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem ? `${h}h ${rem}m` : `${h}h`;
  }

  return (
    <div className="card p-5">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-semibold text-gray-700">⏱ Time Tracking</h3>
        {totalMinutes > 0 && (
          <span className="rounded-full bg-blue-100 px-2.5 py-0.5 text-xs font-medium text-blue-700">
            Total: {fmtMins(totalMinutes)}
          </span>
        )}
      </div>

      <fetcher.Form method="post" className="flex gap-2 mb-4">
        <input type="hidden" name="_intent" value="log_time" />
        <input
          ref={minsRef}
          type="number"
          name="minutes"
          min="1"
          max="480"
          placeholder="mins"
          className="input w-20 text-center"
          required
        />
        <input
          ref={descRef}
          type="text"
          name="description"
          placeholder="What did you work on?"
          className="input flex-1"
        />
        <button type="submit" disabled={busy} className="btn btn-primary whitespace-nowrap">
          {busy ? '…' : 'Log'}
        </button>
      </fetcher.Form>

      {fetcher.data?.error && fetcher.data?.intent === 'log_time' && (
        <p className="text-xs text-red-600 mb-3">{fetcher.data.error}</p>
      )}

      {entries.length === 0 ? (
        <p className="text-xs text-gray-400">No time logged yet.</p>
      ) : (
        <div className="space-y-2">
          {entries.map((e) => (
            <div key={e.id} className="flex items-start gap-2 text-xs">
              <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 font-mono font-medium text-gray-600">
                {fmtMins(e.minutes)}
              </span>
              <span className="flex-1 text-gray-600">{e.description || '—'}</span>
              <span className="shrink-0 text-gray-400">{e.user_name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Linked Problems ──────────────────────────────────────────────────────────

const PROBLEM_STATUS_COLORS: Record<string, string> = {
  Open: 'bg-red-100 text-red-700',
  'In Investigation': 'bg-orange-100 text-orange-700',
  'Known Error': 'bg-yellow-100 text-yellow-700',
  Resolved: 'bg-green-100 text-green-700',
  Closed: 'bg-gray-100 text-gray-600',
};

function LinkedProblems({ problems }: { problems: LinkedProblem[] }) {
  if (!problems?.length) return null;
  return (
    <div className="card p-5">
      <h3 className="text-sm font-semibold text-gray-700 mb-3">🔗 Linked Problems</h3>
      <div className="space-y-2">
        {problems.map((p) => (
          <Link
            key={p.id}
            to={`/problems/${p.id}`}
            className="flex items-center gap-2 rounded-lg border border-gray-100 bg-gray-50 px-3 py-2 text-sm hover:border-blue-200 hover:bg-blue-50 transition"
          >
            <span
              className={`rounded-full px-2 py-0.5 text-xs font-medium ${PROBLEM_STATUS_COLORS[p.status] || 'bg-gray-100 text-gray-600'}`}
            >
              {p.status}
            </span>
            <span className="flex-1 font-medium text-gray-800">{p.title}</span>
            <span className="text-gray-400">→</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

// ─── Assignment panel (admin/manager sidebar) ─────────────────────────────────

const AVAIL_COLORS: Record<string, string> = {
  available: 'bg-green-100 text-green-700',
  on_call: 'bg-blue-100 text-blue-700',
  busy: 'bg-yellow-100 text-yellow-700',
  offline: 'bg-gray-100 text-gray-500',
};

function AssignmentPanel({ ticket, staff }: { ticket: TicketDetail; staff: User[] }) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const [selected, setSelected] = useState<number | string>(ticket.assigned_to_user_id ?? '');
  const busy = fetcher.state !== 'idle';

  const assignable = staff.filter((u) => ['technician', 'agent', 'specialist'].includes(u.role));

  const assignmentStatusLabel: Record<string, { label: string; color: string } | null> = {
    unassigned: null,
    pending_acceptance: { label: 'Pending Acceptance', color: 'text-amber-600' },
    accepted: { label: 'Accepted', color: 'text-green-600' },
    declined: { label: 'Declined', color: 'text-red-600' },
  };
  const asMeta = assignmentStatusLabel[ticket.assignment_status];

  return (
    <div className="card p-5 space-y-3">
      <h3 className="text-sm font-semibold text-gray-700">Assign Ticket</h3>

      {asMeta && <p className={`text-xs font-medium ${asMeta.color}`}>Status: {asMeta.label}</p>}

      <fetcher.Form method="post" className="space-y-2">
        <input type="hidden" name="_intent" value="assign" />
        <select
          name="assigned_to_user_id"
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
          className="input w-full text-sm"
        >
          <option value="">— Unassigned —</option>
          {assignable.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name} ({u.role})
            </option>
          ))}
        </select>
        <button type="submit" disabled={busy} className="btn btn-primary w-full text-sm">
          {busy ? 'Assigning…' : 'Assign'}
        </button>
      </fetcher.Form>

      {assignable.length > 0 && (
        <div className="pt-1 space-y-1">
          <p className="text-xs font-medium text-gray-500 mb-1">Staff Availability</p>
          {assignable.map((u) => (
            <div key={u.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="text-gray-700 truncate">{u.name}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${AVAIL_COLORS[u.availability_status] || AVAIL_COLORS.offline}`}
              >
                {u.availability_status}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Site visit toggle + dispatch panel ───────────────────────────────────────

// NUMERIC columns arrive as strings; null means "not recorded", never 0
const km = (v?: string | null) => (v == null ? '—' : `${Number(v).toFixed(2)} km`);
const when = (v?: string | null) => (v ? format(new Date(v), 'MMM d, HH:mm') : '—');

function SiteVisitToggle({ ticket }: { ticket: TicketDetail }) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const checked =
    fetcher.formData?.get('requires_onsite') != null
      ? fetcher.formData.get('requires_onsite') === 'true'
      : !!ticket.requires_onsite;
  return (
    <fetcher.Form method="post" className="card p-4">
      <input type="hidden" name="_intent" value="set_onsite" />
      <input type="hidden" name="requires_onsite" value={String(!checked)} />
      <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => fetcher.submit(e.currentTarget.form)}
          className="w-4 h-4 accent-blue-600"
        />
        Requires a site visit
      </label>
      {fetcher.data?.error && fetcher.data?.intent === 'set_onsite' && (
        <p className="mt-2 text-xs text-red-600">{fetcher.data.error}</p>
      )}
    </fetcher.Form>
  );
}

function DispatchPanel({
  dispatch,
  isStaff,
  canViewFiles,
}: {
  dispatch: Dispatch | null;
  isStaff: boolean;
  canViewFiles: boolean;
}) {
  if (!dispatch) return null;
  const rows = [
    { label: 'State', value: String(dispatch.state ?? '—').replace(/_/g, ' ') },
    { label: 'Technician', value: dispatch.technician_name || '—' },
    { label: 'En route', value: when(dispatch.en_route_at) },
    { label: 'On site', value: when(dispatch.on_site_at) },
  ];
  // Requesters get a trimmed record with no distance keys
  if (isStaff) {
    rows.push(
      { label: 'Travel distance', value: km(dispatch.travel_km) },
      {
        label: 'Since previous job',
        value: dispatch.prev_ticket_id
          ? `${km(dispatch.chain_km)} (from #${dispatch.prev_ticket_id})`
          : km(dispatch.chain_km),
      }
    );
  }
  return (
    <div className="card p-5 space-y-3">
      <h3 className="text-sm font-semibold text-gray-700">Site Visit</h3>
      {rows.map(({ label, value }) => (
        <div key={label} className="flex items-start justify-between gap-2">
          <span className="text-xs text-gray-500 shrink-0">{label}</span>
          <span className="text-xs text-gray-800 text-right font-medium">{value}</span>
        </div>
      ))}
      {isStaff && dispatch.distance_verified === false && (
        <p className="text-xs text-amber-600">
          Estimate only: GPS was not verified
          {dispatch.travel_method ? ` (${dispatch.travel_method})` : ''}.
        </p>
      )}
      {isStaff && dispatch.work_performed && (
        <div className="space-y-2 border-t border-gray-100 pt-3">
          <h3 className="text-sm font-semibold text-gray-700">Closeout</h3>
          {[
            ['Work performed', dispatch.work_performed],
            ['Root cause', dispatch.root_cause],
            ['Recommendations', dispatch.recommendations],
            [
              'Follow-up',
              dispatch.follow_up_required ? dispatch.follow_up_notes || 'Required' : null,
            ],
          ]
            .filter(([, v]) => v)
            .map(([label, v]) => (
              <div key={label}>
                <p className="text-xs text-gray-500">{label}</p>
                <p className="text-sm text-gray-800 whitespace-pre-wrap">{v}</p>
              </div>
            ))}
          {(dispatch.parts ?? []).length > 0 && (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500">
                  <th className="py-1">Part</th>
                  <th className="py-1">Number</th>
                  <th className="py-1 text-right">Qty</th>
                </tr>
              </thead>
              <tbody>
                {dispatch.parts?.map((p) => (
                  <tr key={p.id} className="border-t border-gray-50">
                    <td className="py-1">{p.part_name}</td>
                    <td className="py-1">{p.part_number || '—'}</td>
                    <td className="py-1 text-right">
                      {Number(p.quantity)} {p.unit}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {canViewFiles && (
            <>
              <div className="flex flex-wrap gap-2">
                {(dispatch.attachments ?? [])
                  .filter((a) => a.kind === 'photo')
                  .map((a) => (
                    <a
                      key={a.id}
                      href={`/api/dispatch/attachments/${a.id}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <img
                        src={`/api/dispatch/attachments/${a.id}`}
                        alt={a.caption || 'Site photo'}
                        className="w-20 h-20 object-cover rounded border border-gray-200"
                      />
                    </a>
                  ))}
              </div>
              {(dispatch.attachments ?? [])
                .filter((a) => a.kind === 'signature')
                .map((a) => (
                  <div key={a.id}>
                    <img
                      src={`/api/dispatch/attachments/${a.id}`}
                      alt="Customer signature"
                      className="h-20 bg-white border border-gray-200 rounded"
                    />
                  </div>
                ))}
            </>
          )}
          {!canViewFiles && (
            <p className="text-xs text-gray-500">
              Photos and signature are visible to the assigned technician and dispatchers.
            </p>
          )}
          {dispatch.customer_name && (
            <p className="text-xs text-gray-500">Signed by {dispatch.customer_name}</p>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

// ─── Working / waiting status (waiting statuses pause the SLA clock) ─────────

const WORK_STATUSES = ['In Progress', 'Pending Customer', 'On Hold'];

// Requesters and staff reopen a Resolved ticket; staff also a recently Closed one (the server checks the window).
function ReopenButton() {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="btn-secondary">
        Reopen
      </button>
    );
  }
  return (
    <fetcher.Form method="post" className="flex items-center gap-2">
      <input type="hidden" name="_intent" value="reopen" />
      <input name="reason" required maxLength={1000} placeholder="Why reopen?" className="input py-1.5" />
      <button type="submit" className="btn-primary" disabled={fetcher.state !== 'idle'}>
        Reopen
      </button>
      <button type="button" onClick={() => setOpen(false)} className="btn-ghost">
        Cancel
      </button>
      {fetcher.data?.error && <span className="text-xs text-red-600">{fetcher.data.error}</span>}
    </fetcher.Form>
  );
}

function StatusSelect({ status }: { status: string }) {
  const fetcher = useFetcher<typeof ticketDetailAction>();
  const current = fetcher.formData?.get('status')?.toString() ?? status;
  return (
    <label className="flex items-center gap-2 text-xs text-gray-500">
      Status
      <select
        className="input py-1.5"
        value={WORK_STATUSES.includes(current) ? current : ''}
        disabled={fetcher.state !== 'idle'}
        onChange={(e) => fetcher.submit({ _intent: 'set_status', status: e.target.value }, { method: 'post' })}
      >
        {!WORK_STATUSES.includes(current) && <option value="">{current}</option>}
        {WORK_STATUSES.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
    </label>
  );
}

// ─── Attachments ─────────────────────────────────────────────────────────────

const INLINE_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function AttachmentsCard({ attachments, canSeeInternal }: { attachments: TicketAttachment[]; canSeeInternal: boolean }) {
  const user = useCurrentUser();
  const uploader = useFetcher<typeof ticketDetailAction>();
  const remover = useFetcher<typeof ticketDetailAction>();
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const canDelete = (a: TicketAttachment) =>
    a.uploaded_by_user_id === user?.userId || user?.role === 'admin' || user?.role === 'manager';

  // Dropped files go into the same <input>, so dropping and picking submit the same form.
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!inputRef.current || e.dataTransfer.files.length === 0) return;
    inputRef.current.files = e.dataTransfer.files;
    uploader.submit(formRef.current, { method: 'post', encType: 'multipart/form-data' });
  };

  useEffect(() => {
    if (uploader.state === 'idle' && uploader.data?.ok) formRef.current?.reset();
  }, [uploader.state, uploader.data]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drop zone is a mouse shortcut; the file input below is the accessible path
    <div
      className={`card p-5 ${dragging ? 'ring-2 ring-blue-300' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <h3 className="text-sm font-semibold text-gray-700 mb-4">
        Attachments
        {attachments.length > 0 && <span className="text-gray-400 font-normal ml-1">({attachments.length})</span>}
      </h3>

      {attachments.length > 0 && (
        <ul className="space-y-2 mb-4">
          {attachments.map((a) => {
            const url = `/api/attachments/${a.id}/download`;
            return (
              <li key={a.id} className="flex items-center gap-3 text-sm">
                {INLINE_IMAGES.includes(a.mime_type) ? (
                  <a href={url} target="_blank" rel="noreferrer">
                    <img src={url} alt="" className="w-10 h-10 object-cover rounded border border-gray-200" />
                  </a>
                ) : (
                  <span className="w-10 h-10 flex items-center justify-center rounded bg-gray-100 text-gray-400" aria-hidden="true">
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8}
                        d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                    </svg>
                  </span>
                )}
                <div className="flex-1 min-w-0">
                  <a href={url} className="text-blue-600 hover:underline truncate block" title={a.original_name}>
                    {a.original_name}
                  </a>
                  <span className="text-xs text-gray-400">
                    {formatBytes(a.size_bytes)} · {a.uploaded_by_name} ·{' '}
                    {formatDistanceToNow(new Date(a.created_at), { addSuffix: true })}
                  </span>
                </div>
                {a.is_internal && <span className="badge bg-gray-100 text-gray-500">Internal</span>}
                {canDelete(a) && (
                  <remover.Form method="post">
                    <input type="hidden" name="_intent" value="delete_attachment" />
                    <input type="hidden" name="id" value={a.id} />
                    <button type="submit" className="btn-ghost text-xs" aria-label={`Delete ${a.original_name}`}>
                      Delete
                    </button>
                  </remover.Form>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <uploader.Form ref={formRef} method="post" encType="multipart/form-data" className="flex flex-wrap items-center gap-3">
        <input type="hidden" name="_intent" value="upload" />
        <input ref={inputRef} type="file" name="files" multiple className="text-sm" aria-label="Choose files" />
        {canSeeInternal && (
          <label className="flex items-center gap-1 text-xs text-gray-500">
            <input type="checkbox" name="is_internal" value="true" /> Internal
          </label>
        )}
        <button type="submit" className="btn-secondary" disabled={uploader.state !== 'idle'}>
          {uploader.state !== 'idle' ? 'Uploading…' : 'Upload'}
        </button>
        <span className="text-xs text-gray-400">or drop files here · up to 5 files, 10 MB each</span>
        {uploader.data?.error && <span className="text-xs text-red-600">{uploader.data.error}</span>}
        {remover.data?.error && <span className="text-xs text-red-600">{remover.data.error}</span>}
      </uploader.Form>
    </div>
  );
}

// ─── Watchers ────────────────────────────────────────────────────────────────

function WatchersCard({ watchers, ownerId }: { watchers: TicketWatcher[]; ownerId: number | null }) {
  const user = useCurrentUser();
  const adder = useFetcher<typeof ticketDetailAction>();
  const remover = useFetcher<typeof ticketDetailAction>();
  const formRef = useRef<HTMLFormElement>(null);
  const isStaff = !!user && STAFF_ROLES.includes(user.role);
  const canAdd = isStaff || (!!user && user.userId === ownerId);

  useEffect(() => {
    if (adder.state === 'idle' && adder.data?.ok) formRef.current?.reset();
  }, [adder.state, adder.data]);

  if (!canAdd && watchers.length === 0) return null;
  return (
    <div className="card p-5">
      <h3 className="text-sm font-semibold text-gray-700 mb-1">Watchers</h3>
      <p className="text-xs text-gray-400 mb-3">They can view this ticket and get its public updates by email.</p>
      {watchers.length > 0 && (
        <ul className="flex flex-wrap gap-2 mb-3">
          {watchers.map((w) => (
            <li key={w.id} className="badge bg-gray-100 text-gray-700 flex items-center gap-1">
              <span title={w.email}>{w.name ?? w.email}</span>
              {(isStaff || w.user_id === user?.userId) && (
                <remover.Form method="post">
                  <input type="hidden" name="_intent" value="remove_watcher" />
                  <input type="hidden" name="id" value={w.id} />
                  <button type="submit" className="text-gray-400 hover:text-gray-700" aria-label={`Remove ${w.email}`}>
                    ×
                  </button>
                </remover.Form>
              )}
            </li>
          ))}
        </ul>
      )}
      {canAdd && (
        <adder.Form ref={formRef} method="post" className="flex gap-2">
          <input type="hidden" name="_intent" value="add_watcher" />
          <input type="email" name="email" required placeholder="name@example.com" aria-label="Watcher email" className="input flex-1 py-1.5" />
          <button type="submit" className="btn-secondary" disabled={adder.state !== 'idle'}>
            Add
          </button>
        </adder.Form>
      )}
      {(adder.data?.error || remover.data?.error) && (
        <p className="text-xs text-red-600 mt-2">{adder.data?.error ?? remover.data?.error}</p>
      )}
    </div>
  );
}

// ─── History (audit trail) ───────────────────────────────────────────────────

const FIELD_LABELS: Record<string, string> = {
  status: 'status',
  priority: 'priority',
  category: 'category',
  title: 'title',
  assigned_to_user_id: 'assignee',
  assignment_status: 'assignment',
  kb_article_id: 'KB article',
  description: 'description',
  resolution_notes: 'resolution notes',
};

function describeEvent(e: AuditEvent, staff: User[]) {
  // Assignee ids read as names; requesters get no staff list, so they see a neutral word.
  const show = (v: string | null) =>
    e.field === 'assigned_to_user_id' && v
      ? (staff.find((u) => String(u.id) === v)?.name ?? 'a team member')
      : v;
  switch (e.action) {
    case 'created':
      return 'created the ticket';
    case 'commented':
      return e.new_value === 'internal' ? 'added an internal note' : 'replied';
    case 'escalated':
      return 'escalated the ticket';
    case 'approved':
      return 'approved the request';
    case 'rejected':
      return 'rejected the request';
    case 'auto_closed':
      return 'closed the ticket automatically';
    case 'updated': {
      const label = FIELD_LABELS[e.field ?? ''] ?? e.field ?? 'a field';
      const [from, to] = [show(e.old_value), show(e.new_value)];
      if (from === null && to === null) return `edited the ${label}`; // long text: name only
      if (from === null) return `set ${label} to ${to}`;
      if (to === null) return `cleared ${label}`;
      return `changed ${label} from ${from} to ${to}`;
    }
    default:
      return e.action.replaceAll('_', ' ');
  }
}

function HistoryCard({ events, staff }: { events: AuditEvent[]; staff: User[] }) {
  if (events.length === 0) return null;
  return (
    <div className="card p-5">
      <h3 className="text-sm font-semibold text-gray-700 mb-4">
        History <span className="text-gray-400 font-normal ml-1">({events.length})</span>
      </h3>
      <ol className="space-y-2">
        {events.map((e) => (
          <li key={e.id} className="text-sm text-gray-600">
            <span className="font-medium text-gray-700">{e.actor_name}</span> {describeEvent(e, staff)}
            <span className="text-xs text-gray-400 ml-2" title={format(new Date(e.created_at), 'PPpp')}>
              {formatDistanceToNow(new Date(e.created_at), { addSuffix: true })}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function TicketDetailPage() {
  const {
    timeEntries = [],
    totalMinutes = 0,
    linkedProblems = [],
    staff = [],
    dispatch = null,
    history = [],
    attachments = [],
    watchers = [],
    ...ticket
  } = useLoaderData<typeof ticketDetailLoader>();
  const closeFetcher = useFetcher<typeof ticketDetailAction>();
  const commentFetcher = useFetcher<typeof ticketDetailAction>();
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const user = useCurrentUser();
  const role = user?.role ?? 'client';
  const isRequester = REQUESTER_ROLES.includes(role);
  const isStaff = !isRequester;

  const [showEscalate, setShowEscalate] = useState(false);
  const [showResolve, setShowResolve] = useState(false);

  useEffect(() => {
    if (commentFetcher.data?.ok && commentFetcher.data?.intent === 'comment') {
      if (commentRef.current) commentRef.current.value = '';
    }
  }, [commentFetcher.data]);

  const isResolved = ['Resolved', 'Closed'].includes(ticket.status);

  const userCanEscalate =
    (role === 'admin' || CAN_ESCALATE.includes(role)) &&
    !['Escalated', 'Resolved', 'Closed'].includes(ticket.status);
  const userCanResolve =
    (role === 'admin' || CAN_RESOLVE.includes(role)) &&
    !['Resolved', 'Closed'].includes(ticket.status);
  const userCanClose =
    (role === 'admin' || CAN_RESOLVE.includes(role)) && ticket.status === 'Resolved';
  const canAssign = role === 'admin' || role === 'manager';

  return (
    <div>
      <PageHeader
        title={`Ticket #${ticket.id}`}
        subtitle={ticket.title}
        actions={
          <div className="flex items-center gap-2">
            {userCanEscalate && (
              <button type="button" onClick={() => setShowEscalate(true)} className="btn-secondary">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4"
                  />
                </svg>
                Escalate
              </button>
            )}
            {(ticket.status === 'Resolved' ||
              (ticket.status === 'Closed' && (role === 'admin' || CAN_RESOLVE.includes(role)))) && <ReopenButton />}
            {userCanResolve && <StatusSelect status={ticket.status} />}
            {userCanResolve && (
              <button type="button" onClick={() => setShowResolve(true)} className="btn-primary">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M5 13l4 4L19 7"
                  />
                </svg>
                Resolve
              </button>
            )}
            {userCanClose && (
              <closeFetcher.Form method="post">
                <input type="hidden" name="_intent" value="close" />
                <button
                  type="submit"
                  className="btn btn-secondary"
                  disabled={closeFetcher.state !== 'idle'}
                >
                  Close Ticket
                </button>
              </closeFetcher.Form>
            )}
            <Link to="/tickets" className="btn-ghost">
              ← Back
            </Link>
          </div>
        }
      />

      <div className="p-8 grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* ── Left: body + banners + escalations + time + comments ── */}
        <div className="lg:col-span-2 space-y-6">
          {/* Approval banner */}
          <ApprovalBanner ticket={ticket} canApprove={role === 'admin' || role === 'manager'} />

          {/* Assignment accept/decline banner (technician) */}
          <AssignmentBanner ticket={ticket} currentUserId={user?.userId} />

          {/* Body card */}
          <div className="card p-5">
            <div className="flex items-start gap-3 flex-wrap mb-4">
              <PriorityBadge priority={ticket.priority} />
              <StatusBadge status={ticket.status} />
              <TypeBadge type={ticket.type} />
              <SlaBadge sla={ticket.sla} />
            </div>

            {!isResolved && ticket.sla && (
              <div className="mb-4">
                <div className="flex justify-between text-xs text-gray-500 mb-1">
                  <span>SLA — {ticket.sla.status}</span>
                  <span>
                    {(ticket.sla.minutesRemaining ?? 0) >= 0
                      ? `${ticket.sla.minutesRemaining}m remaining`
                      : `${Math.abs(ticket.sla.minutesRemaining ?? 0)}m overdue`}
                  </span>
                </div>
                <SlaBar sla={ticket.sla} />
              </div>
            )}

            <h2 className="text-base font-semibold text-gray-900 mb-2">{ticket.title}</h2>
            <p className="text-sm text-gray-600 whitespace-pre-wrap">{ticket.description}</p>

            {ticket.resolution_notes && (
              <div className="mt-4 bg-emerald-50 border border-emerald-200 rounded-lg p-4">
                <p className="text-xs font-semibold text-emerald-700 mb-1">Resolution</p>
                <p className="text-sm text-emerald-800 whitespace-pre-wrap">
                  {ticket.resolution_notes}
                </p>
              </div>
            )}

            {ticket.kbArticle && (
              <div className="mt-4 bg-blue-50 border border-blue-100 rounded-lg p-3 flex items-center gap-3">
                <svg
                  className="w-4 h-4 text-blue-500 shrink-0"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.746 0 3.332.477 4.5 1.253v13C19.832 18.477 18.246 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"
                  />
                </svg>
                <span className="text-sm text-blue-700 flex-1">
                  KB Article: <strong>{ticket.kbArticle.title}</strong>
                </span>
                <Link
                  to={`/kb/${ticket.kbArticle.id}`}
                  className="text-xs text-blue-600 font-medium hover:underline"
                >
                  View →
                </Link>
              </div>
            )}
          </div>

          {/* Linked Problems */}
          <LinkedProblems problems={linkedProblems} />

          {/* Escalations */}
          {ticket.escalations?.length > 0 && (
            <div className="card p-5">
              <h3 className="text-sm font-semibold text-gray-700 mb-3">Escalation History</h3>
              <div className="space-y-3">
                {ticket.escalations.map((e) => (
                  <div key={e.id} className="bg-purple-50 border border-purple-100 rounded-lg p-4">
                    <div className="flex items-center justify-between text-xs text-purple-600 mb-1">
                      <span className="font-medium">
                        {e.escalated_by} → {e.escalated_to_team}
                      </span>
                      <span>{format(new Date(e.escalated_at), 'MMM d, HH:mm')}</span>
                    </div>
                    <p className="text-sm text-purple-900">{e.reason}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Time Tracking (staff only) */}
          {isStaff && (
            <TimeTracker ticketId={ticket.id} entries={timeEntries} totalMinutes={totalMinutes} />
          )}

          {/* Comments */}
          <div className="card p-5">
            <h3 className="text-sm font-semibold text-gray-700 mb-4">
              Activity
              {ticket.comments?.length > 0 && (
                <span className="text-gray-400 font-normal ml-1">({ticket.comments.length})</span>
              )}
            </h3>
            <div className="space-y-4 mb-5">
              {ticket.comments?.length === 0 && (
                <p className="text-sm text-gray-400">No activity yet.</p>
              )}
              {ticket.comments?.map((c) => (
                <div key={c.id} className={`flex gap-3 ${c.is_internal ? 'opacity-70' : ''}`}>
                  <div className="w-7 h-7 bg-gray-200 rounded-full flex items-center justify-center text-xs font-semibold text-gray-600 shrink-0 mt-0.5">
                    {c.author.charAt(0).toUpperCase()}
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-medium text-gray-700">{c.author}</span>
                      {c.is_internal && (
                        <span className="badge bg-gray-100 text-gray-500">Internal</span>
                      )}
                      <span className="text-xs text-gray-400">
                        {formatDistanceToNow(new Date(c.created_at), { addSuffix: true })}
                      </span>
                    </div>
                    <p className="text-sm text-gray-700 bg-gray-50 rounded-lg px-3 py-2">
                      {c.body}
                    </p>
                  </div>
                </div>
              ))}
            </div>
            <commentFetcher.Form method="post" className="flex gap-3">
              <input type="hidden" name="_intent" value="comment" />
              <textarea
                ref={commentRef}
                name="body"
                className="input flex-1 min-h-[72px] resize-none"
                placeholder="Add a note or update…"
              />
              <button
                type="submit"
                disabled={commentFetcher.state !== 'idle'}
                className="btn-primary self-end"
              >
                Post
              </button>
            </commentFetcher.Form>
          </div>

          <AttachmentsCard attachments={attachments} canSeeInternal={!['hr', 'client'].includes(role)} />

          <WatchersCard watchers={watchers} ownerId={ticket.created_by_user_id} />

          <HistoryCard events={history} staff={staff} />
        </div>

        {/* ── Right: details sidebar ── */}
        <div className="space-y-5">
          <div className="card p-5 space-y-3">
            <h3 className="text-sm font-semibold text-gray-700">Details</h3>
            {[
              { label: 'Status', value: <StatusBadge status={ticket.status} /> },
              { label: 'Priority', value: <PriorityBadge priority={ticket.priority} /> },
              { label: 'Type', value: <TypeBadge type={ticket.type} /> },
              { label: 'Category', value: ticket.category || '—' },
              { label: 'Requester', value: ticket.requester_name },
              { label: 'Email', value: ticket.requester_email || '—' },
              { label: 'Department', value: ticket.department || '—' },
              { label: 'Assigned To', value: ticket.assigned_to_name || '—' },
            ].map(({ label, value }) => (
              <div key={label} className="flex items-start justify-between gap-2">
                <span className="text-xs text-gray-500 shrink-0">{label}</span>
                <span className="text-xs text-gray-800 text-right font-medium">{value}</span>
              </div>
            ))}
            <div className="border-t border-gray-100 pt-3 space-y-2">
              <div className="flex justify-between">
                <span className="text-xs text-gray-500">Opened</span>
                <span className="text-xs text-gray-700">
                  {format(new Date(ticket.created_at), 'MMM d, yyyy HH:mm')}
                </span>
              </div>
              {ticket.resolved_at && (
                <div className="flex justify-between">
                  <span className="text-xs text-gray-500">Resolved</span>
                  <span className="text-xs text-gray-700">
                    {format(new Date(ticket.resolved_at), 'MMM d, yyyy HH:mm')}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Assignment panel (admin/manager) */}
          {canAssign && <AssignmentPanel ticket={ticket} staff={staff} />}

          {/* Site visit toggle (dispatchers, matching who may PATCH it) + read-only dispatch panel */}
          {CAN_DISPATCH.includes(role) && <SiteVisitToggle ticket={ticket} />}
          <DispatchPanel
            dispatch={dispatch}
            isStaff={isStaff}
            canViewFiles={
              ['admin', 'manager', 'agent'].includes(role) ||
              (isStaff && dispatch?.technician_user_id === user?.userId)
            }
          />

          {/* SLA card */}
          {!isResolved && ticket.sla && (
            <div className="card p-5">
              <h3 className="text-sm font-semibold text-gray-700 mb-3">SLA Status</h3>
              <SlaBadge sla={ticket.sla} />
              <div className="mt-3">
                <SlaBar sla={ticket.sla} />
                <p className="mt-1 text-xs text-gray-400">
                  {ticket.sla.percentElapsed}% of SLA elapsed
                </p>
              </div>
              <p className="mt-3 text-xs text-gray-500">
                Target:{' '}
                {ticket.sla_minutes >= 60
                  ? `${ticket.sla_minutes / 60}h`
                  : `${ticket.sla_minutes}m`}
              </p>
            </div>
          )}

          {/* Escalation routing hint */}
          {userCanEscalate && ticket.suggestedEscalationTeam && (
            <div className="card p-5 border-purple-100 bg-purple-50">
              <h3 className="text-sm font-semibold text-purple-800 mb-1">Escalation Routing</h3>
              <p className="text-xs text-purple-600 mb-1">Based on category, routes to:</p>
              <p className="text-sm font-medium text-purple-900">
                {ticket.suggestedEscalationTeam}
              </p>
              <button
                type="button"
                onClick={() => setShowEscalate(true)}
                className="mt-3 w-full btn bg-purple-600 text-white hover:bg-purple-700 text-xs"
              >
                Escalate Now
              </button>
            </div>
          )}

          {/* Change Request link */}
          {isStaff && (
            <div className="card p-4">
              <Link
                to={`/changes?ticket=${ticket.id}`}
                className="flex items-center gap-2 text-sm text-blue-600 hover:text-blue-800"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01"
                  />
                </svg>
                Create Change Request
              </Link>
              <Link
                to={`/problems`}
                className="flex items-center gap-2 text-sm text-orange-600 hover:text-orange-800 mt-2"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                Link to Problem
              </Link>
            </div>
          )}
        </div>
      </div>

      {showEscalate && <EscalateModal ticket={ticket} onClose={() => setShowEscalate(false)} />}
      {showResolve && <ResolveModal ticket={ticket} onClose={() => setShowResolve(false)} />}
    </div>
  );
}
