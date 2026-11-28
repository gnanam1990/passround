// Independent Arc reconciliation of initial funding (FR-08, INV-03, INV-06, NFR-02).
// Restart-safe: it scans nonterminal intents and replays observations; it never resubmits.
// Initial funding projects only to CONFIRMED (direct), CLAIMABLE (escrow), REVERTED, FAILED (provably
// impossible) or stays UNKNOWN. Post-funding CLAIMED/CANCELLED/REFUNDED belong to the action journal.
import type pg from "pg";
import type { Hex } from "viem";
import type { ChainReader } from "@passround/chain";
import {
  bufToHex,
  getIntent,
  markReleasableIfBound,
  providerErrorSummary,
  hexToBuf,
  transitionIntent,
  withTenantTx,
  type IntentRecord,
  type IntentState,
  type Tx,
} from "@passround/domain";
import { openCase, resolveCases } from "./cases.ts";
import { agree, observeAllowance, observeFunding, type ObservationResult } from "./evidence.ts";
import { correlation, log, metrics } from "./telemetry.ts";

export interface ReconcilerDeps {
  pool: pg.Pool;
  readers: ChainReader[];
  /** Seconds a SUBMITTED operation may stay unobserved before it is treated as UNKNOWN. */
  observationWindowSeconds?: number;
  /**
   * DR-0021: independent readers needed to prove that an operation can never execute (FAILED). With fewer,
   * one lagging or wrong RPC could invite a second payment, so the intent stays UNKNOWN. Default 2; only a
   * local chain uses 1.
   */
  minReadersForNonOccurrence?: number;
  faults?: { afterObservation?: () => void };
}

async function recordObservations(
  c: Tx,
  tenantId: string,
  intentId: Hex,
  results: ObservationResult[],
  actionId: string | null = null,
) {
  for (const r of results) {
    await c.query(
      `INSERT INTO chain_observations (tenant_id, subject_kind, intent_id, action_id, reader, tx_hash, block_number, receipt_status, verdict, decoded)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        tenantId,
        actionId ? "ACTION" : "INTENT",
        hexToBuf(intentId),
        actionId,
        r.reader,
        r.txHash ? hexToBuf(r.txHash) : null,
        r.blockNumber?.toString() ?? null,
        r.receiptStatus,
        r.verdict,
        JSON.stringify(r.decoded, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
      ],
    );
  }
}

export { recordObservations };

interface AttemptRow {
  user_operation_hash: Buffer | null;
  tx_hash: Buffer | null;
  /** route "allowance" (DR-0008): a plain AllowanceSpender.pay tx, no UserOperation. */
  evidence: { fromBlock?: string; route?: string; spender?: string; owner?: string; deadline?: number };
  created_at: Date;
}

interface NonceWitness {
  opNonce: bigint;
  /** Per reader: the account's EntryPoint nonce (key 0) and whether the event search covers the submission. */
  readers: { reader: string; nonce: string | null; covered: boolean }[];
  proven: boolean;
}

/**
 * Reads, for a TRANSFER operation, whether its EntryPoint nonce is already spent on every reader. Taken BEFORE
 * the receipt observations: if the nonce was spent by this very operation, its UserOperationEvent lies in
 * blocks the later search covers, so "spent and not found" means another operation used the nonce.
 */
async function transferNonceWitness(
  deps: ReconcilerDeps,
  tenantId: string,
  intentId: Hex,
  fromBlock: bigint,
): Promise<NonceWitness> {
  const row = await withTenantTx(deps.pool, tenantId, (c) =>
    c.query<{ smart_account: Buffer; account_nonce: string }>(
      "SELECT smart_account, account_nonce::text AS account_nonce FROM approvals WHERE tenant_id = $1 AND intent_id = $2",
      [tenantId, hexToBuf(intentId)],
    ),
  );
  const a = row.rows[0];
  if (!a) return { opNonce: 0n, readers: [], proven: false };
  const opNonce = BigInt(a.account_nonce);
  const account = bufToHex(a.smart_account);
  const readers = await Promise.all(
    deps.readers.map(async (r) => {
      try {
        const [nonce, head] = await Promise.all([r.entryPointNonce(account), r.client.getBlockNumber()]);
        return { reader: r.label, nonce, covered: head - fromBlock <= r.maxLogScanBlocks };
      } catch {
        return { reader: r.label, nonce: null, covered: false };
      }
    }),
  );
  // The operation's nonce carries key 0 in its upper bits (approval reads getNonce(account, 0)), so a plain
  // comparison of the full values is the sequence comparison.
  const proven = readers.length > 0 && readers.every((x) => x.nonce !== null && x.nonce > opNonce && x.covered);
  return {
    opNonce,
    readers: readers.map((x) => ({ reader: x.reader, nonce: x.nonce?.toString() ?? null, covered: x.covered })),
    proven,
  };
}

export interface ReconcileResult {
  intentId: Hex;
  from: IntentState;
  to: IntentState;
  verdict: string;
}

export async function reconcileIntent(deps: ReconcilerDeps, tenantId: string, intentId: Hex): Promise<ReconcileResult> {
  const snapshot = await withTenantTx(deps.pool, tenantId, async (c) => {
    const intent = await getIntent(c, tenantId, intentId);
    const a = await c.query<AttemptRow>(
      "SELECT user_operation_hash, tx_hash, evidence, created_at FROM submission_attempts WHERE tenant_id = $1 AND intent_id = $2",
      [tenantId, hexToBuf(intentId)],
    );
    return { intent: intent!, attempt: a.rows[0] };
  });
  const { intent, attempt } = snapshot;
  const ev = attempt?.evidence;
  const allowance =
    attempt && !attempt.user_operation_hash && ev?.route === "allowance" && ev.spender && ev.owner && ev.deadline
      ? { spender: ev.spender as Hex, owner: ev.owner as Hex, deadline: BigInt(ev.deadline) }
      : null;
  if (!["SUBMITTED", "UNKNOWN"].includes(intent.state) || (!attempt?.user_operation_hash && !allowance)) {
    return { intentId, from: intent.state, to: intent.state, verdict: "NOT_APPLICABLE" };
  }
  const txKnown = attempt!.tx_hash ? bufToHex(attempt!.tx_hash) : null;
  const fromBlock = BigInt(attempt!.evidence.fromBlock ?? "0");
  // Expiry witness (F-19): chain time from EVERY reader, taken BEFORE observing. If every head is
  // already past expiresAt, no block that can still be produced can include the operation, and any
  // earlier inclusion lies in blocks the following observations cover. A single reader, or a reading
  // taken after the observations, cannot prove "expired unexecuted".
  const expiryWitness = await Promise.all(deps.readers.map((r) => r.blockTimestamp().catch(() => null)));
  // A TRANSFER (mode 3) UserOperation never touches the vault and the account signs no validUntil, so expiry
  // proves nothing: the signed operation stays executable until its EntryPoint nonce is spent. Non-occurrence
  // is proven only when, BEFORE observing, every reader shows the account nonce already past the operation's
  // nonce and the event search window still reaches back to the submission block.
  const nonceWitness =
    intent.mode === "TRANSFER" && !allowance
      ? await transferNonceWitness(deps, tenantId, intentId, BigInt(attempt!.evidence.fromBlock ?? "0"))
      : null;
  const results = await Promise.all(
    deps.readers.map((r) =>
      allowance
        ? observeAllowance(r, intent, {
            spender: allowance.spender,
            owner: allowance.owner,
            txHash: txKnown,
            fromBlock,
          })
        : observeFunding(r, intent, {
            userOpHash: bufToHex(attempt!.user_operation_hash!),
            txHash: txKnown,
            fromBlock,
          }),
    ),
  );
  const verdict = agree(results);
  await withTenantTx(deps.pool, tenantId, (c) => recordObservations(c, tenantId, intentId, results));
  deps.faults?.afterObservation?.();

  return withTenantTx(deps.pool, tenantId, async (c) => {
    const current = (await getIntent(c, tenantId, intentId, true))!;
    if (current.state !== intent.state)
      return { intentId, from: intent.state, to: current.state, verdict: "CONCURRENT" };
    const txHash = results.find((r) => r.txHash)?.txHash ?? null;
    const project = async (to: IntentState, eventType: string, extra: Record<string, unknown> = {}) => {
      const i = await transitionIntent(c, tenantId, intentId, {
        to,
        eventType,
        actor: "system:reconciler",
        settlementTxHash:
          to === "CONFIRMED" || to === "CLAIMABLE" || to === "RESERVED" ? (txHash ?? undefined) : undefined,
        payload: { verdict, readers: results.map((r) => ({ reader: r.reader, verdict: r.verdict })), txHash, ...extra },
      });
      await c.query(
        "UPDATE submission_attempts SET result_class = $3, tx_hash = COALESCE(tx_hash, $4), updated_at = now() WHERE tenant_id = $1 AND intent_id = $2",
        [
          tenantId,
          hexToBuf(intentId),
          ({ REVERTED: "REVERTED", FAILED: "DEFINITE_FAILURE", UNKNOWN: "UNKNOWN" } as Record<string, string>)[to] ??
            "CONFIRMED",
          txHash ? hexToBuf(txHash) : null,
        ],
      );
      metrics.inc("reconciliation_projection_total", { to });
      log("info", "intent.reconciled", { ...correlation(tenantId, intentId, to), verdict });
      return i;
    };

    // INV-06: a revision created while this payment was ambiguous is superseded by its late success,
    // so a retry made during ambiguity can never become a second economic effect.
    const supersedeSiblings = async () => {
      const sib = await c.query<{ intent_id: Buffer }>(
        `SELECT intent_id FROM payment_intents WHERE tenant_id = $1 AND semantic_fingerprint = $2 AND intent_id <> $3
           AND state IN ('DRAFT','APPROVAL_REQUIRED','AUTHORIZED') AND created_at > $4 FOR UPDATE`,
        [tenantId, hexToBuf(current.semanticFingerprint), hexToBuf(intentId), current.createdAt],
      );
      for (const r of sib.rows) {
        await transitionIntent(c, tenantId, bufToHex(r.intent_id), {
          to: "REJECTED",
          eventType: "SUPERSEDED_BY_LATE_SUCCESS",
          actor: "system:reconciler",
          reasonCode: "DUPLICATE_OF_LATE_SUCCESS",
          payload: { original: intentId },
        });
      }
    };
    if (verdict === "CONFIRMED_ALLOWANCE" && allowance && (current.mode === "TRANSFER" || current.mode === "DIRECT")) {
      await project("CONFIRMED", "ALLOWANCE_CONFIRMED");
      await supersedeSiblings();
      await resolveCases(c, tenantId, intentId, "allowance payment confirmed by authoritative evidence");
      return { intentId, from: intent.state, to: "CONFIRMED", verdict };
    }
    if (verdict === "CONFIRMED_TRANSFER" && current.mode === "TRANSFER") {
      await project("CONFIRMED", "TRANSFER_CONFIRMED");
      await supersedeSiblings();
      await resolveCases(c, tenantId, intentId, "direct transfer confirmed by authoritative evidence");
      return { intentId, from: intent.state, to: "CONFIRMED", verdict };
    }
    if (verdict === "CONFIRMED_DIRECT" && current.mode === "DIRECT") {
      await project("CONFIRMED", "SETTLEMENT_CONFIRMED");
      await supersedeSiblings();
      await resolveCases(c, tenantId, intentId, "settlement confirmed by authoritative evidence");
      return { intentId, from: intent.state, to: "CONFIRMED", verdict };
    }
    if (verdict === "FUNDED_RESERVE" && current.mode === "RESERVE") {
      await project("RESERVED", "RESERVATION_FUNDED");
      await supersedeSiblings();
      await resolveCases(c, tenantId, intentId, "reservation funding confirmed by authoritative evidence");
      // If the recipient already bound a wallet, the sender is asked to confirm it now (DR-0003).
      const moved = await markReleasableIfBound(c, tenantId, intentId, "system:reconciler");
      return { intentId, from: intent.state, to: moved ? "RELEASABLE" : "RESERVED", verdict };
    }
    if (verdict === "FUNDED_CLAIM" && current.mode === "CLAIM") {
      await project("CLAIMABLE", "ESCROW_FUNDED");
      await supersedeSiblings();
      await resolveCases(c, tenantId, intentId, "escrow funding confirmed by authoritative evidence");
      return { intentId, from: intent.state, to: "CLAIMABLE", verdict };
    }
    if (verdict === "REVERTED") {
      await project("REVERTED", "OPERATION_REVERTED", { note: "mined but reverted: no economic effect" });
      await resolveCases(c, tenantId, intentId, "mined revert established", [
        "UNKNOWN_OUTCOME",
        "STALLED_SUBMISSION",
        "PROVIDER_DISAGREEMENT",
      ]);
      await openCase(c, tenantId, intentId, "REVERTED", "MEDIUM", { txHash });
      return { intentId, from: intent.state, to: "REVERTED", verdict };
    }
    if (verdict === "MISMATCH") {
      await openCase(c, tenantId, intentId, "CHAIN_EVIDENCE_MISMATCH", "CRITICAL", {
        results: results.map((r) => r.decoded),
      });
      if (current.state === "SUBMITTED") await project("UNKNOWN", "CHAIN_EVIDENCE_MISMATCH");
      metrics.inc("reconciliation_mismatch_total");
      return { intentId, from: intent.state, to: "UNKNOWN", verdict };
    }
    if (verdict === "DISAGREE" || verdict === "ERROR") {
      await openCase(c, tenantId, intentId, "PROVIDER_DISAGREEMENT", "HIGH", {
        readers: results.map((r) => ({ reader: r.reader, verdict: r.verdict, receipt: r.receiptStatus })),
      });
      if (current.state === "SUBMITTED") await project("UNKNOWN", "PROVIDER_DISAGREEMENT");
      metrics.inc("reconciliation_provider_disagreement_total");
      return { intentId, from: intent.state, to: "UNKNOWN", verdict };
    }
    // NOT_FOUND everywhere.
    const digestUsedAnywhere = results.some((r) => r.decoded.digestUsed === true);
    // An allowance payment cannot execute after its signed deadline (AllowanceSpender: PaymentExpired).
    const lastChance = allowance ? allowance.deadline : current.terms.expiresAt;
    const expiredForEveryReader = expiryWitness.length > 0 && expiryWitness.every((t) => t !== null && t > lastChance);
    // SUBMITTED cannot move straight to FAILED (state machine): the "no receipt" observation first makes the
    // outcome UNKNOWN, and the proof of non-occurrence then resolves UNKNOWN -> FAILED in the same transaction.
    const fail = async (eventType: string, extra: Record<string, unknown>, verdictOut: string, why: string) => {
      if (current.state === "SUBMITTED") await project("UNKNOWN", "OBSERVATION_WINDOW_EXCEEDED");
      await project("FAILED", eventType, extra);
      await resolveCases(c, tenantId, intentId, why);
      return { intentId, from: intent.state, to: "FAILED" as IntentState, verdict: verdictOut };
    };
    const enoughReaders = deps.readers.length >= (deps.minReadersForNonOccurrence ?? 2);
    if (!enoughReaders) {
      // Not proven: fall through to the observation window below (SUBMITTED -> UNKNOWN), never to FAILED.
    } else if (nonceWitness) {
      if (!digestUsedAnywhere && nonceWitness.proven) {
        return fail(
          "OPERATION_IMPOSSIBLE",
          {
            note: "account nonce spent by another operation; this signed operation can never execute",
            nonceWitness: { opNonce: nonceWitness.opNonce.toString(), readers: nonceWitness.readers },
          },
          "NONCE_SPENT_UNEXECUTED",
          "definite non-occurrence: account nonce spent",
        );
      }
    } else if (!digestUsedAnywhere && expiredForEveryReader) {
      // ClaimVault (and AllowanceSpender) reject the operation after its expiry, so it can never take effect.
      return fail(
        "OPERATION_IMPOSSIBLE",
        {
          note: "operation expired unexecuted; no economic effect is possible",
          expiryWitness: expiryWitness.map((t) => t?.toString() ?? null),
        },
        "EXPIRED_UNEXECUTED",
        "definite non-occurrence after expiry",
      );
    }
    const ageSeconds = (Date.now() - attempt!.created_at.getTime()) / 1000;
    if (current.state === "SUBMITTED" && ageSeconds > (deps.observationWindowSeconds ?? 120)) {
      await project("UNKNOWN", "OBSERVATION_WINDOW_EXCEEDED");
      await openCase(c, tenantId, intentId, "UNKNOWN_OUTCOME", "HIGH", {
        cause: "no receipt within observation window",
      });
      return { intentId, from: intent.state, to: "UNKNOWN", verdict };
    }
    return { intentId, from: intent.state, to: current.state, verdict };
  });
}

const HELD_STATES: readonly IntentState[] = ["CLAIMABLE", "RESERVED", "RELEASABLE"];

/** CLAIMABLE / RESERVED / RELEASABLE -> REFUNDABLE once every reader shows expiry passed and refund is permitted. */
export async function refreshExpiry(deps: ReconcilerDeps, tenantId: string, intentId: Hex): Promise<IntentState> {
  const intent = (await withTenantTx(deps.pool, tenantId, (c) => getIntent(c, tenantId, intentId)))!;
  if (!HELD_STATES.includes(intent.state)) return intent.state;
  const views = await Promise.all(
    deps.readers.map(async (r) => {
      try {
        const [now, can] = await Promise.all([
          r.blockTimestamp(),
          r.client.readContract({
            address: r.addresses.vault,
            abi: (await import("@passround/chain")).ClaimVaultArtifact.abi,
            functionName: "canRefund",
            args: [intentId],
          }) as Promise<boolean>,
        ]);
        return now > intent.terms.expiresAt && can;
      } catch {
        return null;
      }
    }),
  );
  if (!views.every((v) => v === true)) return intent.state;
  return withTenantTx(deps.pool, tenantId, async (c) => {
    const cur = (await getIntent(c, tenantId, intentId, true))!;
    if (!HELD_STATES.includes(cur.state)) return cur.state;
    // An open claim/cancel action keeps the intent at its last proven state until it resolves.
    const open = await c.query(
      "SELECT 1 FROM economic_actions WHERE tenant_id = $1 AND intent_id = $2 AND state IN ('AUTHORIZED','SUBMITTING','SUBMITTED','UNKNOWN')",
      [tenantId, hexToBuf(intentId)],
    );
    if (open.rowCount) return cur.state;
    await transitionIntent(c, tenantId, intentId, {
      to: "REFUNDABLE",
      eventType: "REFUND_ELIGIBLE",
      actor: "system:reconciler",
      payload: { readers: deps.readers.map((r) => r.label) },
    });
    await openCase(c, tenantId, intentId, "REFUND_ELIGIBLE", "LOW", {
      note: "sender may refund; operators cannot refund",
    });
    return "REFUNDABLE";
  });
}

/** Restart recovery: replays observations for every nonterminal funding intent. Never resubmits. */
export async function reconcileAll(deps: ReconcilerDeps, tenantId: string): Promise<ReconcileResult[]> {
  const ids = await withTenantTx(deps.pool, tenantId, async (c) => {
    const r = await c.query<{ intent_id: Buffer }>(
      "SELECT intent_id FROM payment_intents WHERE tenant_id = $1 AND state IN ('SUBMITTED','UNKNOWN') ORDER BY created_at",
      [tenantId],
    );
    return r.rows.map((x) => bufToHex(x.intent_id));
  });
  const out: ReconcileResult[] = [];
  const errors: unknown[] = [];
  // One intent that cannot be reconciled (provider fault, data error) must not stop the others, nor the
  // worker steps that run after this one; the errors are raised together once every intent had its turn.
  for (const id of ids) {
    try {
      out.push(await reconcileIntent(deps, tenantId, id));
    } catch (e) {
      log("error", "intent.reconcile_failed", { ...correlation(tenantId, id), error: providerErrorSummary(e) });
      errors.push(e);
    }
  }
  if (errors.length) throw new AggregateError(errors, `${errors.length} intent(s) could not be reconciled`);
  return out;
}

export type { IntentRecord };
