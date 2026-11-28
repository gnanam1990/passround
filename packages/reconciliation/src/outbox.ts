// Transactional outbox delivery (FR-09, INV-09). Messages are projections of canonical intent state
// written in the same transaction as the state change. Delivery has its own retry loop, entirely
// separate from economic submission: a channel failure can never resubmit a payment (T-020).
import type pg from "pg";
import type { Hex } from "viem";
import {
  appendIntentEvidence,
  DomainError,
  getIntent,
  hexToBuf,
  projection,
  withTenantTx,
  type Channel,
} from "@passround/domain";
import { assertScope } from "@passround/policy";
import { openCase } from "./cases.ts";
import { metrics } from "./telemetry.ts";

export interface OutboxMessage {
  tenantId: string;
  outboxId: string;
  intentId: Hex;
  eventSequence: number;
  channel: Channel;
  adapterAccountId: string;
  deliveryTargetId: string | null;
  dedupeKey: string;
  kind: "STATUS" | "RESEND";
  payload: Record<string, unknown>;
  attempt: number;
}

export type DeliveryResult =
  | { result: "ACCEPTED" | "DELIVERED"; providerRef?: string }
  | { result: "FAILED"; error: string; retryable: boolean }
  | { result: "UNKNOWN"; error: string };

/** Implemented by channel adapters (M05 Telegram, M06 iMessage). Must use dedupeKey for provider idempotency. */
export interface ChannelSender {
  deliver(msg: OutboxMessage): Promise<DeliveryResult>;
}

export interface DispatcherOptions {
  maxAttempts?: number;
  baseBackoffSeconds?: number;
  leaseSeconds?: number;
}

export class OutboxDispatcher {
  constructor(
    readonly pool: pg.Pool,
    readonly senders: Partial<Record<Channel, ChannelSender>>,
    readonly opts: DispatcherOptions = {},
  ) {}

  /**
   * Claims due messages in per-intent order (a message waits while an earlier one for the same
   * intent and channel is not yet terminal), delivers them, and records each attempt append-only.
   */
  async dispatchDue(
    tenantId: string,
    limit = 50,
  ): Promise<{ delivered: number; failed: number; dead: number; unknown: number }> {
    const maxAttempts = this.opts.maxAttempts ?? 5;
    const claimed = await withTenantTx(this.pool, tenantId, async (c) => {
      const r = await c.query(
        `UPDATE outbox_messages m SET state = 'IN_FLIGHT', lease_expires_at = now() + make_interval(secs => $3)
         WHERE (m.tenant_id, m.outbox_id) IN (
           SELECT o.tenant_id, o.outbox_id FROM outbox_messages o
           WHERE o.tenant_id = $1 AND o.state IN ('PENDING','FAILED','UNKNOWN') AND o.next_attempt_at <= now()
             AND NOT EXISTS (
               SELECT 1 FROM outbox_messages e WHERE e.tenant_id = o.tenant_id AND e.intent_id = o.intent_id
                 AND e.channel = o.channel AND e.outbox_id < o.outbox_id AND e.state NOT IN ('ACCEPTED','DELIVERED','DEAD'))
           ORDER BY o.outbox_id FOR UPDATE SKIP LOCKED LIMIT $2)
         OR (m.tenant_id = $1 AND m.state = 'IN_FLIGHT' AND m.lease_expires_at < now())
         RETURNING m.*`,
        [tenantId, limit, this.opts.leaseSeconds ?? 30],
      );
      return r.rows;
    });
    const tally = { delivered: 0, failed: 0, dead: 0, unknown: 0 };
    for (const row of claimed.sort((a, b) => Number(a.outbox_id) - Number(b.outbox_id))) {
      const msg: OutboxMessage = {
        tenantId,
        outboxId: String(row.outbox_id),
        intentId: `0x${(row.intent_id as Buffer).toString("hex")}`,
        eventSequence: row.event_sequence,
        channel: row.channel,
        adapterAccountId: row.adapter_account_id,
        deliveryTargetId: row.delivery_target_id ? String(row.delivery_target_id) : null,
        dedupeKey: row.dedupe_key,
        kind: row.kind,
        payload: row.payload,
        attempt: row.attempt_count + 1,
      };
      const sender = this.senders[msg.channel];
      let res: DeliveryResult;
      try {
        res = sender
          ? await sender.deliver(msg)
          : { result: "FAILED", error: "no sender for channel", retryable: false };
      } catch (e) {
        res = { result: "UNKNOWN", error: (e as Error).message };
      }
      await withTenantTx(this.pool, tenantId, async (c) => {
        await c.query(
          "INSERT INTO outbox_attempts (tenant_id, outbox_id, attempt_no, result, provider_ref, error) VALUES ($1, $2, $3, $4, $5, $6)",
          [
            tenantId,
            msg.outboxId,
            msg.attempt,
            res.result,
            "providerRef" in res ? (res.providerRef ?? null) : null,
            "error" in res ? res.error : null,
          ],
        );
        let state: string = res.result;
        const exhausted = msg.attempt >= maxAttempts;
        if (res.result === "FAILED" && (!res.retryable || exhausted)) state = "DEAD";
        if (res.result === "UNKNOWN" && exhausted) state = "DEAD";
        const backoff = (this.opts.baseBackoffSeconds ?? 2) * 2 ** (msg.attempt - 1);
        await c.query(
          `UPDATE outbox_messages SET state = $3, attempt_count = $4, lease_expires_at = NULL, last_error = $5,
             next_attempt_at = now() + make_interval(secs => $6)
           WHERE tenant_id = $1 AND outbox_id = $2`,
          [tenantId, msg.outboxId, state, msg.attempt, "error" in res ? res.error : null, backoff],
        );
        if (state === "DEAD") {
          await openCase(c, tenantId, msg.intentId, "DELIVERY_UNCERTAIN", "MEDIUM", {
            outboxId: msg.outboxId,
            dedupeKey: msg.dedupeKey,
            lastResult: res.result,
            note: "channel delivery exhausted; canonical money state unchanged",
          });
        }
        if (state === "ACCEPTED" || state === "DELIVERED") tally.delivered++;
        else if (state === "DEAD") tally.dead++;
        else if (state === "UNKNOWN") tally.unknown++;
        else tally.failed++;
      });
      metrics.inc("outbox_delivery_total", { result: res.result, channel: msg.channel });
    }
    return tally;
  }
}

/**
 * Operator "resend receipt": a NEW outbox message carrying the current canonical state. It is
 * notification-only: it cannot change, retry or re-authorize any economic operation (T-020).
 */
export async function resendReceipt(
  pool: pg.Pool,
  tenantId: string,
  intentId: Hex,
  actor: { id: string; role: string; reason: string },
): Promise<{ outboxId: string; dedupeKey: string; scope: "notification only" }> {
  assertScope(actor.role, "receipt:resend");
  if (!actor.reason.trim()) throw new DomainError("INVALID_REQUEST", "a reason is required");
  return withTenantTx(pool, tenantId, async (c) => {
    const intent = await getIntent(c, tenantId, intentId, true);
    if (!intent) throw new DomainError("NOT_FOUND", "intent not found");
    const after = await appendIntentEvidence(c, tenantId, intentId, {
      eventType: "RECEIPT_RESEND_REQUESTED",
      actor: `${actor.role}:${actor.id}`,
      reasonCode: "NOTIFICATION_ONLY",
      payload: { scope: "notification only", reason: actor.reason },
    });
    const n = await c.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM outbox_messages WHERE tenant_id = $1 AND intent_id = $2 AND kind = 'RESEND'",
      [tenantId, hexToBuf(intentId)],
    );
    const dedupeKey = `${intentId}:${after.rowVersion}:${intent.channel}:resend:${Number(n.rows[0]!.n) + 1}`;
    const r = await c.query<{ outbox_id: string }>(
      `INSERT INTO outbox_messages (tenant_id, intent_id, event_sequence, channel, adapter_account_id, delivery_target_id, dedupe_key, payload, kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'RESEND') RETURNING outbox_id`,
      [
        tenantId,
        hexToBuf(intentId),
        after.rowVersion,
        intent.channel,
        intent.adapterAccountId,
        intent.deliveryTargetId?.toString() ?? null,
        dedupeKey,
        JSON.stringify({ ...projection(after, after.rowVersion), resend: true }),
      ],
    );
    return { outboxId: String(r.rows[0]!.outbox_id), dedupeKey, scope: "notification only" };
  });
}
