const { withTransaction } = require('../db/tx');
const { assertTransition, ticketStatusFor } = require('../services/dispatchState');
const { notifyMany } = require('../services/notifier');
const { onTicketResolved } = require('../services/scheduleManager');
const { buildStorageKey, writeBuffer, removeKey } = require('../services/attachmentStore');
const { validateCloseout, decodeSignature } = require('../utils/closeout');

const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * POST /api/tickets/:id/dispatch/closeout
 * Body: { work_performed, customer_name, root_cause?, recommendations?, follow_up_required?,
 *         follow_up_notes?, parts?: [{ part_name, part_number?, quantity, unit?, notes? }],
 *         signature?: 'data:image/png;base64,...' }
 */
const submitCloseout = async (req, res, next) => {
  try {
    const ticketId = Number(req.params.id);
    if (!Number.isInteger(ticketId) || ticketId <= 0) {
      return res.status(400).json({ error: 'Invalid ticket id' });
    }
    const userId = Number(req.user.userId);
    let newKey = null;

    const result = await withTransaction(async (client) => {
      const {
        rows: [dispatch],
      } = await client.query('SELECT * FROM ticket_dispatch WHERE ticket_id = $1 FOR UPDATE', [
        ticketId,
      ]);
      if (!dispatch) throw httpError(404, 'Dispatch not found');
      const {
        rows: [ticket],
      } = await client.query(
        `SELECT assigned_to_user_id, assignment_status, created_by_user_id
         FROM tickets WHERE id = $1 FOR UPDATE`,
        [ticketId]
      );
      if (!ticket) throw httpError(404, 'Ticket not found');

      const parsed = validateCloseout(req.body);
      if (!parsed.ok) throw httpError(400, parsed.error);
      const c = parsed.value;
      let sig = null;
      if (req.body.signature != null && req.body.signature !== '') {
        sig = decodeSignature(req.body.signature);
        if (!sig.ok) throw httpError(400, sig.error);
      }

      // Actor check precedes the idempotency short-circuit: a retry must not be a way past authorisation.
      if (ticket.assigned_to_user_id !== userId) {
        throw httpError(403, 'Only the assigned technician may submit the closeout');
      }
      // Retry of a request that already worked: must precede assertTransition (which would 409 it)
      if (dispatch.state === 'work_complete') return { body: dispatch };

      assertTransition(dispatch.state, 'work_complete', {
        assignmentStatus: ticket.assignment_status,
        isAssignedTechnician: true,
        isDispatcher: false,
      });

      await client.query('DELETE FROM dispatch_parts WHERE ticket_id = $1', [ticketId]);
      for (const p of c.parts) {
        await client.query(
          `INSERT INTO dispatch_parts (ticket_id, part_name, part_number, quantity, unit, notes)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [ticketId, p.part_name, p.part_number, p.quantity, p.unit, p.notes]
        );
      }

      let staleKeys = [];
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
           state = 'work_complete', work_complete_at = NOW(),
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
      await client.query(
        `UPDATE tickets SET status = $1, resolved_at = NOW(), resolution_notes = $2, updated_at = NOW()
         WHERE id = $3`,
        [ticketStatusFor('work_complete'), c.work_performed, ticketId]
      );
      return {
        body: updated,
        staleKeys,
        notify: [dispatch.dispatched_by_user_id, ticket.created_by_user_id],
      };
    }).catch(async (err) => {
      // Rolled back: the file written for this attempt has no row, so remove it.
      if (newKey) await removeKey(newKey).catch(() => {});
      throw err;
    });

    // After commit, never inside the transaction
    if (result.notify) {
      onTicketResolved(userId).catch(() => {});
      const who = [...new Set(result.notify.filter((id) => id && id !== userId))];
      await notifyMany(
        who,
        ticketId,
        'dispatch_work_complete',
        `Work is complete on ticket #${ticketId}`
      );
    }
    for (const key of result.staleKeys ?? []) await removeKey(key).catch(() => {});

    res.json(result.body);
  } catch (err) {
    next(err);
  }
};

module.exports = { submitCloseout };
