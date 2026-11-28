// Data minimization and lifecycle (NFR-08). Raw identifiers can be exported to their subject or
// crypto-shredded; financial evidence (digests, commitments, events) is retained and every
// lifecycle action is itself an append-only record. Nothing is deleted silently.
import type pg from "pg";
import { hexToBuf, withTenantTx } from "./db.ts";
import { readIdentity, subjectDigest, type IdentityKind } from "./identity.ts";
import { TERMINAL_STATES } from "./state-machine.ts";
import { TenantKeys, type KeyMaterial } from "./keys.ts";

export const RETENTION_POLICY = {
  /** Raw conversation and message identifiers: purge after this many days. */
  conversationAndMessageDays: 30,
  /** Delivery targets are kept while any intent can still change state, then purged with the above. */
  deliveryTargetDays: 30,
  /** Commitments, digests, intent events and chain evidence: retained for financial evidence obligations. */
  financialEvidence: "RETAINED",
} as const;

export async function exportSubject(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  kind: IdentityKind,
  raw: string,
  actor: string,
): Promise<{ kind: IdentityKind; values: string[] }> {
  const keys = new TenantKeys(material, tenantId);
  const digest = subjectDigest(keys, kind, raw);
  return withTenantTx(pool, tenantId, async (c) => {
    const r = await c.query<{ identity_id: string }>(
      "SELECT identity_id FROM encrypted_identities WHERE tenant_id = $1 AND kind = $2 AND subject_digest = $3",
      [tenantId, kind, hexToBuf(digest)],
    );
    const values: string[] = [];
    for (const row of r.rows) {
      const v = await readIdentity(c, keys, BigInt(row.identity_id));
      if (v !== null) values.push(v);
    }
    await c.query(
      "INSERT INTO lifecycle_events (tenant_id, action, subject_digest, detail, actor) VALUES ($1, 'ACCESS_EXPORT', $2, $3, $4)",
      [tenantId, hexToBuf(digest), JSON.stringify({ kind, count: values.length }), actor],
    );
    return { kind, values };
  });
}

/** Crypto-shreds a subject's raw identifier. Commitments and financial events remain. */
export async function revokeIdentity(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  kind: IdentityKind,
  raw: string,
  actor: string,
): Promise<number> {
  const keys = new TenantKeys(material, tenantId);
  const digest = subjectDigest(keys, kind, raw);
  return withTenantTx(pool, tenantId, async (c) => {
    const d = await c.query(
      "DELETE FROM encrypted_identities WHERE tenant_id = $1 AND kind = $2 AND subject_digest = $3",
      [tenantId, kind, hexToBuf(digest)],
    );
    await c.query(
      "INSERT INTO lifecycle_events (tenant_id, action, subject_digest, detail, actor) VALUES ($1, 'IDENTITY_REVOKED', $2, $3, $4)",
      [tenantId, hexToBuf(digest), JSON.stringify({ kind, removed: d.rowCount ?? 0 }), actor],
    );
    return d.rowCount ?? 0;
  });
}

/**
 * Purges raw conversation/message identifiers older than the retention window, and delivery targets (where
 * to reply) once nothing can still need them: no payment that can still change state or changed inside the
 * window, no message still waiting to be delivered, no open invitation and no recent chat event.
 */
export async function retentionPurge(pool: pg.Pool, tenantId: string, olderThan: Date, actor: string): Promise<number> {
  return withTenantTx(pool, tenantId, async (c) => {
    const d = await c.query(
      `DELETE FROM encrypted_identities
       WHERE tenant_id = $1 AND kind IN ('CONVERSATION', 'SOURCE_MESSAGE') AND created_at < $2`,
      [tenantId, olderThan],
    );
    const t = await c.query(
      `DELETE FROM encrypted_identities e
       WHERE e.tenant_id = $1 AND e.kind = 'DELIVERY_TARGET' AND e.created_at < $2
         AND NOT EXISTS (SELECT 1 FROM payment_intents p
                         WHERE p.tenant_id = e.tenant_id AND p.delivery_target_id = e.identity_id
                           AND (p.updated_at >= $2 OR NOT (p.state = ANY($3))))
         AND NOT EXISTS (SELECT 1 FROM outbox_messages o
                         WHERE o.tenant_id = e.tenant_id AND o.delivery_target_id = e.identity_id
                           AND o.state IN ('PENDING', 'IN_FLIGHT', 'FAILED', 'UNKNOWN'))
         AND NOT EXISTS (SELECT 1 FROM recipient_invitations r
                         WHERE r.tenant_id = e.tenant_id AND r.delivery_target_id = e.identity_id
                           AND (r.state IN ('OPEN', 'ACCEPTED') OR r.expires_at >= $2))
         AND NOT EXISTS (SELECT 1 FROM channel_events ce
                         WHERE ce.tenant_id = e.tenant_id AND ce.delivery_target_id = e.identity_id
                           AND ce.received_at >= $2)`,
      [tenantId, olderThan, [...TERMINAL_STATES]],
    );
    const removed = (d.rowCount ?? 0) + (t.rowCount ?? 0);
    await c.query(
      "INSERT INTO lifecycle_events (tenant_id, action, detail, actor) VALUES ($1, 'RETENTION_PURGE', $2, $3)",
      [
        tenantId,
        JSON.stringify({ olderThan: olderThan.toISOString(), removed, deliveryTargets: t.rowCount ?? 0 }),
        actor,
      ],
    );
    return removed;
  });
}
