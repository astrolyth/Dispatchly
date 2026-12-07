import type { Body } from '../types.ts';
import { SIGNATURE_MAX_BYTES } from '../config/constants.ts';

// Number(null) and Number('') are 0, so test presence before coercing (same rule as utils/coords).
const present = (v: unknown) => v !== undefined && v !== null && v !== '';
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const optText = (v: unknown) => text(v) || null;

const MAX_QTY = 99999999.99; // NUMERIC(10,2)
const MIN_QTY = 0.01; // smaller rounds to 0.00 and trips CHECK (quantity > 0)
const MAX_PARTS = 50;
const MAX_TEXT = 5000;
const MAX_SHORT = 200;
const tooLong = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > max;

interface Part {
  part_name: string;
  part_number: string | null;
  quantity: number;
  unit: string;
  notes: string | null;
}
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function validateParts(parts: unknown): Result<Part[]> {
  if (!present(parts)) return { ok: true, value: [] };
  if (!Array.isArray(parts)) return { ok: false, error: 'parts must be an array' };
  if (parts.length > MAX_PARTS) return { ok: false, error: `at most ${MAX_PARTS} parts` };
  const out: Part[] = [];
  for (const [i, p] of parts.entries()) {
    const name = text(p?.part_name);
    if (!name) return { ok: false, error: `parts[${i}].part_name is required` };
    if ([p.part_name, p.part_number, p.unit].some((v) => tooLong(v, MAX_SHORT))) {
      return {
        ok: false,
        error: `parts[${i}] name, number and unit are limited to ${MAX_SHORT} characters`,
      };
    }
    if (tooLong(p.notes, MAX_TEXT)) return { ok: false, error: `parts[${i}].notes is too long` };
    const numeric = typeof p.quantity === 'number' || typeof p.quantity === 'string';
    const qty = numeric && present(p.quantity) ? Number(p.quantity) : Number.NaN;
    if (!Number.isFinite(qty) || qty < MIN_QTY || qty > MAX_QTY) {
      return { ok: false, error: `parts[${i}].quantity must be between ${MIN_QTY} and ${MAX_QTY}` };
    }
    out.push({
      part_name: name,
      part_number: optText(p.part_number),
      quantity: qty,
      unit: text(p.unit) || 'ea',
      notes: optText(p.notes),
    });
  }
  return { ok: true, value: out };
}

interface Closeout {
  work_performed: string;
  root_cause: string | null;
  recommendations: string | null;
  follow_up_required: boolean;
  follow_up_notes: string | null;
  customer_name: string;
  parts: Part[];
}

function validateCloseout(body: Body = {}): Result<Closeout> {
  const workPerformed = text(body.work_performed);
  if (!workPerformed) return { ok: false, error: 'work_performed is required' };
  const customerName = text(body.customer_name);
  if (!customerName) return { ok: false, error: 'customer_name is required' };
  if (tooLong(body.customer_name, MAX_SHORT))
    return { ok: false, error: 'customer_name is too long' };
  for (const f of ['work_performed', 'root_cause', 'recommendations', 'follow_up_notes']) {
    if (tooLong(body[f], MAX_TEXT)) return { ok: false, error: `${f} is too long` };
  }
  const parts = validateParts(body.parts);
  if (!parts.ok) return parts;
  return {
    ok: true,
    value: {
      work_performed: workPerformed,
      root_cause: optText(body.root_cause),
      recommendations: optText(body.recommendations),
      follow_up_required: body.follow_up_required === true || body.follow_up_required === 'true',
      follow_up_notes: optText(body.follow_up_notes),
      customer_name: customerName,
      parts: parts.value,
    },
  };
}

const PNG_PREFIX = 'data:image/png;base64,';

function decodeSignature(
  dataUrl: unknown
): { ok: true; buffer: Buffer; mime: string } | { ok: false; error: string } {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_PREFIX)) {
    return { ok: false, error: 'signature must be a PNG data URL' };
  }
  const b64 = dataUrl.slice(PNG_PREFIX.length);
  // Buffer.from silently truncates malformed base64, so insist the round trip reproduces the input.
  const buffer = Buffer.from(b64, 'base64');
  if (buffer.length === 0 || buffer.toString('base64') !== b64) {
    return { ok: false, error: 'signature is not valid base64' };
  }
  if (buffer.length > SIGNATURE_MAX_BYTES) return { ok: false, error: 'signature is too large' };
  if (sniffMime(buffer) !== 'image/png')
    return { ok: false, error: 'signature is not a PNG image' };
  return { ok: true, buffer, mime: 'image/png' };
}

// Identify a file by its leading bytes; the multipart mimetype is client-supplied and untrusted.
function sniffMime(buf: Buffer) {
  const starts = (bytes: number[], at = 0) => bytes.every((b, i) => buf[at + i] === b);
  const ascii = (s: string, at: number) =>
    starts(
      [...s].map((c) => c.charCodeAt(0)),
      at
    );
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (ascii('RIFF', 0) && ascii('WEBP', 8)) return 'image/webp';
  if (ascii('%PDF', 0)) return 'application/pdf';
  return null;
}

export { validateCloseout, decodeSignature, sniffMime };
