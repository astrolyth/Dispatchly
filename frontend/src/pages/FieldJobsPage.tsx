import { Link, useLoaderData } from 'react-router-dom';
import { PageHeader } from '../components/layout/Layout';
import { PriorityBadge, SlaBadge } from '../components/ui/Badge';
import { EmptyState } from '../components/ui/EmptyState';
import { SlaBar } from '../components/ui/SlaBar';
import type { DispatchJob } from '../types';

export async function fieldJobsLoader(): Promise<{ jobs: DispatchJob[] }> {
  const res = await fetch('/api/dispatch/mine', { credentials: 'include' });
  return { jobs: res.ok ? await res.json() : [] };
}

export const DISPATCH_LABEL: Partial<Record<string, string>> = {
  scheduled: 'Scheduled',
  en_route: 'En route',
  on_site: 'On site',
  work_complete: 'Work complete',
  closed: 'Closed',
  cancelled: 'Cancelled',
};

export default function FieldJobsPage() {
  const { jobs } = useLoaderData<typeof fieldJobsLoader>();

  return (
    <div>
      <PageHeader title="My Jobs" subtitle="Jobs dispatched to you" />
      <div className="p-4 space-y-3">
        {jobs.length === 0 ? (
          <EmptyState title="No jobs" description="Nothing is dispatched to you right now." />
        ) : (
          jobs.map((j) => (
            <Link
              key={j.id}
              to={`/field/${j.id}`}
              className="card block p-4 space-y-2 min-h-[44px] active:bg-gray-50"
            >
              <div className="flex items-center gap-2 flex-wrap">
                <PriorityBadge priority={j.priority} />
                <SlaBadge sla={j.sla} />
                <span className="text-xs font-medium text-gray-600 ml-auto">
                  {j.assignment_status === 'pending_acceptance'
                    ? 'Awaiting your acceptance'
                    : (DISPATCH_LABEL[j.dispatch_state ?? ''] ?? j.dispatch_state)}
                </span>
              </div>
              <p className="text-sm font-medium text-gray-900">
                #{j.id} {j.title}
              </p>
              <p className="text-xs text-gray-500">{j.location || 'No site recorded'}</p>
              <SlaBar sla={j.sla} />
            </Link>
          ))
        )}
      </div>
    </div>
  );
}
