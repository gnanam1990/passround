// Reconciliation cases: evidence-backed exception records. Opening a case never changes money state.
import { randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { hexToBuf, type Tx } from "@passround/domain";

export type CaseReason =
  | "UNKNOWN_OUTCOME"
  | "PROVIDER_DISAGREEMENT"
  | "CHAIN_EVIDENCE_MISMATCH"
  | "STALLED_SUBMISSION"
  | "REVERTED"
  | "DELIVERY_UNCERTAIN"
  | "ACTION_UNKNOWN"
  | "REFUND_ELIGIBLE";

export type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

/** Opens (or refreshes the evidence of) the single open case per (intent, reason). */
export async function openCase(
  c: Tx,
  tenantId: string,
  intentId: Hex,
  reason: CaseReason,
  severity: Severity,
  evidence: Record<string, unknown>,
): Promise<string> {
  const existing = await c.query<{ case_id: string }>(
    "SELECT case_id FROM reconciliation_cases WHERE tenant_id = $1 AND intent_id = $2 AND reason = $3 AND state <> 'RESOLVED'",
    [tenantId, hexToBuf(intentId), reason],
  );
  if (existing.rows[0]) {
    await c.query(
      `UPDATE reconciliation_cases SET evidence = $3, updated_at = now(), resource_version = resource_version + 1
       WHERE tenant_id = $1 AND case_id = $2`,
      [tenantId, existing.rows[0].case_id, JSON.stringify(evidence)],
    );
    await appendCaseEvent(c, tenantId, existing.rows[0].case_id, "EVIDENCE_REFRESHED", "system:reconciler", null);
    return existing.rows[0].case_id;
  }
  const caseId = randomUUID();
  await c.query(
    `INSERT INTO reconciliation_cases (tenant_id, case_id, intent_id, reason, severity, state, evidence)
     VALUES ($1, $2, $3, $4, $5, 'OPEN', $6)`,
    [tenantId, caseId, hexToBuf(intentId), reason, severity, JSON.stringify(evidence)],
  );
  await appendCaseEvent(c, tenantId, caseId, "OPENED", "system:reconciler", reason);
  return caseId;
}

export async function resolveCases(
  c: Tx,
  tenantId: string,
  intentId: Hex,
  note: string,
  reasons?: CaseReason[],
): Promise<number> {
  const r = await c.query<{ case_id: string }>(
    `UPDATE reconciliation_cases SET state = 'RESOLVED', resolved_at = now(), updated_at = now(), resource_version = resource_version + 1
     WHERE tenant_id = $1 AND intent_id = $2 AND state <> 'RESOLVED' AND ($3::text[] IS NULL OR reason = ANY($3))
     RETURNING case_id`,
    [tenantId, hexToBuf(intentId), reasons ?? null],
  );
  for (const row of r.rows) await appendCaseEvent(c, tenantId, row.case_id, "RESOLVED", "system:reconciler", note);
  return r.rowCount ?? 0;
}

export async function appendCaseEvent(
  c: Tx,
  tenantId: string,
  caseId: string,
  action: string,
  actor: string,
  note: string | null,
) {
  await c.query(
    `INSERT INTO case_events (tenant_id, case_id, seq, action, actor, note)
     VALUES ($1, $2, (SELECT coalesce(max(seq), 0) + 1 FROM case_events WHERE tenant_id = $1 AND case_id = $2), $3, $4, $5)`,
    [tenantId, caseId, action, actor, note],
  );
}

export async function openCases(c: Tx, tenantId: string, intentId: Hex) {
  const r = await c.query(
    "SELECT case_id, reason, severity, state FROM reconciliation_cases WHERE tenant_id = $1 AND intent_id = $2 AND state <> 'RESOLVED' ORDER BY created_at",
    [tenantId, hexToBuf(intentId)],
  );
  return r.rows as { case_id: string; reason: CaseReason; severity: Severity; state: string }[];
}
