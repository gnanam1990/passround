// Fenced, single-shot submission of the byte-identical authorized UserOperation (FR-07, INV-01, INV-06).
// SUBMITTING and the attempt are committed BEFORE the relay call. A timeout or lost response becomes
// UNKNOWN; only a definite pre-broadcast rejection becomes FAILED. Nothing here ever builds new
// calldata or creates a second attempt.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Hex } from "viem";
import { RelayRejectedError, type PackedUserOperation } from "@passround/chain";
import {
  DomainError,
  getIntent,
  hexToBuf,
  transitionIntent,
  withTenantTx,
  type IntentRecord,
  type Tx,
} from "@passround/domain";
import { providerErrorSummary } from "@passround/domain";
import { checkMappingFreshness, loadAuthorizedEnvelope, type ApprovalDeps } from "@passround/policy";
import { openCase } from "./cases.ts";
import { metrics } from "./telemetry.ts";

export interface Relay {
  relay(op: PackedUserOperation): Promise<{ userOpHash: Hex; txHash: Hex }>;
}

export class SimulatedCrash extends Error {
  constructor(point: string) {
    super(`simulated process crash at ${point}`);
  }
}

export interface SubmitterDeps {
  approval: ApprovalDeps;
  relay: Relay;
  workerId?: string;
  leaseSeconds?: number;
  /** Fault seams for deterministic crash tests; never set in production wiring. */
  faults?: { beforeClaimCommit?: () => void; afterClaimCommit?: () => void; afterBroadcast?: () => void };
}

export type SubmitResult =
  | { kind: "SUBMITTED"; intent: IntentRecord; txHash: Hex }
  | { kind: "UNKNOWN"; intent: IntentRecord }
  | { kind: "FAILED"; intent: IntentRecord }
  | { kind: "EXISTING"; intent: IntentRecord }
  | { kind: "REJECTED"; intent: IntentRecord; reason: string };

const ECONOMIC_OPEN = ["SUBMITTING", "SUBMITTED", "UNKNOWN"];

/**
 * INV-06: while any intent for the same semantic payment has an ambiguous or in-flight outcome, no
 * other revision (new digest, new idempotency key, any operator) may start an economic attempt.
 */
export async function assertNoAmbiguousSibling(c: Tx, intent: IntentRecord): Promise<void> {
  const r = await c.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM payment_intents
     WHERE tenant_id = $1 AND semantic_fingerprint = $2 AND intent_id <> $3 AND state = ANY($4)`,
    [intent.tenantId, hexToBuf(intent.semanticFingerprint), hexToBuf(intent.intentId), ECONOMIC_OPEN],
  );
  if (Number(r.rows[0]!.n) > 0) {
    throw new DomainError(
      "AMBIGUOUS_EXTERNAL_STATE",
      "a prior attempt for this payment is unresolved; reconcile before any new attempt",
    );
  }
}

export async function submitIntent(deps: SubmitterDeps, tenantId: string, intentId: Hex): Promise<SubmitResult> {
  const workerId = deps.workerId ?? `submitter-${randomUUID().slice(0, 8)}`;
  const lease = deps.leaseSeconds ?? 60;
  const claim = await withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const intent = await getIntent(c, tenantId, intentId, true);
    if (!intent) throw new DomainError("NOT_FOUND", "intent not found");
    if (intent.state !== "AUTHORIZED") return { kind: "EXISTING" as const, intent };
    const nowUnix = BigInt(Math.floor((deps.approval.now?.() ?? new Date()).getTime() / 1000));
    if (nowUnix >= intent.terms.expiresAt) {
      const i = await transitionIntent(c, tenantId, intentId, {
        to: "EXPIRED",
        eventType: "AUTHORIZATION_EXPIRED",
        actor: "system:submitter",
      });
      return { kind: "REJECTED" as const, intent: i, reason: "EXPIRED" };
    }
    const freshness = await checkMappingFreshness(c, deps.approval, intent);
    if (!freshness.fresh) {
      const i = await transitionIntent(c, tenantId, intentId, {
        to: "REJECTED",
        eventType: "APPROVAL_INVALIDATED",
        actor: "system:submitter",
        reasonCode: "APPROVAL_SNAPSHOT_STALE",
        payload: { freshness },
      });
      return { kind: "REJECTED" as const, intent: i, reason: "APPROVAL_SNAPSHOT_STALE" };
    }
    await assertNoAmbiguousSibling(c, intent);
    const { op, userOpHash } = await loadAuthorizedEnvelope(c, tenantId, intentId);
    if (userOpHash !== intent.signedUserOperationHash)
      throw new DomainError("CHAIN_EVIDENCE_MISMATCH", "stored envelope does not match approval");
    const fromBlock = await deps.approval.readers[0]!.client.getBlockNumber();
    await c.query(
      `INSERT INTO submission_attempts (tenant_id, intent_id, submission_generation, fencing_token, worker_id, user_operation_hash,
         result_class, lease_expires_at, evidence)
       VALUES ($1, $2, 1, 1, $3, $4, 'IN_FLIGHT', now() + make_interval(secs => $5), $6)`,
      [
        tenantId,
        hexToBuf(intentId),
        workerId,
        hexToBuf(userOpHash),
        lease,
        JSON.stringify({ fromBlock: fromBlock.toString() }),
      ],
    );
    await transitionIntent(c, tenantId, intentId, {
      to: "SUBMITTING",
      eventType: "SUBMISSION_STARTED",
      actor: workerId,
      payload: { userOpHash, fromBlock: fromBlock.toString() },
    });
    deps.faults?.beforeClaimCommit?.(); // a crash here rolls the whole claim back
    return { kind: "CLAIMED" as const, intent, op, userOpHash };
  });
  if (claim.kind !== "CLAIMED") return claim;
  deps.faults?.afterClaimCommit?.();

  let outcome:
    | { kind: "SUBMITTED"; txHash: Hex }
    | { kind: "UNKNOWN"; error: string; txHash: Hex | null }
    | { kind: "FAILED"; error: string };
  try {
    const r = await deps.relay.relay(claim.op); // byte-identical envelope, never rebuilt
    outcome = { kind: "SUBMITTED", txHash: r.txHash };
    deps.faults?.afterBroadcast?.();
  } catch (e) {
    if (e instanceof SimulatedCrash) throw e;
    outcome =
      e instanceof RelayRejectedError
        ? { kind: "FAILED", error: providerErrorSummary(e) }
        : // A hash computed before sending (RelayTimeoutError.txHash) lets reconciliation read the receipt directly.
          { kind: "UNKNOWN", error: providerErrorSummary(e), txHash: (e as { txHash?: Hex | null }).txHash ?? null };
  }
  metrics.inc(`submission_${outcome.kind.toLowerCase()}_total`);

  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    // Fence: only the holder of the IN_FLIGHT attempt with an unexpired lease records the relay result.
    const u = await c.query(
      `UPDATE submission_attempts SET result_class = $3, tx_hash = $4, lease_expires_at = NULL, updated_at = now(),
         evidence = evidence || $5::jsonb
       WHERE tenant_id = $1 AND intent_id = $2 AND result_class = 'IN_FLIGHT' AND worker_id = $6 AND lease_expires_at > now()`,
      [
        tenantId,
        hexToBuf(intentId),
        outcome.kind === "SUBMITTED" ? "SUBMITTED" : outcome.kind === "FAILED" ? "DEFINITE_FAILURE" : "UNKNOWN",
        outcome.kind !== "FAILED" && outcome.txHash ? hexToBuf(outcome.txHash) : null,
        JSON.stringify(
          outcome.kind === "SUBMITTED"
            ? { txHash: outcome.txHash }
            : outcome.kind === "UNKNOWN"
              ? { error: outcome.error, txHash: outcome.txHash }
              : { error: outcome.error },
        ),
        workerId,
      ],
    );
    const current = (await getIntent(c, tenantId, intentId, true))!;
    if (u.rowCount !== 1 || current.state !== "SUBMITTING") return { kind: "EXISTING" as const, intent: current };
    if (outcome.kind === "SUBMITTED") {
      const i = await transitionIntent(c, tenantId, intentId, {
        to: "SUBMITTED",
        eventType: "SUBMISSION_ACCEPTED",
        actor: workerId,
        payload: { txHash: outcome.txHash, note: "accepted by bundler; settlement not established" },
      });
      return { kind: "SUBMITTED" as const, intent: i, txHash: outcome.txHash };
    }
    if (outcome.kind === "FAILED") {
      const i = await transitionIntent(c, tenantId, intentId, {
        to: "FAILED",
        eventType: "SUBMISSION_REJECTED",
        actor: workerId,
        reasonCode: "NOT_BROADCAST",
        payload: { error: outcome.error },
      });
      return { kind: "FAILED" as const, intent: i };
    }
    const i = await transitionIntent(c, tenantId, intentId, {
      to: "UNKNOWN",
      eventType: "SUBMISSION_AMBIGUOUS",
      actor: workerId,
      reasonCode: "AMBIGUOUS_EXTERNAL_STATE",
      payload: { error: outcome.error, txHash: outcome.txHash },
    });
    await openCase(c, tenantId, intentId, "UNKNOWN_OUTCOME", "HIGH", {
      cause: "relay response lost",
      error: outcome.error,
    });
    return { kind: "UNKNOWN" as const, intent: i };
  });
}

/** A submitter that died holding the lease may or may not have broadcast: SUBMITTING -> UNKNOWN. */
export async function recoverExpiredSubmissions(pool: pg.Pool, tenantId: string): Promise<Hex[]> {
  return withTenantTx(pool, tenantId, async (c) => {
    const r = await c.query<{ intent_id: Buffer }>(
      `UPDATE submission_attempts SET result_class = 'UNKNOWN', lease_expires_at = NULL, updated_at = now(),
         evidence = evidence || '{"recovered":"LEASE_EXPIRED"}'::jsonb
       WHERE tenant_id = $1 AND result_class = 'IN_FLIGHT' AND lease_expires_at <= now() RETURNING intent_id`,
      [tenantId],
    );
    const out: Hex[] = [];
    for (const row of r.rows) {
      const id = `0x${row.intent_id.toString("hex")}` as Hex;
      const intent = await getIntent(c, tenantId, id, true);
      if (intent?.state === "SUBMITTING") {
        await transitionIntent(c, tenantId, id, {
          to: "UNKNOWN",
          eventType: "SUBMISSION_LEASE_EXPIRED",
          actor: "system:recovery",
          reasonCode: "AMBIGUOUS_EXTERNAL_STATE",
        });
        await openCase(c, tenantId, id, "STALLED_SUBMISSION", "HIGH", {
          cause: "submitter lease expired before outcome was recorded",
        });
        out.push(id);
      }
    }
    return out;
  });
}
