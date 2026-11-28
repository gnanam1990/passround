// Post-funding economic actions: CLAIM, REFUND and recipient-consented CANCEL (FR-05, INV-07, INV-10;
// TDD 7.2, T-041). Each action has its own durable journal. The canonical intent stays at its last
// proven state (CLAIMABLE / REFUNDABLE) while an action is in flight; one open action per intent blocks
// conflicting actions; only exact chain evidence projects CLAIMED / REFUNDED / CANCELLED. No operator
// role can authorize or submit an action: the actor is always the stored sender or recipient account.
import { randomUUID } from "node:crypto";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import {
  ClaimVaultArtifact,
  decodeAccountCalls,
  decodeAssertion,
  decodeUserOp,
  encodeExecute,
  encodeUserOp,
  envelopeDigest,
  RelayRejectedError,
  userOpHash,
  rpOfCredential,
  verifyAssertion,
  type PackedUserOperation,
} from "@passround/chain";
import {
  appendIntentEvidence,
  bufToHex,
  DomainError,
  getIntent,
  getMapping,
  hexToBuf,
  transitionIntent,
  withTenantTx,
  type IntentRecord,
  type Tx,
  trustRecipient,
} from "@passround/domain";
import { providerErrorSummary } from "@passround/domain";
import {
  assertCanPay,
  envelopeGasFor,
  envelopeGasProblem,
  type ApprovalDeps,
  type NetworkFee,
} from "@passround/policy";
import { openCase } from "./cases.ts";
import { agree, observeAction, type ActionType } from "./evidence.ts";
import { recordObservations, type ReconcilerDeps } from "./reconciler.ts";
import type { Relay } from "./submitter.ts";
import { metrics } from "./telemetry.ts";

export interface ActionDeps {
  approval: ApprovalDeps;
  reconciler: ReconcilerDeps;
  relay: Relay;
  workerId?: string;
  leaseSeconds?: number;
}

const ACTION_TYPE_CODE: Record<ActionType, number> = { CLAIM: 1, REFUND: 2, CANCEL: 3, RELEASE: 4 };
const PROJECTION: Record<ActionType, { from: string; to: "CLAIMED" | "REFUNDED" | "CANCELLED" | "CONFIRMED" }> = {
  CLAIM: { from: "CLAIMABLE", to: "CLAIMED" },
  REFUND: { from: "REFUNDABLE", to: "REFUNDED" },
  CANCEL: { from: "CLAIMABLE", to: "CANCELLED" },
  // DR-0003: the sender releases a reservation to the wallet bound to the reserved identity.
  RELEASE: { from: "RELEASABLE", to: "CONFIRMED" },
};

/** Which payment modes each action applies to. */
const ACTION_MODES: Record<ActionType, readonly string[]> = {
  CLAIM: ["CLAIM"],
  REFUND: ["CLAIM", "RESERVE"],
  CANCEL: ["CLAIM"],
  RELEASE: ["RESERVE"],
};

export interface ReleaseTarget {
  wallet: Address;
  version: bigint;
}

/**
 * The wallet a reservation may be released to: the reserved identity's current ACTIVE mapping, which every
 * reader's registry view confirms at that exact version, and which is not the sender. Recomputed at prepare,
 * at authorization and (by the contract) at execution, so a rebinding in between invalidates the signature.
 */
async function releaseTarget(c: Tx, deps: ActionDeps, intent: IntentRecord): Promise<ReleaseTarget> {
  const m = await getMapping(c, intent.tenantId, intent.recipientMappingId);
  if (!m || m.status !== "ACTIVE" || !m.wallet)
    throw new DomainError("MAPPING_UNVERIFIED", "the recipient has not connected a wallet");
  if (getAddress(m.wallet) === getAddress(intent.terms.sender))
    throw new DomainError("POLICY_DENIED", "a reservation cannot be released to the sender");
  const views = await Promise.all(
    deps.approval.readers.map((r) =>
      r.isCurrent(intent.terms.recipientCommitment, m.wallet!, m.version).catch(() => null),
    ),
  );
  if (!views.every((v) => v === true))
    throw new DomainError("APPROVAL_SNAPSHOT_STALE", "the recipient's wallet binding is not current on every reader");
  return { wallet: getAddress(m.wallet), version: m.version };
}

function releaseTargetOf(callData: Hex): Address | null {
  try {
    const [call] = decodeAccountCalls(callData);
    const d = decodeFunctionData({ abi: ClaimVaultArtifact.abi, data: call!.data });
    return d.functionName === "release" ? getAddress((d.args as readonly [Hex, Address, bigint])[1]) : null;
  } catch {
    return null;
  }
}

function actorFor(type: ActionType, intent: IntentRecord): Address {
  return type === "CLAIM" ? intent.terms.recipient : intent.terms.sender;
}

function vaultCall(
  type: ActionType,
  intentId: Hex,
  consent?: { expiry: bigint; signature: Hex },
  release?: ReleaseTarget,
): Hex {
  const abi = ClaimVaultArtifact.abi;
  if (type === "CLAIM") return encodeFunctionData({ abi, functionName: "claim", args: [intentId] });
  if (type === "RELEASE")
    return encodeFunctionData({ abi, functionName: "release", args: [intentId, release!.wallet, release!.version] });
  if (type === "REFUND") return encodeFunctionData({ abi, functionName: "refundExpired", args: [intentId] });
  return encodeFunctionData({
    abi,
    functionName: "cancelByConsent",
    args: [intentId, consent!.expiry, consent!.signature],
  });
}

export function actionDigest(p: {
  chainId: bigint;
  vault: Address;
  intentId: Hex;
  type: ActionType;
  actor: Address;
  callData: Hex;
  expiresAt: bigint;
  nonce: bigint;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint8" },
        { type: "address" },
        { type: "bytes32" },
        { type: "uint64" },
        { type: "uint256" },
      ],
      [
        keccak256(toBytes("Passround.EconomicAction.v1")),
        p.chainId,
        p.vault,
        p.intentId,
        ACTION_TYPE_CODE[p.type],
        p.actor,
        keccak256(p.callData),
        p.expiresAt,
        p.nonce,
      ],
    ),
  );
}

async function loadIntent(c: Tx, tenantId: string, intentId: Hex, lock = false): Promise<IntentRecord> {
  const i = await getIntent(c, tenantId, intentId, lock);
  if (!i) throw new DomainError("NOT_FOUND", "intent not found");
  return i;
}

async function consentFor(c: Tx, tenantId: string, intentId: Hex) {
  const r = await c.query<{ consent_id: string; consent_expiry: string; signature: Buffer; consent_digest: Buffer }>(
    "SELECT consent_id, consent_expiry, signature, consent_digest FROM cancellation_consents WHERE tenant_id = $1 AND intent_id = $2 ORDER BY created_at DESC LIMIT 1",
    [tenantId, hexToBuf(intentId)],
  );
  const row = r.rows[0];
  return row
    ? {
        consentId: row.consent_id,
        expiry: BigInt(row.consent_expiry),
        signature: bufToHex(row.signature),
        digest: bufToHex(row.consent_digest),
      }
    : null;
}

// ------------------------------------------------------------- consent

/** Returns the EIP-712 consent digest the stored recipient wallet must sign (never sender authority). */
export async function prepareCancellationConsent(
  deps: ActionDeps,
  tenantId: string,
  intentId: Hex,
  consentExpiry: bigint,
) {
  const intent = await withTenantTx(deps.approval.pool, tenantId, (c) => loadIntent(c, tenantId, intentId));
  if (intent.state !== "CLAIMABLE") throw new DomainError("REFUND_NOT_ELIGIBLE", `intent is ${intent.state}`);
  const chainNow = await deps.approval.readers[0]!.blockTimestamp();
  if (chainNow > intent.terms.expiresAt)
    throw new DomainError("REFUND_NOT_ELIGIBLE", "after expiry only refund is available");
  const digest = (await deps.approval.readers[0]!.client.readContract({
    address: deps.approval.deployment.vault,
    abi: ClaimVaultArtifact.abi,
    functionName: "cancelConsentDigest",
    args: [intentId, consentExpiry],
  })) as Hex;
  return { consentDigest: digest, recipient: intent.terms.recipient, consentExpiry };
}

export async function submitCancellationConsent(
  deps: ActionDeps,
  tenantId: string,
  intentId: Hex,
  consentExpiry: bigint,
  signature: Hex,
) {
  const { consentDigest, recipient } = await prepareCancellationConsent(deps, tenantId, intentId, consentExpiry);
  const ok = await deps.approval.readers[0]!.isValidSignature(recipient, consentDigest, signature);
  if (!ok) throw new DomainError("REFUND_NOT_ELIGIBLE", "consent is not signed by the stored recipient wallet");
  await withTenantTx(deps.approval.pool, tenantId, (c) =>
    c.query(
      `INSERT INTO cancellation_consents (tenant_id, consent_id, intent_id, consent_digest, consent_expiry, recipient, signature)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tenant_id, consent_digest) DO NOTHING`,
      [
        tenantId,
        randomUUID(),
        hexToBuf(intentId),
        hexToBuf(consentDigest),
        consentExpiry.toString(),
        hexToBuf(recipient),
        hexToBuf(signature),
      ],
    ),
  );
  return { consentDigest };
}

// ------------------------------------------------------------- prepare

export interface PreparedAction {
  type: ActionType;
  actor: Address;
  unsignedUserOperation: PackedUserOperation;
  userOpHash: Hex;
  expiresAt: bigint;
  networkFee: NetworkFee;
  /** RELEASE only: the exact wallet the sender is asked to confirm. */
  release?: { wallet: Address; version: string; walletFingerprint: string };
}

export async function prepareAction(
  deps: ActionDeps,
  tenantId: string,
  intentId: Hex,
  type: ActionType,
): Promise<PreparedAction> {
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const intent = await loadIntent(c, tenantId, intentId);
    if (!ACTION_MODES[type].includes(intent.mode))
      throw new DomainError("REFUND_NOT_ELIGIBLE", `${intent.mode} payments have no ${type} action`);
    if (intent.state !== PROJECTION[type].from)
      throw new DomainError("REFUND_NOT_ELIGIBLE", `intent is ${intent.state}`);
    const reader = deps.approval.readers[0]!;
    const actor = actorFor(type, intent);
    const fn = type === "CLAIM" ? "canClaim" : type === "REFUND" ? "canRefund" : null;
    if (fn) {
      const args = fn === "canClaim" ? [intentId, actor] : [intentId];
      const allowed = (await reader.client.readContract({
        address: deps.approval.deployment.vault,
        abi: ClaimVaultArtifact.abi,
        functionName: fn,
        args: args as never,
      })) as boolean;
      if (!allowed) throw new DomainError("REFUND_NOT_ELIGIBLE", `contract does not permit ${type} now`);
    }
    let release: ReleaseTarget | undefined;
    if (type === "RELEASE") {
      release = await releaseTarget(c, deps, intent);
      const allowed = (await reader.client.readContract({
        address: deps.approval.deployment.vault,
        abi: ClaimVaultArtifact.abi,
        functionName: "canRelease",
        args: [intentId, release.wallet, release.version],
      })) as boolean;
      if (!allowed) throw new DomainError("REFUND_NOT_ELIGIBLE", "contract does not permit RELEASE now");
    }
    let consent: { expiry: bigint; signature: Hex } | undefined;
    if (type === "CANCEL") {
      const stored = await consentFor(c, tenantId, intentId);
      if (!stored) throw new DomainError("REFUND_NOT_ELIGIBLE", "recipient consent required before cancellation");
      consent = stored;
    }
    const callData = encodeExecute({
      target: deps.approval.deployment.vault,
      value: 0n,
      data: vaultCall(type, intentId, consent, release),
    });
    // Gas and sponsorship are final before the actor reviews and signs; claims and refunds move vault
    // funds, so the actor's account only needs to cover any USDC-paid gas.
    const gas = await envelopeGasFor(deps.approval);
    await assertCanPay(deps.approval, actor, 0n, gas.fee);
    const op: PackedUserOperation = {
      sender: actor,
      nonce: await reader.entryPointNonce(actor),
      initCode: "0x",
      callData,
      ...gas.fields,
      signature: "0x",
    };
    const nowUnix = await reader.blockTimestamp();
    const expiresAt =
      type === "CLAIM" || type === "RELEASE"
        ? intent.terms.expiresAt
        : type === "CANCEL"
          ? consent!.expiry < intent.terms.expiresAt
            ? consent!.expiry
            : intent.terms.expiresAt
          : nowUnix + 86_400n;
    return {
      type,
      actor,
      unsignedUserOperation: op,
      userOpHash: userOpHash(op, deps.approval.deployment.entryPoint, deps.approval.deployment.chainId),
      expiresAt,
      networkFee: gas.fee,
      ...(release
        ? {
            release: {
              wallet: release.wallet,
              version: release.version.toString(),
              walletFingerprint: `${release.wallet.slice(0, 6)}…${release.wallet.slice(-4)}`,
            },
          }
        : {}),
    };
  });
}

// ----------------------------------------------------------- authorize

export interface ActionView {
  actionId: string;
  type: ActionType;
  state: string;
  actionDigest: Hex;
  userOpHash: Hex;
  txHash: Hex | null;
  duplicate?: boolean;
}

function actionView(r: Record<string, unknown>): ActionView {
  return {
    actionId: r.action_id as string,
    type: r.action_type as ActionType,
    state: r.state as string,
    actionDigest: bufToHex(r.action_digest as Buffer),
    userOpHash: bufToHex(r.user_op_hash as Buffer),
    txHash: r.tx_hash ? bufToHex(r.tx_hash as Buffer) : null,
  };
}

async function appendActionEvent(
  c: Tx,
  tenantId: string,
  actionId: string,
  from: string | null,
  to: string,
  evidence: object,
) {
  await c.query(
    `INSERT INTO economic_action_events (tenant_id, action_id, seq, from_state, to_state, evidence)
     VALUES ($1, $2, (SELECT coalesce(max(seq), 0) + 1 FROM economic_action_events WHERE tenant_id = $1 AND action_id = $2), $3, $4, $5)`,
    [tenantId, actionId, from, to, JSON.stringify(evidence, (_k, v) => (typeof v === "bigint" ? v.toString() : v))],
  );
}

/** Verifies the final signed UserOperation of the stored actor and persists it before any relay. */
export async function authorizeAction(
  deps: ActionDeps,
  tenantId: string,
  intentId: Hex,
  type: ActionType,
  signed: PackedUserOperation,
  /** DR-0033: RELEASE only. Trust the wallet this passkey-signed release names, for later direct payments. */
  opts: { trust?: boolean } = {},
): Promise<ActionView> {
  const d = deps.approval.deployment;
  const hash = userOpHash(signed, d.entryPoint, d.chainId);
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    // Idempotent only against a live or CONFIRMED action. A REVERTED/EXPIRED action that never consumed
    // the nonce reproduces this exact hash; it must not block a new, contract-permitted attempt (F-18).
    const dup = await c.query(
      "SELECT * FROM economic_actions WHERE tenant_id = $1 AND user_op_hash = $2 AND state NOT IN ('REVERTED', 'EXPIRED')",
      [tenantId, hexToBuf(hash)],
    );
    if (dup.rows[0]) return { ...actionView(dup.rows[0]), duplicate: true };
    const intent = await loadIntent(c, tenantId, intentId, true);
    if (intent.state !== PROJECTION[type].from)
      throw new DomainError("REFUND_NOT_ELIGIBLE", `intent is ${intent.state}`);
    const actor = actorFor(type, intent);
    if (getAddress(signed.sender) !== getAddress(actor)) {
      throw new DomainError(
        "POLICY_DENIED",
        `${type} must be signed by the stored ${type === "CLAIM" ? "recipient" : "sender"} account`,
      );
    }
    if (signed.initCode !== "0x") throw new DomainError("APPROVAL_REQUIRED", "unexpected factory");
    const feeProblem = await envelopeGasProblem(deps.approval, signed, Boolean(deps.approval.sponsorship));
    if (feeProblem) throw new DomainError("APPROVAL_REQUIRED", feeProblem);
    const consent = type === "CANCEL" ? await consentFor(c, tenantId, intentId) : null;
    if (type === "CANCEL" && !consent) throw new DomainError("REFUND_NOT_ELIGIBLE", "recipient consent required");
    // The release target is recomputed now: a rebinding since prepare makes the signed call stale.
    const release = type === "RELEASE" ? await releaseTarget(c, deps, intent) : undefined;
    const expectedCall = encodeExecute({
      target: d.vault,
      value: 0n,
      data: vaultCall(type, intentId, consent ?? undefined, release),
    });
    if (signed.callData.toLowerCase() !== expectedCall.toLowerCase())
      throw new DomainError("APPROVAL_REQUIRED", "action calldata is not the exact canonical call");
    const reader = deps.approval.readers[0]!;
    if (signed.nonce !== (await reader.entryPointNonce(actor)))
      throw new DomainError("APPROVAL_REQUIRED", "account nonce mismatch");
    const creds = await c.query<{ credential_id: string; qx: Buffer; qy: Buffer; sign_count: string; rp_id: string }>(
      "SELECT credential_id, qx, qy, sign_count, rp_id FROM passkey_credentials WHERE tenant_id = $1 AND smart_account = $2 AND role = 'PARTICIPANT' FOR UPDATE",
      [tenantId, hexToBuf(actor)],
    );
    const assertion = decodeAssertion(signed.signature);
    let verified: { id: string; count: number } | null = null;
    for (const cr of creds.rows) {
      // DR-0041: each passkey is checked on the host it was made for.
      const host = rpOfCredential(deps.approval.rp, cr.rp_id);
      if (!host) continue;
      const v = verifyAssertion(assertion, {
        challenge: hash,
        ...host,
        key: { credentialId: cr.credential_id, qx: bufToHex(cr.qx), qy: bufToHex(cr.qy) },
        previousSignCount: Number(cr.sign_count),
        requireUV: true,
      });
      if (v.ok) {
        verified = { id: cr.credential_id, count: v.signCount! };
        break;
      }
    }
    if (!verified) throw new DomainError("APPROVAL_REQUIRED", "passkey assertion not valid for the actor account");
    if (!(await reader.isValidSignature(actor, hash, signed.signature)))
      throw new DomainError("APPROVAL_REQUIRED", "account rejected signature");
    const sim = await reader.simulateAccountCall(actor, signed.callData);
    if (!sim.ok) throw new DomainError("REFUND_NOT_ELIGIBLE", `simulation failed: ${sim.error}`);
    await c.query("UPDATE passkey_credentials SET sign_count = $3 WHERE tenant_id = $1 AND credential_id = $2", [
      tenantId,
      verified.id,
      verified.count,
    ]);
    // DR-0033: recorded in the same transaction as the verified release, for the exact wallet and binding it names.
    if (type === "RELEASE" && release && opts.trust)
      await trustRecipient(c, tenantId, {
        sender: actor,
        mappingId: intent.recipientMappingId,
        wallet: release.wallet,
        version: release.version,
      });
    const nowUnix = await reader.blockTimestamp();
    const expiresAt =
      type === "CLAIM" || type === "RELEASE"
        ? intent.terms.expiresAt
        : type === "CANCEL"
          ? consent!.expiry
          : nowUnix + 86_400n;
    const digest = actionDigest({
      chainId: d.chainId,
      vault: d.vault,
      intentId,
      type,
      actor,
      callData: signed.callData,
      expiresAt,
      nonce: signed.nonce,
    });
    const actionId = randomUUID();
    let row;
    try {
      row = await c.query(
        `INSERT INTO economic_actions (tenant_id, action_id, intent_id, action_type, actor, action_digest, calldata_hash, signed_user_op,
           user_op_hash, envelope_digest, consent, expires_at_unix, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'AUTHORIZED') RETURNING *`,
        [
          tenantId,
          actionId,
          hexToBuf(intentId),
          type,
          hexToBuf(actor),
          hexToBuf(digest),
          hexToBuf(keccak256(signed.callData)),
          hexToBuf(encodeUserOp(signed)),
          hexToBuf(hash),
          hexToBuf(envelopeDigest(signed)),
          consent
            ? JSON.stringify({
                consentId: consent.consentId,
                consentDigest: consent.digest,
                expiry: consent.expiry.toString(),
              })
            : null,
          expiresAt.toString(),
        ],
      );
    } catch (e) {
      if (/economic_actions_one_open/.test((e as Error).message)) {
        throw new DomainError("AMBIGUOUS_EXTERNAL_STATE", "another economic action on this intent is still unresolved");
      }
      throw e;
    }
    await appendActionEvent(c, tenantId, actionId, null, "AUTHORIZED", { credential: verified.id, simulation: "OK" });
    await appendIntentEvidence(c, tenantId, intentId, {
      eventType: "ACTION_AUTHORIZED",
      actor: `passkey:${verified.id}`,
      payload: { actionId, type, userOpHash: hash, overlay: true },
    });
    return actionView(row.rows[0]);
  });
}

// -------------------------------------------------------------- submit

export async function submitAction(deps: ActionDeps, tenantId: string, actionId: string): Promise<ActionView> {
  const workerId = deps.workerId ?? `action-worker-${randomUUID().slice(0, 8)}`;
  // Action validity is judged against authoritative chain time, not the database clock.
  const chainNow = await deps.approval.readers[0]!.blockTimestamp();
  const claimed = await withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const r = await c.query(
      `UPDATE economic_actions SET state = 'SUBMITTING', fencing_token = fencing_token + 1, lease_owner = $3,
         lease_expires_at = now() + make_interval(secs => $4), submissions = submissions + 1
       WHERE tenant_id = $1 AND action_id = $2 AND state = 'AUTHORIZED' AND expires_at_unix > $5
       RETURNING *`,
      [tenantId, actionId, workerId, deps.leaseSeconds ?? 60, chainNow.toString()],
    );
    if (!r.rows[0]) return null;
    const fromBlock = await deps.approval.readers[0]!.client.getBlockNumber();
    await appendActionEvent(c, tenantId, actionId, "AUTHORIZED", "SUBMITTING", { worker: workerId, fromBlock });
    return r.rows[0];
  });
  if (!claimed) {
    const cur = await withTenantTx(deps.approval.pool, tenantId, (c) =>
      c.query("SELECT * FROM economic_actions WHERE tenant_id = $1 AND action_id = $2", [tenantId, actionId]),
    );
    return actionView(cur.rows[0]);
  }
  const op = decodeUserOp(bufToHex(claimed.signed_user_op)); // byte-identical persisted envelope
  let state: "SUBMITTED" | "UNKNOWN" | "REVERTED" = "SUBMITTED";
  let txHash: Hex | null = null;
  let evidence: Record<string, unknown> = {};
  try {
    txHash = (await deps.relay.relay(op)).txHash;
  } catch (e) {
    state = e instanceof RelayRejectedError ? "REVERTED" : "UNKNOWN";
    if (state === "UNKNOWN") txHash = (e as { txHash?: Hex | null }).txHash ?? null; // known before sending
    evidence = {
      error: providerErrorSummary(e),
      definite: e instanceof RelayRejectedError ? "NOT_BROADCAST" : undefined,
    };
  }
  metrics.inc("economic_action_submission_total", { state });
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const u = await c.query(
      `UPDATE economic_actions SET state = $3, tx_hash = $4, lease_owner = NULL, lease_expires_at = NULL
       WHERE tenant_id = $1 AND action_id = $2 AND state = 'SUBMITTING' AND fencing_token = $5 RETURNING *`,
      [tenantId, actionId, state, txHash ? hexToBuf(txHash) : null, claimed.fencing_token],
    );
    if (u.rows[0]) {
      await appendActionEvent(c, tenantId, actionId, "SUBMITTING", state, { txHash, ...evidence });
      if (state === "UNKNOWN")
        await openCase(c, tenantId, bufToHex(claimed.intent_id), "ACTION_UNKNOWN", "HIGH", { actionId, ...evidence });
      return actionView(u.rows[0]);
    }
    const cur = await c.query("SELECT * FROM economic_actions WHERE tenant_id = $1 AND action_id = $2", [
      tenantId,
      actionId,
    ]);
    return actionView(cur.rows[0]);
  });
}

/** Worker died while SUBMITTING: whether it broadcast is unknown. */
export async function recoverExpiredActions(deps: ActionDeps, tenantId: string): Promise<number> {
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const r = await c.query<{ action_id: string; intent_id: Buffer }>(
      `UPDATE economic_actions SET state = 'UNKNOWN', lease_owner = NULL, lease_expires_at = NULL
       WHERE tenant_id = $1 AND state = 'SUBMITTING' AND lease_expires_at <= now() RETURNING action_id, intent_id`,
      [tenantId],
    );
    for (const row of r.rows) {
      await appendActionEvent(c, tenantId, row.action_id, "SUBMITTING", "UNKNOWN", { reason: "LEASE_EXPIRED" });
      await openCase(c, tenantId, bufToHex(row.intent_id), "ACTION_UNKNOWN", "HIGH", {
        actionId: row.action_id,
        reason: "LEASE_EXPIRED",
      });
    }
    return r.rowCount ?? 0;
  });
}

export async function expireActions(deps: ActionDeps, tenantId: string): Promise<number> {
  const chainNow = await deps.approval.readers[0]!.blockTimestamp();
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const r = await c.query<{ action_id: string }>(
      `UPDATE economic_actions SET state = 'EXPIRED' WHERE tenant_id = $1 AND state IN ('READY','AUTHORIZED')
       AND expires_at_unix <= $2 RETURNING action_id`,
      [tenantId, chainNow.toString()],
    );
    for (const row of r.rows) await appendActionEvent(c, tenantId, row.action_id, "AUTHORIZED", "EXPIRED", {});
    return r.rowCount ?? 0;
  });
}

// ----------------------------------------------------------- reconcile

/** Reconciles one action from chain evidence; projects the canonical intent only on exact evidence. */
export async function reconcileAction(deps: ActionDeps, tenantId: string, actionId: string): Promise<ActionView> {
  const row = await withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const r = await c.query("SELECT * FROM economic_actions WHERE tenant_id = $1 AND action_id = $2", [
      tenantId,
      actionId,
    ]);
    const ev = await c.query(
      "SELECT evidence FROM economic_action_events WHERE tenant_id = $1 AND action_id = $2 AND to_state = 'SUBMITTING' ORDER BY seq LIMIT 1",
      [tenantId, actionId],
    );
    return { ...r.rows[0], fromBlock: BigInt(ev.rows[0]?.evidence?.fromBlock ?? "0") };
  });
  if (!["SUBMITTED", "UNKNOWN"].includes(row.state)) return actionView(row);
  const intentId = bufToHex(row.intent_id);
  const type = row.action_type as ActionType;
  const intent = await withTenantTx(deps.approval.pool, tenantId, (c) => loadIntent(c, tenantId, intentId));
  const input = {
    type,
    userOpHash: bufToHex(row.user_op_hash),
    txHash: row.tx_hash ? bufToHex(row.tx_hash) : null,
    fromBlock: row.fromBlock,
    // RELEASE: the exact wallet the sender signed for, read back from the persisted envelope.
    releaseTo: type === "RELEASE" ? releaseTargetOf(decodeUserOp(bufToHex(row.signed_user_op)).callData) : null,
  };
  const results = await Promise.all(deps.reconciler.readers.map((r) => observeAction(r, intent, input)));
  const verdict = agree(results);
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    await recordObservations(c, tenantId, intentId, results, actionId);
    const cur = (
      await c.query("SELECT * FROM economic_actions WHERE tenant_id = $1 AND action_id = $2 FOR UPDATE", [
        tenantId,
        actionId,
      ])
    ).rows[0];
    if (cur.state !== row.state) return actionView(cur);
    const txHash = results.find((r) => r.txHash)?.txHash ?? null;
    const move = async (to: string, extra: object = {}) => {
      const u = await c.query(
        "UPDATE economic_actions SET state = $3, tx_hash = COALESCE(tx_hash, $4) WHERE tenant_id = $1 AND action_id = $2 RETURNING *",
        [tenantId, actionId, to, txHash ? hexToBuf(txHash) : null],
      );
      await appendActionEvent(c, tenantId, actionId, cur.state, to, {
        verdict,
        readers: results.map((r) => ({ reader: r.reader, verdict: r.verdict })),
        ...extra,
      });
      return actionView(u.rows[0]);
    };
    if (verdict === "ACTION_CONFIRMED") {
      const v = await move("CONFIRMED");
      // Atomic projection of the canonical intent from exact evidence (INV-03, INV-09).
      await transitionIntent(c, tenantId, intentId, {
        to: PROJECTION[type].to,
        eventType: `${type}_CONFIRMED`,
        actor: "system:reconciler",
        payload: { actionId, txHash },
      });
      return v;
    }
    if (verdict === "REVERTED") {
      const v = await move("REVERTED");
      await appendIntentEvidence(c, tenantId, intentId, {
        eventType: "ACTION_REVERTED",
        actor: "system:reconciler",
        payload: { actionId, type, txHash },
      });
      return v;
    }
    if (verdict === "DISAGREE" || verdict === "ERROR" || verdict === "MISMATCH") {
      await openCase(
        c,
        tenantId,
        intentId,
        verdict === "MISMATCH" ? "CHAIN_EVIDENCE_MISMATCH" : "ACTION_UNKNOWN",
        "HIGH",
        {
          actionId,
          readers: results.map((r) => ({ reader: r.reader, verdict: r.verdict })),
        },
      );
      if (cur.state === "SUBMITTED") return move("UNKNOWN");
    }
    return actionView(cur);
  });
}

export async function getActions(deps: ActionDeps, tenantId: string, intentId: Hex): Promise<ActionView[]> {
  return withTenantTx(deps.approval.pool, tenantId, async (c) => {
    const r = await c.query(
      "SELECT * FROM economic_actions WHERE tenant_id = $1 AND intent_id = $2 ORDER BY created_at",
      [tenantId, hexToBuf(intentId)],
    );
    return r.rows.map(actionView);
  });
}
