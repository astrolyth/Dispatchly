// Audit trail: ticket field history and admin/security events share one table (audit_events).

export interface FieldChange {
  field: string;
  old: string | null;
  new: string | null;
}

// A pg Pool or a transaction's PoolClient; write inside the caller's transaction when there is one.
type Db = { query: (sql: string, values: unknown[]) => Promise<unknown> };

const asText = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/** Fields whose value differs between before and after, values as text (null stays null). */
function diffFields(before: object, after: object, fields: string[]) {
  // Any row object; fields are read by name.
  const [b, a] = [before as Record<string, unknown>, after as Record<string, unknown>];
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const [o, n] = [asText(b[field]), asText(a[field])];
    if (o !== n) changes.push({ field, old: o, new: n });
  }
  return changes;
}

/** One row per change, or one row with a null field when there are no changes. One INSERT. */
async function recordAudit(
  db: Db,
  e: {
    entityType: string;
    entityId: number | null;
    action: string;
    actor: { userId?: number | null; name: string };
    ip?: string | null;
    changes?: FieldChange[];
  }
) {
  const rows: (FieldChange | null)[] = e.changes?.length ? e.changes : [null];
  const values: unknown[] = [];
  const tuples = rows.map((c) => {
    const base = values.length;
    values.push(
      e.entityType,
      e.entityId,
      e.action,
      c?.field ?? null,
      c?.old ?? null,
      c?.new ?? null,
      e.actor.userId ?? null,
      e.actor.name,
      e.ip ?? null
    );
    return `(${Array.from({ length: 9 }, (_, i) => `$${base + i + 1}`).join(',')})`;
  });
  await db.query(
    `INSERT INTO audit_events
       (entity_type, entity_id, action, field, old_value, new_value, actor_user_id, actor_name, ip)
     VALUES ${tuples.join(', ')}`,
    values
  );
}

export { diffFields, recordAudit };
