import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { SignaturePad } from '../components/dispatch/SignaturePad';
import { PageHeader } from '../components/layout/Layout';

type Part = { part_name: string; part_number: string; quantity: string; unit: string };
type TextField = 'work_performed' | 'root_cause' | 'recommendations' | 'follow_up_notes' | 'customer_name';

const emptyPart = (): Part => ({ part_name: '', part_number: '', quantity: '1', unit: 'ea' });

export default function FieldCloseoutPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [form, setForm] = useState({
    work_performed: '',
    root_cause: '',
    recommendations: '',
    follow_up_required: false,
    follow_up_notes: '',
    customer_name: '',
  });
  const [parts, setParts] = useState<Part[]>([]);
  const [photos, setPhotos] = useState<number[]>([]); // uploaded attachment ids
  const [uploading, setUploading] = useState(false);
  const [signature, setSignature] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (k: TextField) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const setPart = (i: number, k: keyof Part, v: string) =>
    setParts((p) => p.map((x, j) => (j === i ? { ...x, [k]: v } : x)));

  const canSubmit =
    form.work_performed.trim() && form.customer_name.trim() && signature && !submitting;

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    setUploading(true);
    setError(null);
    for (const file of files) {
      const body = new FormData();
      body.append('file', file);
      try {
        const res = await fetch(`/api/tickets/${id}/dispatch/photos`, {
          method: 'POST',
          credentials: 'include',
          body,
        });
        const data: { id?: number; error?: string } = await res.json().catch(() => ({}));
        if (!res.ok || data.id === undefined) throw new Error(data.error || 'Photo upload failed');
        const photoId = data.id;
        setPhotos((p) => [...p, photoId]);
      } catch (err) {
        setError((err as Error).message);
        break;
      }
    }
    setUploading(false);
  }

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/tickets/${id}/dispatch/closeout`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          parts: parts
            .filter((p) => p.part_name.trim())
            .map((p) => ({ ...p, quantity: Number(p.quantity) })),
          signature,
        }),
      });
      const data: { error?: string } = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not submit');
      navigate(`/field/${id}`);
    } catch (err) {
      setError((err as Error).message || 'Could not submit — check your signal and try again');
      setSubmitting(false);
    }
  }

  return (
    <div>
      <PageHeader title={`Complete call #${id}`} />
      <form onSubmit={submit} className="p-4 space-y-4">
        <div className="card p-4 space-y-3">
          <label className="block text-sm font-semibold text-gray-700">
            Work performed *
            <textarea
              required
              rows={4}
              value={form.work_performed}
              onChange={set('work_performed')}
              className="input w-full mt-1 font-normal"
            />
          </label>
          <label className="block text-sm font-semibold text-gray-700">
            Root cause
            <textarea
              rows={2}
              value={form.root_cause}
              onChange={set('root_cause')}
              className="input w-full mt-1 font-normal"
            />
          </label>
          <label className="block text-sm font-semibold text-gray-700">
            Recommendations
            <textarea
              rows={2}
              value={form.recommendations}
              onChange={set('recommendations')}
              className="input w-full mt-1 font-normal"
            />
          </label>
          <label className="flex items-center gap-3 min-h-[44px] text-sm text-gray-700">
            <input
              type="checkbox"
              checked={form.follow_up_required}
              onChange={(e) => setForm((f) => ({ ...f, follow_up_required: e.target.checked }))}
              className="w-5 h-5 accent-blue-600"
            />
            Follow-up visit needed
          </label>
          {form.follow_up_required && (
            <textarea
              rows={2}
              placeholder="Follow-up notes"
              aria-label="Follow-up notes"
              value={form.follow_up_notes}
              onChange={set('follow_up_notes')}
              className="input w-full"
            />
          )}
        </div>

        <div className="card p-4 space-y-3">
          <h3 className="text-sm font-semibold text-gray-700">Parts used</h3>
          {parts.map((p, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id and are only added/removed by index
            <div key={i} className="space-y-2 border-b border-gray-100 pb-3">
              <input
                placeholder="Part name"
                aria-label="Part name"
                value={p.part_name}
                onChange={(e) => setPart(i, 'part_name', e.target.value)}
                className="input w-full min-h-[44px]"
              />
              <input
                placeholder="Part number (optional)"
                aria-label="Part number"
                value={p.part_number}
                onChange={(e) => setPart(i, 'part_number', e.target.value)}
                className="input w-full min-h-[44px]"
              />
              <div className="flex gap-2">
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  aria-label="Quantity"
                  value={p.quantity}
                  onChange={(e) => setPart(i, 'quantity', e.target.value)}
                  className="input w-1/2 min-h-[44px]"
                />
                <input
                  aria-label="Unit"
                  value={p.unit}
                  onChange={(e) => setPart(i, 'unit', e.target.value)}
                  className="input w-1/2 min-h-[44px]"
                />
              </div>
              <button
                type="button"
                onClick={() => setParts((x) => x.filter((_, j) => j !== i))}
                className="btn w-full min-h-[44px]"
              >
                Remove part
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setParts((x) => [...x, emptyPart()])}
            className="btn w-full min-h-[44px]"
          >
            Add part
          </button>
        </div>

        <div className="card p-4 space-y-3">
          <h3 className="text-sm font-semibold text-gray-700">Photos</h3>
          {photos.length > 0 && (
            <div className="grid grid-cols-3 gap-2">
              {photos.map((pid) => (
                <img
                  key={pid}
                  src={`/api/dispatch/attachments/${pid}`}
                  alt="Site"
                  className="w-full aspect-square object-cover rounded"
                />
              ))}
            </div>
          )}
          <label className="btn w-full min-h-[44px] flex items-center justify-center cursor-pointer">
            {uploading ? 'Uploading…' : 'Add photo'}
            <input
              type="file"
              accept="image/*"
              capture="environment"
              multiple
              disabled={uploading}
              onChange={upload}
              className="sr-only"
            />
          </label>
        </div>

        <div className="card p-4 space-y-3">
          <label className="block text-sm font-semibold text-gray-700">
            Customer name *
            <input
              required
              value={form.customer_name}
              onChange={set('customer_name')}
              className="input w-full min-h-[44px] mt-1 font-normal"
            />
          </label>
          <p className="text-sm font-semibold text-gray-700">Customer signature *</p>
          <SignaturePad onChange={setSignature} />
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          type="submit"
          disabled={!canSubmit || uploading}
          className="btn btn-primary w-full min-h-[56px] text-base"
        >
          {submitting ? 'Submitting…' : 'Submit completed call'}
        </button>
        <Link
          to={`/field/${id}`}
          className="btn w-full min-h-[44px] flex items-center justify-center"
        >
          Back to job
        </Link>
      </form>
    </div>
  );
}
