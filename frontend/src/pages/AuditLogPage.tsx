import { format } from 'date-fns';
import { Form, Link, type LoaderFunctionArgs, useLoaderData } from 'react-router-dom';
import { PageHeader } from '../components/layout/Layout';
import type { AuditEvent } from '../types';

const FILTERS = ['entity_type', 'action', 'from', 'to'] as const;
const ACTIONS = [
  'created', 'updated', 'commented', 'escalated', 'approved', 'rejected',
  'login', 'login_failed', 'user_created', 'user_updated', 'user_deactivated',
];
const LIMIT = 50;

// ─── Loader: filters live in the URL, so a filtered view can be bookmarked ───

export async function auditLogLoader({ request }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const query = new URLSearchParams();
  for (const key of [...FILTERS, 'page']) {
    const v = url.searchParams.get(key);
    if (v) query.set(key, v);
  }
  query.set('limit', String(LIMIT));
  const res = await fetch(`/api/audit?${query}`, { credentials: 'include' });
  if (!res.ok) throw new Response('Failed to load audit log', { status: res.status });
  const data: { events: AuditEvent[]; total: number; page: number } = await res.json();
  return { ...data, filters: Object.fromEntries(FILTERS.map((k) => [k, url.searchParams.get(k) ?? ''])) };
}

const TH = 'px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider';
const TD = 'px-4 py-2.5 text-gray-700 align-top';

function Entity({ e }: { e: AuditEvent }) {
  if (e.entity_type === 'ticket' && e.entity_id) {
    return (
      <Link to={`/tickets/${e.entity_id}`} className="text-blue-600 hover:underline">
        Ticket #{e.entity_id}
      </Link>
    );
  }
  return <>{e.entity_id ? `${e.entity_type} #${e.entity_id}` : e.entity_type}</>;
}

export default function AuditLogPage() {
  const { events, total, page, filters } = useLoaderData<typeof auditLogLoader>();
  const pages = Math.max(1, Math.ceil(total / LIMIT));
  const pageLink = (p: number) => `?${new URLSearchParams({ ...filters, page: String(p) })}`;

  return (
    <div>
      <PageHeader title="Audit Log" subtitle={`${total} event${total === 1 ? '' : 's'}`} />

      <div className="p-8 space-y-4">
        <Form method="get" className="card p-4 flex flex-wrap items-end gap-3">
          <label className="text-xs text-gray-500">
            Entity
            <select name="entity_type" defaultValue={filters.entity_type} className="input mt-1 block">
              <option value="">All</option>
              <option value="ticket">Ticket</option>
              <option value="user">User</option>
            </select>
          </label>
          <label className="text-xs text-gray-500">
            Action
            <select name="action" defaultValue={filters.action} className="input mt-1 block">
              <option value="">All</option>
              {ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {a.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-gray-500">
            From
            <input type="date" name="from" defaultValue={filters.from} className="input mt-1 block" />
          </label>
          <label className="text-xs text-gray-500">
            To
            <input type="date" name="to" defaultValue={filters.to} className="input mt-1 block" />
          </label>
          <button type="submit" className="btn-primary">
            Filter
          </button>
          <Link to="?" className="btn-secondary">
            Clear
          </Link>
        </Form>

        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50">
                <th className={TH}>When</th>
                <th className={TH}>Who</th>
                <th className={TH}>Action</th>
                <th className={TH}>On</th>
                <th className={TH}>Change</th>
                <th className={TH}>IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {events.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-gray-400">
                    No events match these filters.
                  </td>
                </tr>
              )}
              {events.map((e) => (
                <tr key={e.id}>
                  <td className={`${TD} whitespace-nowrap text-gray-500`}>
                    {format(new Date(e.created_at), 'MMM d, yyyy HH:mm')}
                  </td>
                  <td className={TD}>{e.actor_name}</td>
                  <td className={TD}>{e.action.replaceAll('_', ' ')}</td>
                  <td className={TD}>
                    <Entity e={e} />
                  </td>
                  <td className={TD}>
                    {e.field && (
                      <>
                        <span className="text-gray-500">{e.field}</span>
                        {(e.old_value !== null || e.new_value !== null) && (
                          <>
                            : {e.old_value ?? '—'} → {e.new_value ?? '—'}
                          </>
                        )}
                      </>
                    )}
                  </td>
                  <td className={`${TD} text-gray-400`}>{e.ip ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {pages > 1 && (
          <div className="flex items-center justify-between text-sm text-gray-500">
            <span>
              Page {page} of {pages}
            </span>
            <div className="flex gap-2">
              {page > 1 && (
                <Link to={pageLink(page - 1)} className="btn-secondary">
                  Previous
                </Link>
              )}
              {page < pages && (
                <Link to={pageLink(page + 1)} className="btn-secondary">
                  Next
                </Link>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
