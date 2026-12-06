import { useEffect, useRef } from 'react';
import {
  type ActionFunctionArgs,
  Link,
  type LoaderFunctionArgs,
  useFetcher,
  useLoaderData,
} from 'react-router-dom';
import { PageHeader } from '../components/layout/Layout';
import { PriorityBadge, SlaBadge } from '../components/ui/Badge';
import { SlaBar } from '../components/ui/SlaBar';
import type { ActionResult, Dispatch, TicketDetail } from '../types';
import { currentPosition } from '../utils/geo';
import { DISPATCH_LABEL } from './FieldJobsPage';

export async function fieldJobLoader({
  params,
}: LoaderFunctionArgs): Promise<{ ticket?: TicketDetail; dispatch?: Dispatch | null; error?: string }> {
  // No signal in a basement is the normal case here: an unhandled rejection would show the
  // technician React Router's error screen with no way back, so every failure becomes { error }.
  try {
    const [ticketRes, dispatchRes] = await Promise.all([
      fetch(`/api/tickets/${params.id}`, { credentials: 'include' }),
      fetch(`/api/tickets/${params.id}/dispatch`, { credentials: 'include' }),
    ]);
    if (!ticketRes.ok) return { error: 'Could not load this job' };
    return {
      ticket: await ticketRes.json(),
      dispatch: dispatchRes.ok ? await dispatchRes.json().catch(() => null) : null,
    };
  } catch {
    return { error: 'Could not load this job — check your signal and try again' };
  }
}

export async function fieldJobAction({ request, params }: ActionFunctionArgs): Promise<ActionResult> {
  const formData = await request.formData();
  const intent = formData.get('_intent');
  const post = async (path: string, body?: unknown): Promise<ActionResult> => {
    const res = await fetch(`/api/tickets/${params.id}/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result: { error?: string } = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, intent } : { error: result.error || 'Request failed', intent };
  };

  switch (intent) {
    case 'accept':
      return post('accept');
    case 'decline':
      return post('decline', { reason: formData.get('reason') });
    case 'en_route':
      return post('dispatch/en-route', await currentPosition());
    case 'on_site':
      return post('dispatch/on-site', await currentPosition());
    case 'close':
      return post('dispatch/close', await currentPosition());
    case 'add_note':
      return post('comments', { body: formData.get('body'), is_internal: true });
    case 'log_time':
      return post('time', {
        minutes: formData.get('minutes'),
        description: formData.get('description'),
      });
    default:
      return { error: 'Unknown action', intent };
  }
}

type PrimaryAction = { intent: string; label: string; to?: string };

// One primary action from both state machines; anything unexpected renders no action.
function primaryAction(assignmentStatus: string, state: string | undefined): PrimaryAction | null {
  switch (assignmentStatus) {
    case 'pending_acceptance':
      return { intent: 'accept', label: 'Accept' };
    case 'accepted':
      switch (state) {
        case 'scheduled':
          return { intent: 'en_route', label: 'Going on site' };
        case 'en_route':
          return { intent: 'on_site', label: "I'm on site" };
        case 'on_site':
          return { intent: 'closeout', label: 'Complete the call', to: 'closeout' };
        case 'work_complete':
          return { intent: 'close', label: 'Close call' };
        default:
          return null; // closed: nothing left to do
      }
    default:
      return null;
  }
}

// Postgres NUMERIC arrives as a string; null means not recorded, not zero.
const km = (v: string | null | undefined) => (v == null ? '—' : `${Number(v).toFixed(2)} km`);

export default function FieldJobPage() {
  const { ticket, dispatch, error: loadError } = useLoaderData<typeof fieldJobLoader>();
  const fetcher = useFetcher<typeof fieldJobAction>();
  const noteForm = useRef<HTMLFormElement>(null);
  const timeForm = useRef<HTMLFormElement>(null);
  // A note left in the box after it posted invites posting it twice.
  useEffect(() => {
    if (fetcher.state !== 'idle' || !fetcher.data?.ok) return;
    if (fetcher.data.intent === 'add_note') noteForm.current?.reset();
    if (fetcher.data.intent === 'log_time') timeForm.current?.reset();
  }, [fetcher.state, fetcher.data]);
  if (loadError || !ticket) {
    return (
      <div className="p-4 space-y-3">
        <p className="text-sm text-red-600">{loadError ?? 'Could not load this job'}</p>
        <Link to="/field" className="btn w-full min-h-[44px] flex items-center justify-center">
          Back to My Jobs
        </Link>
      </div>
    );
  }
  const busy = fetcher.state !== 'idle';
  const action = primaryAction(ticket.assignment_status, dispatch?.state);
  const traveling = !!dispatch && ['en_route', 'on_site'].includes(dispatch.state);
  const locationMissing = traveling && dispatch?.distance_verified === false;
  const error = fetcher.data?.error;

  return (
    <div>
      <PageHeader title={`#${ticket.id} ${ticket.title}`} subtitle={ticket.location ?? undefined} />
      <div className="p-4 space-y-4">
        <div className="card p-4 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <PriorityBadge priority={ticket.priority} />
            <SlaBadge sla={ticket.sla} />
            <span className="text-xs text-gray-600 ml-auto">
              {DISPATCH_LABEL[dispatch?.state ?? ''] ?? 'Not dispatched'}
            </span>
          </div>
          <SlaBar sla={ticket.sla} />
          <p className="text-sm text-gray-700">{ticket.description}</p>
          <p className="text-xs text-gray-500">
            {ticket.requester_name}
            {ticket.requester_email && ` · ${ticket.requester_email}`}
          </p>
        </div>

        {action && (
          <div className="space-y-2">
            {action.to ? (
              <Link
                to={action.to}
                className="btn btn-primary w-full min-h-[56px] text-base flex items-center justify-center"
              >
                {action.label}
              </Link>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => fetcher.submit({ _intent: action.intent }, { method: 'post' })}
                className="btn btn-primary w-full min-h-[56px] text-base"
              >
                {busy ? 'Working…' : action.label}
              </button>
            )}
            {action.intent === 'en_route' && (
              <p className="text-xs text-gray-500 text-center">
                Your phone will ask for your location to record travel distance. You can still
                continue if you decline.
              </p>
            )}
          </div>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}

        {dispatch?.state === 'closed' && (
          <div className="card p-4 space-y-1 text-sm text-gray-700">
            <p className="font-semibold text-green-700">Call completed and closed</p>
            {dispatch.customer_name && <p>Signed by {dispatch.customer_name}</p>}
            {dispatch.travel_km != null && <p>Travel: {km(dispatch.travel_km)}</p>}
          </div>
        )}

        {ticket.assignment_status === 'pending_acceptance' && (
          <fetcher.Form method="post" className="card p-4 space-y-2">
            <input type="hidden" name="_intent" value="decline" />
            <input
              name="reason"
              required
              placeholder="Reason for declining"
              className="input w-full min-h-[44px]"
            />
            <button type="submit" disabled={busy} className="btn w-full min-h-[44px]">
              Decline
            </button>
          </fetcher.Form>
        )}

        {traveling && dispatch && (
          <div className="card p-4 space-y-1 text-sm text-gray-700">
            <p>Travel: {km(dispatch.travel_km)}</p>
            {dispatch.chain_km != null && <p>From previous job: {km(dispatch.chain_km)}</p>}
            {locationMissing && (
              <p className="text-amber-700">
                Location was not recorded for this trip, so distance could not be verified.
              </p>
            )}
          </div>
        )}

        <fetcher.Form ref={noteForm} method="post" className="card p-4 space-y-2">
          <input type="hidden" name="_intent" value="add_note" />
          <h3 className="text-sm font-semibold text-gray-700">Notes</h3>
          {(ticket.comments ?? []).map((c) => (
            <p key={c.id} className="text-sm text-gray-600 border-l-2 border-gray-200 pl-2">
              {c.body}
            </p>
          ))}
          <textarea
            name="body"
            required
            rows={2}
            className="input w-full"
            placeholder="Add a note"
          />
          <button type="submit" disabled={busy} className="btn w-full min-h-[44px]">
            Add note
          </button>
        </fetcher.Form>

        <fetcher.Form ref={timeForm} method="post" className="card p-4 space-y-2">
          <input type="hidden" name="_intent" value="log_time" />
          <h3 className="text-sm font-semibold text-gray-700">Log time</h3>
          <input
            name="minutes"
            type="number"
            min="1"
            required
            placeholder="Minutes"
            className="input w-full min-h-[44px]"
          />
          <input
            name="description"
            placeholder="What did you do?"
            className="input w-full min-h-[44px]"
          />
          <button type="submit" disabled={busy} className="btn w-full min-h-[44px]">
            Log time
          </button>
        </fetcher.Form>
      </div>
    </div>
  );
}
