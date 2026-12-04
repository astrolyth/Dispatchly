import { formatDistanceToNow } from 'date-fns';
import { useEffect, useState } from 'react';
import {
  type ActionFunctionArgs,
  Link,
  type LoaderFunctionArgs,
  useFetcher,
  useLoaderData,
  useNavigate,
  useSearchParams,
} from 'react-router-dom';
import { PageHeader } from '../components/layout/Layout';
import { PriorityBadge, SlaBadge, StatusBadge, TypeBadge } from '../components/ui/Badge';
import { EmptyState } from '../components/ui/EmptyState';
import { SlaBar } from '../components/ui/SlaBar';
import { REQUESTER_ROLES, useCurrentUser } from '../context/AuthContext';
import type { ApiError, SavedView, TicketList, User } from '../types';

const STATUSES = ['New', 'In Progress', 'Pending Customer', 'On Hold', 'Escalated', 'Resolved', 'Closed'];
const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
const TYPES = ['Incident', 'Service Request'];
const CATEGORIES = ['Network', 'Clinical Application', 'Hardware', 'Software', 'Account Access'];
const SORTS = [
  ['created_desc', 'Newest'],
  ['created_asc', 'Oldest'],
  ['updated_desc', 'Recently updated'],
  ['priority', 'Priority'],
];
// The URL keys a saved view stores (same as the API's TICKET_VIEW_KEYS); page is never saved.
const VIEW_KEYS = ['status', 'priority', 'type', 'category', 'search', 'assigned', 'created_from', 'created_to', 'sort'];

// ─── Loader ──────────────────────────────────────────────────────────────────

export async function ticketsLoader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const [res, viewsRes, staffRes] = await Promise.all([
    fetch(`/api/tickets?${url.searchParams}`, { credentials: 'include' }),
    fetch('/api/views', { credentials: 'include' }),
    fetch('/api/users/staff', { credentials: 'include' }), // 403 for requesters: no assign menu
  ]);
  // A bad filter in the URL (e.g. a malformed date) shows its message instead of an error page.
  if (res.status === 400) {
    const body: ApiError = await res.json();
    return { list: null, error: body.error ?? 'Invalid filter', views: [] as SavedView[], staff: [] as User[] };
  }
  if (!res.ok) throw new Response('Failed to load tickets', { status: res.status });
  const list: TicketList = await res.json();
  const views: SavedView[] = viewsRes.ok ? (await viewsRes.json()).views : [];
  const staff: User[] = staffRes.ok ? await staffRes.json() : [];
  return { list, error: null as string | null, views, staff };
}

// ─── Action — saved views and bulk changes ───────────────────────────────────

export async function ticketsAction({ request }: ActionFunctionArgs) {
  const form = await request.formData();
  const intent = form.get('_intent');
  const send = (url: string, method: string, body?: unknown) =>
    fetch(url, {
      method,
      credentials: 'include',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  if (intent === 'save_view') {
    const res = await send('/api/views', 'POST', {
      name: form.get('name'),
      filters: Object.fromEntries(new URLSearchParams(String(form.get('query') ?? ''))),
      is_shared: form.get('is_shared') === 'true',
    });
    const body: ApiError = await res.json();
    return res.ok ? { ok: true, intent } : { error: body.error, intent };
  }
  if (intent === 'delete_view') {
    const res = await send(`/api/views/${form.get('id')}`, 'DELETE');
    const body: ApiError = await res.json();
    return res.ok ? { ok: true, intent } : { error: body.error, intent };
  }
  if (intent === 'bulk') {
    const field = String(form.get('field'));
    const raw = String(form.get('value') ?? '');
    const value = field === 'assigned_to_user_id' ? (raw ? Number(raw) : null) : raw;
    const res = await send('/api/tickets/bulk', 'POST', {
      ticket_ids: JSON.parse(String(form.get('ids'))),
      changes: { [field]: value },
    });
    const body: { updated?: number[]; skipped?: { id: number; reason: string }[]; error?: string } = await res.json();
    if (!res.ok) return { error: body.error, intent };
    const skipped = body.skipped ?? [];
    const detail = skipped.length ? ` (${skipped.map((s) => `#${s.id}: ${s.reason}`).join('; ')})` : '';
    return { ok: true, intent, message: `Updated ${body.updated?.length ?? 0}, skipped ${skipped.length}${detail}` };
  }
  return { error: 'Unknown action', intent };
}

// ─── Saved views bar ─────────────────────────────────────────────────────────

function ViewsBar({ views, canShare }: { views: SavedView[]; canShare: boolean }) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const user = useCurrentUser();
  const saver = useFetcher<typeof ticketsAction>();
  const remover = useFetcher<typeof ticketsAction>();
  const [saving, setSaving] = useState(false);

  const query = new URLSearchParams([...searchParams].filter(([k]) => VIEW_KEYS.includes(k))).toString();
  const current = views.find((v) => new URLSearchParams(v.filters).toString() === query);

  useEffect(() => {
    if (saver.state === 'idle' && saver.data?.ok) setSaving(false);
  }, [saver.state, saver.data]);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        className="input w-auto"
        aria-label="Saved views"
        value={current?.id ?? ''}
        onChange={(e) => {
          const v = views.find((x) => String(x.id) === e.target.value);
          navigate(v ? `/tickets?${new URLSearchParams(v.filters)}` : '/tickets');
        }}
      >
        <option value="">Saved views…</option>
        {views.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
            {v.is_shared ? ' (shared)' : ''}
          </option>
        ))}
      </select>
      {current && (current.user_id === user?.userId || (current.is_shared && user?.role === 'admin')) && (
        <remover.Form method="post">
          <input type="hidden" name="_intent" value="delete_view" />
          <input type="hidden" name="id" value={current.id} />
          <button type="submit" className="btn-ghost text-xs">
            Delete view
          </button>
        </remover.Form>
      )}
      {!saving ? (
        query &&
        !current && (
          <button type="button" className="btn-ghost text-xs" onClick={() => setSaving(true)}>
            Save view
          </button>
        )
      ) : (
        <saver.Form method="post" className="flex items-center gap-2">
          <input type="hidden" name="_intent" value="save_view" />
          <input type="hidden" name="query" value={query} />
          <input name="name" required maxLength={60} placeholder="View name" className="input w-40 py-1.5" aria-label="View name" />
          {canShare && (
            <label className="flex items-center gap-1 text-xs text-gray-500">
              <input type="checkbox" name="is_shared" value="true" /> Share with team
            </label>
          )}
          <button type="submit" className="btn-secondary" disabled={saver.state !== 'idle'}>
            Save
          </button>
          <button type="button" className="btn-ghost text-xs" onClick={() => setSaving(false)}>
            Cancel
          </button>
        </saver.Form>
      )}
      {(saver.data?.error || remover.data?.error) && (
        <span className="text-xs text-red-600">{saver.data?.error ?? remover.data?.error}</span>
      )}
    </div>
  );
}

// ─── Bulk action bar ─────────────────────────────────────────────────────────

// Reports the outcome through onResult: the bar unmounts once the reloaded list clears the selection.
function BulkBar({ ids, staff, canAssign, onResult }: { ids: number[]; staff: User[]; canAssign: boolean; onResult: (msg: string) => void }) {
  const fetcher = useFetcher<typeof ticketsAction>();

  // biome-ignore lint/correctness/useExhaustiveDependencies: report once per completed submission
  useEffect(() => {
    if (fetcher.state !== 'idle' || !fetcher.data) return;
    onResult(fetcher.data.error ?? ('message' in fetcher.data ? (fetcher.data.message ?? '') : ''));
  }, [fetcher.state, fetcher.data]);

  const apply = (field: string, value: string) =>
    fetcher.submit({ _intent: 'bulk', ids: JSON.stringify(ids), field, value }, { method: 'post' });

  const menu = (label: string, field: string, opts: [string, string][]) => (
    <select
      className="input w-auto py-1.5"
      aria-label={label}
      value=""
      disabled={ids.length === 0 || fetcher.state !== 'idle'}
      onChange={(e) => e.target.value !== '' && apply(field, e.target.value === '__none' ? '' : e.target.value)}
    >
      <option value="">{label}…</option>
      {opts.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );

  return (
    <div className="sticky top-0 z-10 px-8 py-2 bg-blue-50 border-b border-blue-100 flex flex-wrap items-center gap-3 text-sm">
      <span className="text-blue-800 font-medium">{ids.length} selected</span>
      {menu('Set status', 'status', STATUSES.map((s) => [s, s]))}
      {menu('Set priority', 'priority', PRIORITIES.map((p) => [p, p]))}
      {canAssign && menu('Assign', 'assigned_to_user_id', [['__none', 'Unassigned'], ...staff.map((u): [string, string] => [String(u.id), u.name])])}
    </div>
  );
}

// ─── Page ────────────────────────────────────────────────────────────────────

export function TicketsPage() {
  const { list: data, error, views, staff } = useLoaderData<typeof ticketsLoader>();
  const [searchParams, setSearchParams] = useSearchParams();
  const user = useCurrentUser();
  const isRequester = !!user && REQUESTER_ROLES.includes(user.role);
  const canManage = user?.role === 'admin' || user?.role === 'manager';
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkResult, setBulkResult] = useState<string | null>(null);

  // A new page of results starts with nothing selected.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on each load, keyed by the loader data
  useEffect(() => setSelected(new Set()), [data]);

  const getParam = (key: string) => searchParams.get(key) ?? '';

  const setFilter = (key: string, value: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (value) next.set(key, value);
      else next.delete(key);
      next.delete('page'); // reset to page 1 on filter change
      return next;
    });
  };

  const setPage = (n: number) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('page', String(n));
      return next;
    });
  };

  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const pageIds = data?.tickets.map((t) => t.id) ?? [];
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));

  const clearAll = () => setSearchParams({});
  const hasFilters = [...searchParams.keys()].some((k) => k !== 'page');
  const currentPage = parseInt(getParam('page') || '1', 10);

  return (
    <div>
      <PageHeader
        title="Tickets"
        subtitle={data ? `${data.total} ticket${data.total !== 1 ? 's' : ''}` : ''}
        actions={
          <Link to="/tickets/new" className="btn btn-primary">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
            </svg>
            {isRequester ? 'Submit Ticket' : 'New Ticket'}
          </Link>
        }
      />

      {/* Filter bar */}
      <div className="px-8 py-4 bg-white border-b border-gray-200 space-y-3">
        <div className="flex flex-wrap gap-3 items-center">
          <input
            type="search"
            placeholder="Search tickets or #123"
            aria-label="Search tickets"
            value={getParam('search')}
            onChange={(e) => setFilter('search', e.target.value)}
            className="input w-56"
          />
          {[
            { key: 'status', label: 'Status', opts: STATUSES },
            { key: 'priority', label: 'Priority', opts: PRIORITIES },
            { key: 'type', label: 'Type', opts: TYPES },
            { key: 'category', label: 'Category', opts: CATEGORIES },
          ].map(({ key, label, opts }) => (
            <select
              key={key}
              value={getParam(key)}
              onChange={(e) => setFilter(key, e.target.value)}
              className="input w-auto"
              aria-label={label}
            >
              <option value="">All {label}s</option>
              {opts.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          ))}
          {!isRequester && (
            <select
              value={getParam('assigned')}
              onChange={(e) => setFilter('assigned', e.target.value)}
              className="input w-auto"
              aria-label="Assignee"
            >
              <option value="">Anyone</option>
              <option value="me">Assigned to me</option>
              <option value="unassigned">Unassigned</option>
            </select>
          )}
          <label className="flex items-center gap-1 text-xs text-gray-500">
            From
            <input type="date" value={getParam('created_from')} onChange={(e) => setFilter('created_from', e.target.value)} className="input w-auto py-1.5" />
          </label>
          <label className="flex items-center gap-1 text-xs text-gray-500">
            To
            <input type="date" value={getParam('created_to')} onChange={(e) => setFilter('created_to', e.target.value)} className="input w-auto py-1.5" />
          </label>
          <select
            value={getParam('sort')}
            onChange={(e) => setFilter('sort', e.target.value)}
            className="input w-auto"
            aria-label="Sort"
            disabled={!!getParam('search') && !/^#?\d+$/.test(getParam('search'))}
            title="Text searches are sorted by relevance"
          >
            {SORTS.map(([v, l]) => (
              <option key={v} value={v === 'created_desc' ? '' : v}>
                {l}
              </option>
            ))}
          </select>
          {hasFilters && (
            <button type="button" onClick={clearAll} className="btn-ghost text-xs">
              Clear filters
            </button>
          )}
        </div>
        <ViewsBar views={views} canShare={canManage} />
      </div>

      {!isRequester && selected.size > 0 && (
        <BulkBar ids={[...selected]} staff={staff} canAssign={canManage} onResult={setBulkResult} />
      )}
      {bulkResult && (
        <div className="px-8 py-2 bg-gray-50 border-b border-gray-200 flex items-center gap-3 text-sm text-gray-700" role="status">
          {bulkResult}
          <button type="button" className="btn-ghost text-xs" onClick={() => setBulkResult(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="p-8">
        {error ? (
          <p className="text-sm text-red-600">{error}</p>
        ) : !data || data.tickets.length === 0 ? (
          <EmptyState
            icon="🎫"
            title="No tickets found"
            description="Try adjusting your filters or create a new ticket."
            action={
              <Link to="/tickets/new" className="btn-primary">
                New Ticket
              </Link>
            }
          />
        ) : (
          <>
            {!isRequester && (
              <label className="flex items-center gap-2 text-xs text-gray-500 mb-2 px-1">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(pageIds))}
                />
                Select all on this page
              </label>
            )}
            <div className="card divide-y divide-gray-50">
              {data.tickets.map((ticket) => (
                <div key={ticket.id} className="flex items-start hover:bg-gray-50 transition-colors">
                  {!isRequester && (
                    <input
                      type="checkbox"
                      className="mt-5 ml-4"
                      aria-label={`Select ticket #${ticket.id}`}
                      checked={selected.has(ticket.id)}
                      onChange={() => toggle(ticket.id)}
                    />
                  )}
                  <Link to={`/tickets/${ticket.id}`} className="flex flex-1 items-start gap-4 px-5 py-4 group min-w-0">
                    <div className="pt-0.5">
                      <PriorityBadge priority={ticket.priority} />
                    </div>

                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-gray-900 group-hover:text-blue-600 transition-colors">
                          #{ticket.id} — {ticket.title}
                        </span>
                        <TypeBadge type={ticket.type} />
                      </div>
                      <div className="flex items-center gap-3 text-xs text-gray-500 flex-wrap">
                        <span>{ticket.requester_name}</span>
                        {ticket.department && (
                          <>
                            <span>·</span>
                            <span>{ticket.department}</span>
                          </>
                        )}
                        {ticket.category && (
                          <>
                            <span>·</span>
                            <span>{ticket.category}</span>
                          </>
                        )}
                        <span>·</span>
                        <span>{formatDistanceToNow(new Date(ticket.created_at), { addSuffix: true })}</span>
                      </div>
                      <SlaBar sla={ticket.sla} />
                    </div>

                    <div className="flex flex-col items-end gap-2 pt-0.5 shrink-0">
                      <StatusBadge status={ticket.status} />
                      <SlaBadge sla={ticket.sla} />
                    </div>
                  </Link>
                </div>
              ))}
            </div>

            {data.totalPages > 1 && (
              <div className="flex justify-center items-center gap-3 mt-6">
                <button type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)} className="btn-secondary">
                  Previous
                </button>
                <span className="text-sm text-gray-500">
                  Page {data.page} of {data.totalPages}
                </span>
                <button
                  type="button"
                  disabled={currentPage === data.totalPages}
                  onClick={() => setPage(currentPage + 1)}
                  className="btn-secondary"
                >
                  Next
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
