// Alerts on stalled reconciliation, ambiguity, expiring claims, refunds, provider disagreement and
// outbox failure (FR-17, T-031). Alerts are deduplicated per condition and intent, prioritized by
// severity, value and age, escalated when they keep firing, and resolved when the condition clears.
// Alert delivery is fire-and-forget: a failure is counted and never touches economic state.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { bufToHex, withTenantTx } from "@passround/domain";
import { getActivePolicy } from "@passround/policy";
import { metrics } from "./telemetry.ts";

/** Operational signals that are not per-intent (M08 dashboards/alerts map). */
export interface OperationalSignals {
  /** ClaimVault.fundingPaused() as read by the reconciler's chain readers. */
  fundingPaused?: boolean;
  authFailureWindowSeconds?: number;
  authFailureThreshold?: number;
  exposureWarnRatio?: number;
  outboxLagSeconds?: number;
  reconciliationLagSeconds?: number;
}

export interface AlertThresholds {
  submittingSeconds: number;
  submittedSeconds: number;
  unknownSeconds: number;
  claimExpiringSeconds: number;
  refundablePendingSeconds: number;
  highValueMinor: bigint;
}

export const DEFAULT_THRESHOLDS: AlertThresholds = {
  submittingSeconds: 120,
  submittedSeconds: 300,
  unknownSeconds: 0,
  claimExpiringSeconds: 6 * 3600,
  refundablePendingSeconds: 24 * 3600,
  highValueMinor: 1_000_000_000n,
};

type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
const RANK: Record<Severity, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };
const BY_RANK: Severity[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];

interface Firing {
  condition: string;
  intentId: string | null;
  severity: Severity;
  valueMinor: bigint;
  ageSeconds: number;
  threshold: number;
}

function bump(s: Severity, by = 1): Severity {
  return BY_RANK[Math.min(3, RANK[s] + by)]!;
}

export async function evaluateAlerts(
  pool: pg.Pool,
  tenantId: string,
  t: AlertThresholds = DEFAULT_THRESHOLDS,
  nowUnix?: number,
  ops: OperationalSignals = {},
) {
  return withTenantTx(pool, tenantId, async (c) => {
    const now = nowUnix ?? Math.floor(Date.now() / 1000);
    const firing: Firing[] = [];
    const intents = await c.query<{
      intent_id: Buffer;
      state: string;
      amount_minor: string;
      updated_at: Date;
      expires_at_unix: string;
    }>(
      "SELECT intent_id, state, amount_minor, updated_at, expires_at_unix FROM payment_intents WHERE tenant_id = $1 AND state IN ('SUBMITTING','SUBMITTED','UNKNOWN','CLAIMABLE','REFUNDABLE')",
      [tenantId],
    );
    for (const r of intents.rows) {
      const age = now - Math.floor(r.updated_at.getTime() / 1000);
      const value = BigInt(r.amount_minor);
      const valueBump = value >= t.highValueMinor ? 1 : 0;
      const id = bufToHex(r.intent_id);
      if (r.state === "SUBMITTING" && age > t.submittingSeconds)
        firing.push({
          condition: "STALLED_SUBMITTING",
          intentId: id,
          severity: bump("HIGH", valueBump),
          valueMinor: value,
          ageSeconds: age,
          threshold: t.submittingSeconds,
        });
      if (r.state === "SUBMITTED" && age > t.submittedSeconds)
        firing.push({
          condition: "STALLED_SUBMITTED",
          intentId: id,
          severity: bump("MEDIUM", valueBump),
          valueMinor: value,
          ageSeconds: age,
          threshold: t.submittedSeconds,
        });
      if (r.state === "UNKNOWN" && age >= t.unknownSeconds)
        firing.push({
          condition: "UNKNOWN_OUTCOME",
          intentId: id,
          severity: bump("HIGH", valueBump),
          valueMinor: value,
          ageSeconds: age,
          threshold: Math.max(t.unknownSeconds, 600),
        });
      if (
        r.state === "CLAIMABLE" &&
        Number(r.expires_at_unix) - now < t.claimExpiringSeconds &&
        Number(r.expires_at_unix) > now
      ) {
        firing.push({
          condition: "CLAIM_EXPIRING",
          intentId: id,
          severity: bump("LOW", valueBump),
          valueMinor: value,
          ageSeconds: age,
          threshold: t.claimExpiringSeconds,
        });
      }
      if (r.state === "REFUNDABLE" && age > t.refundablePendingSeconds)
        firing.push({
          condition: "REFUND_PENDING",
          intentId: id,
          severity: "MEDIUM",
          valueMinor: value,
          ageSeconds: age,
          threshold: t.refundablePendingSeconds,
        });
    }
    const disagreements = await c.query<{ intent_id: Buffer; created_at: Date }>(
      "SELECT intent_id, created_at FROM reconciliation_cases WHERE tenant_id = $1 AND reason = 'PROVIDER_DISAGREEMENT' AND state <> 'RESOLVED'",
      [tenantId],
    );
    for (const r of disagreements.rows) {
      firing.push({
        condition: "PROVIDER_DISAGREEMENT",
        intentId: bufToHex(r.intent_id),
        severity: "HIGH",
        valueMinor: 0n,
        ageSeconds: now - Math.floor(r.created_at.getTime() / 1000),
        threshold: 300,
      });
    }
    const outbox = await c.query<{ intent_id: Buffer; state: string; created_at: Date }>(
      "SELECT intent_id, state, created_at FROM outbox_messages WHERE tenant_id = $1 AND (state = 'DEAD' OR (state IN ('FAILED','UNKNOWN') AND attempt_count >= 2))",
      [tenantId],
    );
    for (const r of outbox.rows) {
      firing.push({
        condition: "OUTBOX_FAILURE",
        intentId: bufToHex(r.intent_id),
        severity: r.state === "DEAD" ? "MEDIUM" : "LOW",
        valueMinor: 0n,
        ageSeconds: now - Math.floor(r.created_at.getTime() / 1000),
        threshold: 600,
      });
    }
    // ---------------------------------------------------------------- operational signals (M08)
    const win = ops.authFailureWindowSeconds ?? 900;
    const authFails = await c.query<{ n: number; oldest: Date | null }>(
      `SELECT count(*)::int AS n, min(created_at) AS oldest FROM operator_audit
       WHERE tenant_id = $1 AND result = 'DENIED' AND (action = 'LOGIN' OR action LIKE 'STEP_UP:%') AND created_at > to_timestamp($2)`,
      [tenantId, now - win],
    );
    if ((authFails.rows[0]?.n ?? 0) >= (ops.authFailureThreshold ?? 5)) {
      firing.push({
        condition: "AUTH_FAILURES",
        intentId: null,
        severity: "HIGH",
        valueMinor: 0n,
        ageSeconds: win,
        threshold: win,
      });
    }
    const roles = await c.query<{ n: number; oldest: Date | null }>(
      `SELECT count(*)::int AS n, min(created_at) AS oldest FROM operator_audit
       WHERE tenant_id = $1 AND action IN ('ROLE_CHANGED', 'OPERATOR_REMOVED', 'OPERATOR_ADDED') AND created_at > to_timestamp($2)`,
      [tenantId, now - 86_400],
    );
    if ((roles.rows[0]?.n ?? 0) > 0) {
      const age = now - Math.floor(roles.rows[0]!.oldest!.getTime() / 1000);
      firing.push({
        condition: "ROLE_CHANGE",
        intentId: null,
        severity: "MEDIUM",
        valueMinor: 0n,
        ageSeconds: age,
        threshold: 86_400,
      });
    }
    if (ops.fundingPaused) {
      firing.push({
        condition: "CONTRACT_FUNDING_PAUSED",
        intentId: null,
        severity: "HIGH",
        valueMinor: 0n,
        ageSeconds: 0,
        threshold: 0,
      });
    }
    const exposure = await c.query<{ total: string }>(
      "SELECT coalesce(sum(amount_minor),0)::text AS total FROM payment_intents WHERE tenant_id = $1 AND state IN ('AUTHORIZED','SUBMITTING','SUBMITTED','UNKNOWN','CLAIMABLE','RESERVED','RELEASABLE')",
      [tenantId],
    );
    try {
      const cap = BigInt((await getActivePolicy(c, tenantId)).body.limits.environmentExposureCapMinor);
      const open = BigInt(exposure.rows[0]!.total);
      const ratio = ops.exposureWarnRatio ?? 0.8;
      if (cap > 0n && open * 1000n >= cap * BigInt(Math.round(ratio * 1000))) {
        firing.push({
          condition: "EXPOSURE_NEAR_CAP",
          intentId: null,
          severity: open >= cap ? "CRITICAL" : "HIGH",
          valueMinor: open,
          ageSeconds: 0,
          threshold: 0,
        });
      }
    } catch {
      /* no active policy: approvals are already impossible */
    }
    const failedActions = await c.query<{ intent_id: Buffer; updated_at: Date }>(
      "SELECT intent_id, updated_at FROM economic_actions WHERE tenant_id = $1 AND state = 'REVERTED' AND updated_at > to_timestamp($2)",
      [tenantId, now - 86_400],
    );
    for (const r of failedActions.rows) {
      firing.push({
        condition: "ACTION_FAILED",
        intentId: bufToHex(r.intent_id),
        severity: "MEDIUM",
        valueMinor: 0n,
        ageSeconds: now - Math.floor(r.updated_at.getTime() / 1000),
        threshold: 0,
      });
    }
    const lag = await c.query<{ oldest: Date | null }>(
      "SELECT min(created_at) AS oldest FROM outbox_messages WHERE tenant_id = $1 AND state IN ('PENDING','IN_FLIGHT','FAILED','UNKNOWN')",
      [tenantId],
    );
    const lagAge = lag.rows[0]?.oldest ? now - Math.floor(lag.rows[0].oldest.getTime() / 1000) : 0;
    if (lagAge > (ops.outboxLagSeconds ?? 300)) {
      firing.push({
        condition: "OUTBOX_LAG",
        intentId: null,
        severity: "MEDIUM",
        valueMinor: 0n,
        ageSeconds: lagAge,
        threshold: ops.outboxLagSeconds ?? 300,
      });
    }
    const recon = await c.query<{ pending: number; last: Date | null }>(
      `SELECT (SELECT count(*)::int FROM payment_intents WHERE tenant_id = $1 AND state IN ('SUBMITTED','UNKNOWN')) AS pending,
              (SELECT max(observed_at) FROM chain_observations WHERE tenant_id = $1) AS last`,
      [tenantId],
    );
    const rr = recon.rows[0]!;
    const sinceObs = rr.last ? now - Math.floor(rr.last.getTime() / 1000) : Number.MAX_SAFE_INTEGER;
    if (rr.pending > 0 && sinceObs > (ops.reconciliationLagSeconds ?? 600)) {
      firing.push({
        condition: "RECONCILIATION_LAG",
        intentId: null,
        severity: "HIGH",
        valueMinor: 0n,
        ageSeconds: Math.min(sinceObs, 10 * 365 * 86_400),
        threshold: ops.reconciliationLagSeconds ?? 600,
      });
    }
    const keys = new Set<string>();
    for (const f of firing) {
      const key = `${f.condition}:${f.intentId ?? "-"}`;
      if (keys.has(key)) continue;
      keys.add(key);
      const ex = await c.query<{ alert_id: string; severity: Severity; escalations: number; state: string }>(
        "SELECT alert_id, severity, escalations, state FROM alerts WHERE tenant_id = $1 AND dedupe_key = $2 AND state <> 'RESOLVED'",
        [tenantId, key],
      );
      if (ex.rows[0]) {
        const a = ex.rows[0];
        const escalate = f.ageSeconds > 2 * (f.threshold || 1) * (a.escalations + 1);
        const sev = escalate
          ? bump(RANK[a.severity] >= RANK[f.severity] ? a.severity : f.severity)
          : RANK[a.severity] >= RANK[f.severity]
            ? a.severity
            : f.severity;
        await c.query(
          `UPDATE alerts SET last_seen = now(), age_seconds = $3, value_minor = $4, severity = $5, escalations = escalations + $6,
             state = CASE WHEN $6 = 1 THEN 'FIRING' ELSE state END
           WHERE tenant_id = $1 AND alert_id = $2`,
          [tenantId, a.alert_id, f.ageSeconds, f.valueMinor.toString(), sev, escalate ? 1 : 0],
        );
      } else {
        await c.query(
          `INSERT INTO alerts (tenant_id, alert_id, dedupe_key, condition, intent_id, severity, value_minor, age_seconds, state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'FIRING')`,
          [
            tenantId,
            randomUUID(),
            key,
            f.condition,
            f.intentId ? Buffer.from(f.intentId.slice(2), "hex") : null,
            f.severity,
            f.valueMinor.toString(),
            f.ageSeconds,
          ],
        );
        metrics.inc("alerts_fired_total", { condition: f.condition });
      }
    }
    const open = await c.query<{ alert_id: string; dedupe_key: string }>(
      "SELECT alert_id, dedupe_key FROM alerts WHERE tenant_id = $1 AND state <> 'RESOLVED'",
      [tenantId],
    );
    for (const a of open.rows) {
      if (!keys.has(a.dedupe_key)) {
        await c.query(
          "UPDATE alerts SET state = 'RESOLVED', resolved_at = now() WHERE tenant_id = $1 AND alert_id = $2",
          [tenantId, a.alert_id],
        );
      }
    }
    const list = await c.query(
      `SELECT alert_id, dedupe_key, condition, severity, value_minor, age_seconds, state, escalations FROM alerts
       WHERE tenant_id = $1 AND state <> 'RESOLVED'
       ORDER BY CASE severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, value_minor DESC, age_seconds DESC`,
      [tenantId],
    );
    return list.rows as {
      alert_id: string;
      dedupe_key: string;
      condition: string;
      severity: Severity;
      value_minor: string;
      age_seconds: string;
      state: string;
      escalations: number;
    }[];
  });
}

export async function acknowledgeAlert(pool: pg.Pool, tenantId: string, alertId: string, actor: string): Promise<void> {
  await withTenantTx(pool, tenantId, (c) =>
    c.query(
      "UPDATE alerts SET state = 'ACKNOWLEDGED', acknowledged_by = $3 WHERE tenant_id = $1 AND alert_id = $2 AND state = 'FIRING'",
      [tenantId, alertId, actor],
    ),
  );
}

export interface AlertNotifier {
  send(alert: { dedupe_key: string; severity: string; condition: string }): Promise<void>;
}

/** Delivers firing alerts; a failed delivery is counted and retried later, never altering money state. */
export async function notifyAlerts(
  pool: pg.Pool,
  tenantId: string,
  notifier: AlertNotifier,
): Promise<{ sent: number; failed: number }> {
  const firing = await withTenantTx(pool, tenantId, (c) =>
    c.query("SELECT alert_id, dedupe_key, severity, condition FROM alerts WHERE tenant_id = $1 AND state = 'FIRING'", [
      tenantId,
    ]),
  );
  let sent = 0;
  let failed = 0;
  for (const a of firing.rows) {
    try {
      await notifier.send(a);
      sent++;
    } catch {
      failed++;
      await withTenantTx(pool, tenantId, (c) =>
        c.query("UPDATE alerts SET notify_failures = notify_failures + 1 WHERE tenant_id = $1 AND alert_id = $2", [
          tenantId,
          a.alert_id,
        ]),
      );
    }
  }
  return { sent, failed };
}
