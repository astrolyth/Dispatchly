import { formatDistanceToNow } from 'date-fns';
import { useState } from 'react';
import { type ActionFunctionArgs, useFetcher, useLoaderData } from 'react-router-dom';
import { RoleGate } from '../components/auth/RoleGate';
import { PageHeader } from '../components/layout/Layout';
import { PriorityBadge, SlaBadge } from '../components/ui/Badge';
import { EmptyState } from '../components/ui/EmptyState';
import { SlaBar } from '../components/ui/SlaBar';
import { CAN_DISPATCH } from '../context/AuthContext';
import type { ActionResult, DispatchJob, FieldTechnician } from '../types';

export async function dispatchBoardLoader(): Promise<{ rows: DispatchJob[]; technicians: FieldTechnician[] }> {
  const [boardRes, rosterRes] = await Promise.all([
    fetch('/api/dispatch', { credentials: 'include' }),
    fetch('/api/dispatch/technicians', { credentials: 'include' }),
  ]);
  const rows = boardRes.ok ? await boardRes.json() : [];
  const technicians = rosterRes.ok ? await rosterRes.json() : [];
  return { rows, technicians };
}

export async function dispatchBoardAction({ request }: ActionFunctionArgs): Promise<ActionResult> {
  const formData = await request.formData();
  const intent = formData.get('_intent');
  const ticketId = formData.get('ticket_id');
  const post = async (path: string, body: unknown): Promise<ActionResult> => {
    const res = await fetch(`/api/tickets/${ticketId}/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result: { error?: string } = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, intent } : { error: result.error || 'Request failed', intent };
  };

  switch (intent) {
    case 'assign':
      return post('dispatch', { technician_user_id: Number(formData.get('technician_user_id')) });
    case 'flag_onsite':
      return post('dispatch', {});
    case 'cancel':
      return post('dispatch/cancel', {
        reason: formData.get('reason') || 'Cancelled by dispatcher',
      });
    default:
      return { error: 'Unknown action', intent };
  }
}

const DOT: Partial<Record<string, string>> = {
  available: 'bg-green-400',
  on_duty: 'bg-blue-400',
  on_call: 'bg-purple-500',
  busy: 'bg-amber-400',
};

const STATE_LABEL: Partial<Record<string, string>> = {
  scheduled: 'Scheduled',
  en_route: 'En route',
  on_site: 'On site',
  work_complete: 'Work complete',
  closed: 'Closed',
  cancelled: 'Cancelled',
};

const ASSIGN_LABEL: Partial<Record<string, string>> = {
  pending_acceptance: 'Pending Acceptance',
  accepted: 'Accepted',
  declined: 'Declined',
  unassigned: 'Unassigned',
};

// GET /api/dispatch/suggest/:ticketId — a user row, or null when nobody fits.
type Suggested = { id?: number; user_id?: number; name?: string } | null;

function QueueRow({ row, technicians }: { row: DispatchJob; technicians: FieldTechnician[] }) {
  const fetcher = useFetcher<typeof dispatchBoardAction>();
  // undefined = not asked yet, false = asked and nobody matched
  const [suggested, setSuggested] = useState<Suggested | false | undefined>(undefined);
  const [techId, setTechId] = useState('');
  const busy = fetcher.state !== 'idle';
  // 'closed' included: createDispatch 409s on it, so offering Assign is a trap. 'cancelled' is
  // deliberately left assignable — that is the revive path.
  const inField = ['en_route', 'on_site', 'work_complete', 'closed'].includes(row.dispatch_state ?? '');
  const error = fetcher.data?.error;

  const suggest = async () => {
    const res = await fetch(`/api/dispatch/suggest/${row.id}`, { credentials: 'include' });
    const data: { suggested: Suggested } = res.ok ? await res.json() : { suggested: null };
    setSuggested(data.suggested ?? false);
    if (data.suggested) setTechId(String(data.suggested.id ?? data.suggested.user_id ?? ''));
  };

  return (
    <div className="card p-4 space-y-3">
      <div className="flex items-start gap-2 flex-wrap">
        <PriorityBadge priority={row.priority} />
        <SlaBadge sla={row.sla} />
        <span className="text-xs text-gray-400 ml-auto">#{row.id}</span>
      </div>
      <div>
        <p className="text-sm font-medium text-gray-900">{row.title}</p>
        <p className="text-xs text-gray-500">{row.location || 'No site recorded'}</p>
      </div>
      <SlaBar sla={row.sla} />
      <p className="text-xs text-gray-600">
        {ASSIGN_LABEL[row.assignment_status] ?? row.assignment_status}
        {row.technician_name && ` · ${row.technician_name}`}
        {row.dispatch_state && ` · ${STATE_LABEL[row.dispatch_state] ?? row.dispatch_state}`}
      </p>

      {!inField && (
        <fetcher.Form method="post" className="flex gap-2 flex-wrap items-center">
          <input type="hidden" name="_intent" value="assign" />
          <input type="hidden" name="ticket_id" value={row.id} />
          <select
            name="technician_user_id"
            className="input text-sm flex-1 min-w-40"
            value={techId}
            onChange={(e) => setTechId(e.target.value)}
            required
          >
            <option value="">Select technician…</option>
            {technicians.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.current_status})
              </option>
            ))}
          </select>
          <button type="button" onClick={suggest} className="btn text-sm">
            Suggest
          </button>
          <button type="submit" disabled={busy || !techId} className="btn btn-primary text-sm">
            {busy ? 'Assigning…' : 'Assign'}
          </button>
        </fetcher.Form>
      )}
      {suggested === false && (
        <p className="text-xs text-gray-500">No available technician matches this ticket.</p>
      )}
      {suggested && (
        <p className="text-xs text-blue-700">Suggested: {suggested.name ?? `#${suggested.id}`}</p>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}

function TechnicianCard({ tech }: { tech: FieldTechnician }) {
  const seen =
    tech.last_lat != null && tech.last_lng != null && tech.last_seen_at
      ? `${Number(tech.last_lat).toFixed(4)}, ${Number(tech.last_lng).toFixed(4)} · ${formatDistanceToNow(new Date(tech.last_seen_at), { addSuffix: true })}`
      : 'No position recorded';
  return (
    <div className="card p-4">
      <div className="flex items-center gap-2.5">
        <span className={`w-2.5 h-2.5 rounded-full ${DOT[tech.current_status] ?? 'bg-gray-300'}`} />
        <p className="text-sm font-medium text-gray-900">{tech.name}</p>
        <span className="text-xs text-gray-400">{tech.current_status.replace('_', ' ')}</span>
        <span className="ml-auto text-sm font-bold text-gray-700">{tech.open_tickets}</span>
      </div>
      <p className="text-xs text-gray-600 mt-2">
        {tech.current_dispatch_state
          ? `${STATE_LABEL[tech.current_dispatch_state] ?? tech.current_dispatch_state} · #${tech.current_ticket_id}`
          : 'No active dispatch'}
      </p>
      <p className="text-xs text-gray-400 mt-0.5">{seen}</p>
    </div>
  );
}

function FlagForm() {
  const fetcher = useFetcher<typeof dispatchBoardAction>();
  return (
    <fetcher.Form method="post" className="flex items-center gap-2">
      <input type="hidden" name="_intent" value="flag_onsite" />
      <input
        name="ticket_id"
        type="number"
        min="1"
        required
        placeholder="Ticket #"
        aria-label="Ticket number"
        className="input text-sm w-28"
      />
      <button type="submit" disabled={fetcher.state !== 'idle'} className="btn text-sm">
        Flag for on-site
      </button>
      {fetcher.data?.error && <span className="text-xs text-red-600">{fetcher.data.error}</span>}
    </fetcher.Form>
  );
}

export default function DispatchBoardPage() {
  const { rows, technicians } = useLoaderData<typeof dispatchBoardLoader>();

  return (
    <RoleGate
      roles={CAN_DISPATCH}
      fallback={<p className="p-6 text-sm text-gray-500">This page is for dispatchers.</p>}
    >
      <div>
        <PageHeader
          title="Dispatch Board"
          subtitle="On-site tickets and field technicians"
          actions={<FlagForm />}
        />
        <div className="p-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-3">
            <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">Queue</h2>
            {rows.length === 0 ? (
              <EmptyState
                title="Nothing to dispatch"
                description="Flag a ticket as requiring an on-site visit to see it here."
              />
            ) : (
              rows.map((r) => <QueueRow key={r.id} row={r} technicians={technicians} />)
            )}
          </div>
          <div className="space-y-3">
            <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">
              Technicians
            </h2>
            {technicians.length === 0 ? (
              <EmptyState title="No technicians" description="No field-capable users found." />
            ) : (
              technicians.map((t) => <TechnicianCard key={t.id} tech={t} />)
            )}
          </div>
        </div>
      </div>
    </RoleGate>
  );
}
