import { format, subDays } from 'date-fns';
import { Form, type LoaderFunctionArgs, useLoaderData } from 'react-router-dom';
import { RoleGate } from '../components/auth/RoleGate';
import { PageHeader } from '../components/layout/Layout';
import { EmptyState } from '../components/ui/EmptyState';
import { CAN_DISPATCH } from '../context/AuthContext';
import type { MileageReport } from '../types';

export async function mileageLoader({ request }: LoaderFunctionArgs): Promise<Partial<MileageReport> & { error?: string }> {
  const q = new URL(request.url).searchParams;
  const qs = new URLSearchParams();
  for (const k of ['from', 'to']) {
    const v = q.get(k);
    if (v) qs.set(k, v);
  }
  try {
    const res = await fetch(`/api/dispatch/mileage?${qs}`, { credentials: 'include' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { error: body.error || 'Could not load the mileage report' };
    return body;
  } catch {
    return { error: 'Could not load the mileage report' };
  }
}

// NUMERIC arrives as a string; sum with Number() or it concatenates
const n = (v: string | number | null | undefined) => Number(v ?? 0);
const fmt = (v: string | number | null | undefined) => n(v).toFixed(2);

export default function MileageReportPage() {
  const { from, to, technicians = [], error } = useLoaderData<typeof mileageLoader>();
  const today = format(new Date(), 'yyyy-MM-dd');

  return (
    <RoleGate
      roles={CAN_DISPATCH}
      fallback={<p className="p-6 text-sm text-gray-600">Dispatchers only.</p>}
    >
      <PageHeader title="Mileage" subtitle="Per-technician travel and inter-job distance" />
      <div className="p-4 sm:p-6 space-y-4">
        <Form method="get" className="card p-4 flex flex-wrap items-end gap-3">
          <label className="text-xs text-gray-600">
            From
            <input
              type="date"
              name="from"
              defaultValue={from ?? format(subDays(new Date(), 30), 'yyyy-MM-dd')}
              max={today}
              className="input block mt-1"
            />
          </label>
          <label className="text-xs text-gray-600">
            To
            <input
              type="date"
              name="to"
              defaultValue={to ?? today}
              max={today}
              className="input block mt-1"
            />
          </label>
          <button type="submit" className="btn btn-primary min-h-[44px]">
            Run report
          </button>
        </Form>

        {error && <p className="text-sm text-red-600">{error}</p>}
        {!error && technicians.length === 0 && (
          <EmptyState
            title="No mileage in this range"
            description="No completed visits were found."
          />
        )}
        {technicians.length > 0 && (
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500 border-b border-gray-100">
                  <th className="p-3">Technician</th>
                  <th className="p-3 text-right">Visits</th>
                  <th className="p-3 text-right">Travel km</th>
                  <th className="p-3 text-right">Inter-job km</th>
                  <th className="p-3 text-right">Total km</th>
                  <th className="p-3 text-right">Unverified</th>
                </tr>
              </thead>
              <tbody>
                {technicians.map((t) => {
                  const unverified = n(t.travel_km_unverified) + n(t.chain_km_unverified);
                  return (
                    <tr
                      key={t.technician_id ?? t.technician_name}
                      className="border-b border-gray-50"
                    >
                      <td className="p-3 font-medium text-gray-800">
                        {t.technician_name ?? `#${t.technician_id}`}
                      </td>
                      <td className="p-3 text-right">{t.visits}</td>
                      <td className="p-3 text-right">{fmt(t.travel_km)}</td>
                      <td className="p-3 text-right">{fmt(t.chain_km)}</td>
                      <td className="p-3 text-right font-semibold">
                        {fmt(n(t.travel_km) + n(t.chain_km))}
                      </td>
                      <td className="p-3 text-right">
                        {unverified > 0 || n(t.unverified_visits) > 0 ? (
                          <span className="text-amber-700 font-medium">
                            {fmt(unverified)} km
                            <span className="block text-xs font-normal">
                              {n(t.unverified_visits)} visit
                              {n(t.unverified_visits) === 1 ? '' : 's'} without GPS
                            </span>
                          </span>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </RoleGate>
  );
}
