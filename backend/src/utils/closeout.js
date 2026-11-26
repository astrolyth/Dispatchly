const { SIGNATURE_MAX_BYTES } = require('../config/constants');

// Number(null) and Number('') are 0, so test presence before coercing (same rule as utils/coords).
const present = (v) => v !== undefined && v !== null && v !== '';
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const optText = (v) => text(v) || null;

const MAX_QTY = 99999999.99; // NUMERIC(10,2)

function validateParts(parts) {
  if (!present(parts)) return { ok: true, value: [] };
  if (!Array.isArray(parts)) return { ok: false, error: 'parts must be an array' };
  const out = [];
  for (const [i, p] of parts.entries()) {
    const name = text(p?.part_name);
    if (!name) return { ok: false, error: `parts[${i}].part_name is required` };
    const qty = present(p.quantity) ? Number(p.quantity) : Number.NaN;
    if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) {
      return { ok: false, error: `parts[${i}].quantity must be a positive number` };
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

function validateCloseout(body = {}) {
  const workPerformed = text(body.work_performed);
  if (!workPerformed) return { ok: false, error: 'work_performed is required' };
  const customerName = text(body.customer_name);
  if (!customerName) return { ok: false, error: 'customer_name is required' };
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

function decodeSignature(dataUrl) {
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
  return { ok: true, buffer, mime: 'image/png' };
}

// Identify a file by its leading bytes; the multipart mimetype is client-supplied and untrusted.
function sniffMime(buf) {
  const starts = (bytes, at = 0) => bytes.every((b, i) => buf[at + i] === b);
  const ascii = (s, at) =>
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

module.exports = { validateCloseout, decodeSignature, sniffMime };
