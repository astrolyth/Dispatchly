import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { RequestHandler } from 'express';
import multer from 'multer';
import pool from '../db/pool.ts';
import { withTransaction } from '../db/tx.ts';
import { REQUESTER_ROLES } from '../config/constants.ts';
import { recordAudit } from '../services/audit.ts';
import {
  INLINE_TYPES,
  buildTicketFileKey,
  removeKey,
  resolvePath,
  safeDisplayName,
  writeBuffer,
} from '../services/attachmentStore.ts';
import { canViewTicket, formFlag } from '../utils/ticketAccess.ts';
import type { PoolClient } from 'pg';
import { authed, type Handler } from '../types.ts';
import { watchingUserIds } from './watcherController.ts';

const MAX_FILES = 5;
const maxBytes = () => (Number(process.env.MAX_UPLOAD_MB) || 10) * 1024 * 1024;
// Everything a client may see; storage_key stays server-side.
const PUBLIC_COLS = `id, ticket_id, comment_id, uploaded_by_user_id, uploaded_by_name, original_name,
  mime_type, size_bytes, is_internal, created_at`;

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

// Memory storage, like dispatch photos: bytes reach disk only through attachmentStore under a random key.
// shortcut: up to MAX_FILES × MAX_UPLOAD_MB held in memory per request; stream to disk if uploads get large or busy.
const upload: RequestHandler = (req, res, next) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes(), files: MAX_FILES } }).array(
    'files',
    MAX_FILES
  )(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      return next(httpError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400, `Upload rejected: ${err.message}`));
    }
    // busboy parse errors (malformed body) carry no status
    next(err.status ? err : httpError(400, `Upload rejected: ${err.message}`));
  });

export interface IncomingFile {
  name: string;
  mime: string;
  buffer: Buffer;
}

/**
 * Store files and insert their rows inside the caller's transaction. Keys written to disk are pushed to
 * `written` so the caller can remove them if the transaction rolls back.
 */
async function insertTicketFiles(
  client: PoolClient,
  o: {
    ticketId: number;
    files: IncomingFile[];
    uploader: { userId: number | null; name: string };
    internal: boolean;
    commentId: number | null;
    written: string[];
  }
) {
  const rows = [];
  for (const f of o.files) {
    const key = buildTicketFileKey(o.ticketId);
    await writeBuffer(key, f.buffer);
    o.written.push(key);
    const {
      rows: [row],
    } = await client.query(
      `INSERT INTO ticket_attachments
         (ticket_id, comment_id, uploaded_by_user_id, uploaded_by_name, original_name, storage_key,
          mime_type, size_bytes, is_internal)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${PUBLIC_COLS}`,
      [o.ticketId, o.commentId, o.uploader.userId, o.uploader.name, safeDisplayName(f.name),
        key, f.mime || 'application/octet-stream', f.buffer.length, o.internal]
    );
    rows.push(row);
  }
  await recordAudit(client, {
    entityType: 'ticket',
    entityId: o.ticketId,
    action: 'attachment_added',
    actor: o.uploader,
    changes: rows.map((r) => ({ field: 'attachment', old: null, new: r.original_name })),
  });
  return rows;
}

/** POST /api/tickets/:id/attachments (multipart: files[], is_internal?, comment_id?) */
const addAttachments: Handler = async (req, res, next) => {
  try {
    const files = (req.files ?? []) as Express.Multer.File[];
    if (files.length === 0) return res.status(400).json({ error: 'files is required' });
    if (files.some((f) => f.size === 0)) return res.status(400).json({ error: 'Empty files are not allowed' });

    const { userId, name, role } = authed(req);
    const ticketId = Number(req.params.id);
    const internal = !REQUESTER_ROLES.includes(role) && formFlag(req.body.is_internal);
    const commentId = req.body.comment_id ? Number(req.body.comment_id) : null;
    if (commentId !== null && !(Number.isInteger(commentId) && commentId > 0)) {
      return res.status(400).json({ error: 'Invalid comment_id' });
    }

    const written: string[] = [];
    const attachments = await withTransaction(async (client) => {
      if (commentId !== null) {
        const { rowCount } = await client.query('SELECT 1 FROM ticket_comments WHERE id = $1 AND ticket_id = $2', [
          commentId,
          ticketId,
        ]);
        if (!rowCount) throw httpError(400, 'comment_id is not a comment on this ticket');
      }
      return insertTicketFiles(client, {
        ticketId,
        files: files.map((f) => ({ name: f.originalname, mime: f.mimetype, buffer: f.buffer })),
        uploader: { userId, name },
        internal,
        commentId,
        written,
      });
    }).catch(async (err) => {
      // Rolled back: the files written for this attempt have no rows.
      for (const key of written) await removeKey(key).catch(() => {});
      throw err;
    });

    res.status(201).json({ attachments });
  } catch (err) {
    next(err);
  }
};

/** GET /api/tickets/:id/attachments (after requireTicketAccess) */
const listAttachments: Handler = async (req, res, next) => {
  try {
    const requester = REQUESTER_ROLES.includes(authed(req).role);
    const { rows } = await pool.query(
      `SELECT ${PUBLIC_COLS} FROM ticket_attachments
       WHERE ticket_id = $1 AND (NOT $2::boolean OR is_internal = FALSE)
       ORDER BY created_at, id`,
      [req.params.id, requester]
    );
    res.json({ attachments: rows });
  } catch (err) {
    next(err);
  }
};

// Row plus the ticket fields canViewTicket needs; null if missing or hidden from this user.
async function loadVisible(req: Parameters<Handler>[0], id: string) {
  const {
    rows: [a],
  } = await pool.query(
    `SELECT a.*, t.created_by_user_id, t.assigned_to_user_id
     FROM ticket_attachments a JOIN tickets t ON t.id = a.ticket_id WHERE a.id = $1`,
    [id]
  );
  if (!a) throw httpError(404, 'Attachment not found');
  if (!canViewTicket(authed(req), a) && !canViewTicket(authed(req), a, await watchingUserIds(a.ticket_id))) {
    throw httpError(403, 'Access denied');
  }
  // Internal files do not exist as far as requesters can tell.
  if (a.is_internal && REQUESTER_ROLES.includes(authed(req).role)) throw httpError(404, 'Attachment not found');
  return a;
}

// RFC 5987 encoding for filename*: encodeURIComponent leaves ' ( ) * unescaped.
const rfc5987 = (s: string) =>
  encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** GET /api/attachments/:id/download */
const downloadAttachment: Handler = async (req, res, next) => {
  try {
    const a = await loadVisible(req, req.params.id);
    const file = resolvePath(a.storage_key);
    const st = await fs.promises.stat(file).catch((err) => {
      throw err.code === 'ENOENT' ? httpError(404, 'File not found') : err;
    });
    // Only known image types render in the browser; everything else (HTML, SVG, PDF…) downloads.
    const inline = INLINE_TYPES.includes(a.mime_type);
    res.set({
      'Content-Type': inline ? a.mime_type : 'application/octet-stream',
      'Content-Length': String(st.size),
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${rfc5987(a.original_name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    });
    await pipeline(fs.createReadStream(file), res).catch((err) => {
      if (!res.headersSent) throw err;
    });
  } catch (err) {
    next(err);
  }
};

/** DELETE /api/attachments/:id — the uploader, or an admin/manager */
const deleteAttachment: Handler = async (req, res, next) => {
  try {
    const { userId, name, role } = authed(req);
    const a = await loadVisible(req, req.params.id);
    if (a.uploaded_by_user_id !== userId && !['admin', 'manager'].includes(role)) {
      return res.status(403).json({ error: 'Only the uploader or a manager can delete this file' });
    }
    await withTransaction(async (client) => {
      await client.query('DELETE FROM ticket_attachments WHERE id = $1', [a.id]);
      await recordAudit(client, {
        entityType: 'ticket',
        entityId: a.ticket_id,
        action: 'attachment_deleted',
        actor: { userId, name },
        changes: [{ field: 'attachment', old: a.original_name, new: null }],
      });
    });
    // After commit: a failed unlink leaves an orphan file, never a row pointing at nothing.
    await removeKey(a.storage_key).catch((err) => console.error('[attachments] unlink failed:', err.message));
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};

export { upload, addAttachments, listAttachments, downloadAttachment, deleteAttachment, insertTicketFiles, maxBytes, MAX_FILES };
