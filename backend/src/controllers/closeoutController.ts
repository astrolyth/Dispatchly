import type { RequestHandler } from 'express';
import { authed, type DispatchRow, type Handler } from '../types.ts';
import { withTransaction } from '../db/tx.ts';
import { assertTransition, ticketStatusFor } from '../services/dispatchState.ts';
import { notifyMany } from '../services/notifier.ts';
import { onTicketResolved } from '../services/scheduleManager.ts';
import { pipeline } from 'node:stream/promises';
import { buildStorageKey, writeBuffer, removeKey, resolvePath, extensionFor } from '../services/attachmentStore.ts';
import { validateCloseout, decodeSignature, sniffMime } from '../utils/closeout.ts';
import { validateStamp } from '../utils/coords.ts';
import { canViewTicket } from '../utils/ticketAccess.ts';
import { CAN_DISPATCH, UPLOAD_MAX_BYTES, UPLOAD_MAX_PHOTOS, REQUESTER_ROLES } from '../config/constants.ts';
import pool from '../db/pool.ts';
import fs from 'node:fs';
import multer from 'multer';

const CAPTION_MAX = 500;
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

/**
 * POST /api/tickets/:id/dispatch/closeout
 * Body: { work_performed, customer_name, root_cause?, recommendations?, follow_up_required?,
 *         follow_up_notes?, parts?: [{ part_name, part_number?, quantity, unit?, notes? }],
 *         signature?: 'data:image/png;base64,...' }
 */
const submitCloseout: Handler = async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      return res.status(400).json({ error: 'Invalid ticket id' });
    }
    const userId = Number(authed(req).userId);
    let newKey: string | null = null;

    const result = await withTransaction(async (client) => {
      const {
        rows: [dispatch],
      } = await client.query<DispatchRow>('SELECT * FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!dispatch) throw httpError(404, 'Dispatch not found');
      const {
        rows: [ticket],
      } = await client.query(
        `SELECT assigned_to_user_id, assignment_status, created_by_user_id, status, resolution_notes
         FROM tickets WHERE id = $1 FOR UPDATE`,
        [ticketId]
      );
      if (!ticket) throw httpError(404, 'Ticket not found');

      const parsed = validateCloseout(req.body);
      if (!parsed.ok) throw httpError(400, parsed.error);
      const c = parsed.value;
      let sig: { buffer: Buffer; mime: string } | null = null;
      if (req.body.signature != null && req.body.signature !== '') {
        const decoded = decodeSignature(req.body.signature);
        if (!decoded.ok) throw httpError(400, decoded.error);
        sig = decoded;
      }

      // Actor check comes before any state comparison: a retry must not be a way past authorisation.
      if (ticket.assigned_to_user_id !== userId) {
        throw httpError(403, 'Only the assigned technician may submit the closeout');
      }
      // A mid-visit reassignment must not let B sign off A's work.
      if (dispatch.en_route_at != null && Number(dispatch.technician_user_id) !== userId) {
        throw httpError(409, 'Another technician is on this visit; re-dispatch it first');
      }
      // A closeout stays editable until the call is closed: re-submitting rewrites it without a
      // transition, so a network retry is harmless and a correction actually lands.
      const isEdit = dispatch.state === 'work_complete';
      // Resolved is allowed on an edit (the first submit set it) but Closed is not: someone closed or
      // reopened the ticket independently, and an edit must not force its status back to Resolved.
      if (ticket.status === 'Closed' || (!isEdit && ticket.status === 'Resolved')) {
        throw httpError(409, `Ticket is ${ticket.status}`);
      }
      if (!isEdit) {
        assertTransition(dispatch.state, 'work_complete', {
          assignmentStatus: ticket.assignment_status,
          isAssignedTechnician: true,
          isDispatcher: false,
        });
      }

      await client.query('DELETE FROM dispatch_parts WHERE ticket_id = $1', [ticketId]);
      for (const p of c.parts) {
        await client.query(
          `INSERT INTO dispatch_parts (ticket_id, part_name, part_number, quantity, unit, notes)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [ticketId, p.part_name, p.part_number, p.quantity, p.unit, p.notes]
        );
      }

      let staleKeys: string[] = [];
      if (sig) {
        newKey = buildStorageKey(ticketId, sig.mime);
        await writeBuffer(newKey, sig.buffer);
        const { rows } = await client.query(
          `DELETE FROM dispatch_attachments WHERE ticket_id = $1 AND kind = 'signature'
           RETURNING storage_key`,
          [ticketId]
        );
        staleKeys = rows.map((r) => r.storage_key);
        await client.query(
          `INSERT INTO dispatch_attachments (ticket_id, kind, storage_key, mime, bytes, uploaded_by)
           VALUES ($1, 'signature', $2, $3, $4, $5)`,
          [ticketId, newKey, sig.mime, sig.buffer.length, userId]
        );
      }

      const {
        rows: [updated],
      } = await client.query(
        `UPDATE ticket_dispatch SET
           state = 'work_complete', work_complete_at = COALESCE(work_complete_at, NOW()),
           work_performed = $1, root_cause = $2, recommendations = $3,
           follow_up_required = $4, follow_up_notes = $5, customer_name = $6,
           closeout_by_user_id = $7,
           customer_signed_at = CASE WHEN $8::boolean THEN NOW() ELSE customer_signed_at END,
           updated_at = NOW()
         WHERE ticket_id = $9 RETURNING *`,
        [
          c.work_performed,
          c.root_cause,
          c.recommendations,
          c.follow_up_required,
          c.follow_up_notes,
          c.customer_name,
          userId,
          Boolean(sig),
          ticketId,
        ]
      );
      // Append to existing notes rather than replace them; on an edit, swap out our own earlier entry.
      let base = ticket.resolution_notes ?? '';
      if (isEdit && dispatch.work_performed && base.endsWith(dispatch.work_performed)) {
        base = base.slice(0, -dispatch.work_performed.length).trimEnd();
      }
      const notes = base ? `${base}\n\n${c.work_performed}` : c.work_performed;
      await client.query(
        `UPDATE tickets SET status = $1, resolved_at = COALESCE(resolved_at, NOW()),
           sla_paused_at = COALESCE(sla_paused_at, NOW()), -- Resolved stops the SLA clock (PAUSED_STATUSES)
           resolution_notes = $2, updated_at = NOW() WHERE id = $3`,
        [ticketStatusFor('work_complete'), notes, ticketId]
      );
      if (!isEdit) {
        await client.query(
          `UPDATE ticket_slas SET status = 'met', met_at = NOW()
           WHERE ticket_id = $1 AND status = 'active'`,
          [ticketId]
        );
      }
      return {
        body: updated,
        staleKeys,
        notify: isEdit ? null : [dispatch.dispatched_by_user_id, ticket.created_by_user_id],
      };
    }).catch(async (err) => {
      // Rolled back: the file written for this attempt has no row, so remove it.
      if (newKey) await removeKey(newKey).catch(() => {});
      throw err;
    });

    // After commit, never inside the transaction
    if (result.notify) {
      onTicketResolved(userId).catch(() => {});
      const who = [...new Set(result.notify.filter((id): id is number => id != null && id !== userId))];
      notifyMany(
        who,
        ticketId,
        'dispatch_work_complete',
        `Work is complete on ticket #${ticketId}`
      ).catch((err) => console.error('closeout notify failed', err.message));
    }
    for (const key of result.staleKeys ?? []) await removeKey(key).catch(() => {});

    res.json(result.body);
  } catch (err) {
    next(err);
  }
};

// Memory storage: bytes reach disk only via attachmentStore, never under a client-chosen name.
const uploadSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1 },
}).single('file');

const upload: RequestHandler = (req, res, next) =>
  uploadSingle(req, res, (err) => {
    if (!err) return next();
    // MulterError, plus busboy's own parse errors (malformed body, "Unexpected end of form") which carry no status
    if (err instanceof multer.MulterError || !err.status) {
      return next(httpError(400, `Upload rejected: ${err.message}`));
    }
    next(err);
  });

/**
 * POST /api/tickets/:id/dispatch/photos  (multipart: file, caption?)
 */
const uploadPhoto: Handler = async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      return res.status(400).json({ error: 'Invalid ticket id' });
    }
    const userId = Number(authed(req).userId);
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'file is required' });
    // Photos are images only; PDF stays in UPLOAD_MIME_ALLOWLIST for a future 'document' kind.
    if (!extensionFor(file.mimetype) || !file.mimetype.startsWith('image/')) {
      return res.status(400).json({ error: 'Unsupported file type' });
    }
    // The declared type is client-controlled; the bytes must agree with it.
    if (sniffMime(file.buffer) !== file.mimetype) {
      return res.status(400).json({ error: 'File content does not match its declared type' });
    }
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() || null : null;
    if (caption && caption.length > CAPTION_MAX) {
      return res.status(400).json({ error: `caption must be at most ${CAPTION_MAX} characters` });
    }
    let key: string | null = null;

    const row = await withTransaction(async (client) => {
      // Same lock clearVisitFiles' callers hold: a concurrent re-dispatch cannot orphan this file.
      const {
        rows: [dispatch],
      } = await client.query<DispatchRow>('SELECT * FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!dispatch) throw httpError(404, 'Dispatch not found');
      const {
        rows: [ticket],
      } = await client.query('SELECT assigned_to_user_id FROM tickets WHERE id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!ticket) throw httpError(404, 'Ticket not found');
      if (ticket.assigned_to_user_id !== userId) {
        throw httpError(403, 'Only the assigned technician may upload photos');
      }
      if (['closed', 'cancelled'].includes(dispatch.state)) {
        throw httpError(409, `Dispatch is ${dispatch.state}`);
      }
      const {
        rows: [{ n }],
      } = await client.query(
        `SELECT COUNT(*)::int AS n FROM dispatch_attachments WHERE ticket_id = $1 AND kind = 'photo'`,
        [ticketId]
      );
      if (n >= UPLOAD_MAX_PHOTOS) {
        throw httpError(400, `A call may have at most ${UPLOAD_MAX_PHOTOS} photos`);
      }
      key = buildStorageKey(ticketId, file.mimetype);
      await writeBuffer(key, file.buffer);
      const {
        rows: [inserted],
      } = await client.query(
        `INSERT INTO dispatch_attachments (ticket_id, kind, storage_key, mime, bytes, caption, uploaded_by)
         VALUES ($1, 'photo', $2, $3, $4, $5, $6)
         RETURNING id, ticket_id, kind, mime, bytes, caption, storage_key, created_at`,
        [ticketId, key, file.mimetype, file.size, caption, userId]
      );
      return inserted;
    }).catch(async (err) => {
      if (key) await removeKey(key).catch(() => {});
      throw err;
    });

    res.json(row);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/dispatch/attachments/:id
 */
const downloadAttachment: Handler = async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
    // Deliberate narrowing relative to general ticket visibility (canViewTicket): customer-premises
    // photos and signatures are more sensitive than ticket text, so only the assigned technician
    // (any field role) or a dispatcher may fetch them. Do not "fix" this back to canViewTicket alone.
    if (REQUESTER_ROLES.includes(authed(req).role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const {
      rows: [a],
    } = await pool.query(
      `SELECT a.storage_key, a.mime, t.created_by_user_id, t.assigned_to_user_id
       FROM dispatch_attachments a JOIN tickets t ON t.id = a.ticket_id WHERE a.id = $1`,
      [id]
    );
    if (!a) return res.status(404).json({ error: 'Attachment not found' });
    const isAssigned = a.assigned_to_user_id === Number(authed(req).userId);
    if (!(isAssigned || CAN_DISPATCH.includes(authed(req).role)) || !canViewTicket(authed(req), a)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const file = resolvePath(a.storage_key);
    // Length from the file itself, not the stored column, so the framing can never disagree.
    const st = await fs.promises.stat(file).catch((err) => {
      throw err.code === 'ENOENT' ? httpError(404, 'File not found') : err;
    });
    res.set({
      'Content-Type': a.mime,
      'Content-Length': st.size,
      // A PDF is served from this origin, so it must not run in the viewer: attachment + sandboxed CSP.
      'Content-Disposition': a.mime.startsWith('image/') ? 'inline' : 'attachment',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    // pipeline destroys the file stream if the client aborts, so the fd never leaks.
    await pipeline(fs.createReadStream(file), res).catch((err) => {
      if (!res.headersSent) throw err;
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/tickets/:id/dispatch/close  Body: { lat?, lng?, accuracy_m? }
 */
const closeCall: Handler = async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      return res.status(400).json({ error: 'Invalid ticket id' });
    }
    const userId = Number(authed(req).userId);

    const body = await withTransaction(async (client) => {
      const {
        rows: [dispatch],
      } = await client.query<DispatchRow>('SELECT * FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!dispatch) throw httpError(404, 'Dispatch not found');
      const {
        rows: [ticket],
      } = await client.query(
        `SELECT assigned_to_user_id, assignment_status FROM tickets WHERE id = $1 FOR UPDATE`,
        [ticketId]
      );
      if (!ticket) throw httpError(404, 'Ticket not found');

      // No lat/lng/source at all means "no position", same as an explicit source: 'unavailable'.
      const b = req.body ?? {};
      const noPosition = [b.lat, b.lng, b.source].every(
        (v) => v === undefined || v === null || v === ''
      );
      const stamp = validateStamp(noPosition ? { ...b, source: 'unavailable' } : b);
      if (!stamp.ok) throw httpError(400, stamp.error);
      const pos = stamp.value;

      if (ticket.assigned_to_user_id !== userId) {
        throw httpError(403, 'Only the assigned technician may close the call');
      }
      if (dispatch.state === 'closed') return dispatch;
      assertTransition(dispatch.state, 'close', {
        assignmentStatus: ticket.assignment_status,
        isAssignedTechnician: true,
        isDispatcher: false,
      });

      if (pos.source !== 'unavailable') {
        await client.query(
          `INSERT INTO dispatch_stamps
             (ticket_id, user_id, kind, lat, lng, accuracy_m, source, device_captured_at)
           VALUES ($1, $2, 'close', $3, $4, $5, $6, $7)
           ON CONFLICT (ticket_id, kind) DO NOTHING`,
          [ticketId, userId, pos.lat, pos.lng, pos.accuracy_m, pos.source, pos.device_captured_at]
        );
      }
      const {
        rows: [updated],
      } = await client.query(
        `UPDATE ticket_dispatch SET state = 'closed', closed_at = NOW(), updated_at = NOW()
         WHERE ticket_id = $1 RETURNING *`,
        [ticketId]
      );
      await client.query(
        `UPDATE tickets SET status = $1, closed_at = NOW(), updated_at = NOW() WHERE id = $2`,
        [ticketStatusFor('close'), ticketId]
      );
      return updated;
    });
    res.json(body);
  } catch (err) {
    next(err);
  }
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isoDay = (v: string) => {
  if (!DATE_RE.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? null : v;
};

/**
 * GET /api/dispatch/mileage?from=YYYY-MM-DD&to=YYYY-MM-DD&technician_id=
 * Per-technician mileage. Counts work_complete AND closed visits (both are "work done"),
 * never cancelled/scheduled/en_route/on_site. Technicians with no visits in range are absent.
 * Totals are summed in SQL; NUMERIC arrives as a string, so they are passed through as strings.
 * `verified_*` vs `unverified_*` splits on distance_verified, which is purely about GPS quality
 * (a refused or manually entered position anywhere in the visit): it says nothing about HOW the
 * kilometres were measured. Straight-line and road-distance km are summed together, and the report
 * shows no travel_method / chain_method breakdown.
 */
const getMileageReport: Handler = async (req, res, next) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const from = req.query.from === undefined ? monthAgo : isoDay(String(req.query.from));
    const to = req.query.to === undefined ? today : isoDay(String(req.query.to));
    if (!from || !to)
      return res.status(400).json({ error: 'from/to must be valid YYYY-MM-DD dates' });
    if (from > to) return res.status(400).json({ error: 'from must not be after to' });
    let techId = null;
    if (req.query.technician_id !== undefined) {
      techId = Number(req.query.technician_id);
      if (!Number.isInteger(techId) || techId <= 0) {
        return res.status(400).json({ error: 'Invalid technician_id' });
      }
    }
    // `to` is inclusive of the whole day; day boundaries are UTC.
    const { rows } = await pool.query(
      `SELECT d.technician_user_id AS technician_id,
              u.name AS technician_name,
              COUNT(*)::int AS visits,
              COALESCE(SUM(d.travel_km), 0)::text AS travel_km,
              COALESCE(SUM(d.chain_km), 0)::text AS chain_km,
              COALESCE(SUM(d.travel_km) FILTER (WHERE d.distance_verified), 0)::text AS travel_km_verified,
              COALESCE(SUM(d.travel_km) FILTER (WHERE NOT d.distance_verified), 0)::text AS travel_km_unverified,
              COALESCE(SUM(d.chain_km) FILTER (WHERE d.distance_verified), 0)::text AS chain_km_verified,
              COALESCE(SUM(d.chain_km) FILTER (WHERE NOT d.distance_verified), 0)::text AS chain_km_unverified,
              COUNT(*) FILTER (WHERE NOT d.distance_verified)::int AS unverified_visits
       FROM ticket_dispatch d
       JOIN users u ON u.id = d.technician_user_id
       WHERE d.state IN ('work_complete', 'closed')
         AND d.on_site_at >= $1::date
         AND d.on_site_at < ($2::date + 1)
         AND ($3::int IS NULL OR d.technician_user_id = $3)
       GROUP BY d.technician_user_id, u.name
       ORDER BY u.name`,
      [from, to, techId]
    );
    res.json({ from, to, technicians: rows });
  } catch (err) {
    next(err);
  }
};

export {
  submitCloseout,
  uploadPhoto,
  downloadAttachment,
  closeCall,
  getMileageReport,
  upload,
};
