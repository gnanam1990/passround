// Exact passkey approval (FR-02, FR-03, FR-10, INV-04, INV-11; T-003, T-004, T-005, T-021, T-022).
// The passkey signs the complete ERC-4337 envelope. Passround verifies that the decoded call batch,
// the canonical operation digest, the mapping and policy snapshots, the account nonce, the WebAuthn
// ceremony (origin, RP ID, UV, counter) and an execution simulation all agree before it persists the
// immutable signed bytes. Nothing in the envelope may change after signing.
import { getAddress, keccak256, concat, toBytes, type Address, type Hex } from "viem";
import type pg from "pg";
import {
  checkEnvelopeGas,
  decodeAssertion,
  encodeUserOp,
  envelopeDigest,
  FIXED_GAS,
  GasPriceAboveCapError,
  maxGasCostWei,
  nativeWeiToUsdcMinorCeil,
  prepareEnvelopeGas,
  rpOfCredential,
  userOpHash,
  verifyAssertion,
  type ChainReader,
  type RelyingParty,
  type EnvelopeGasFields,
  type GasPolicy,
  type PackedUserOperation,
  type PasskeyPublicKey,
  type WebAuthnAssertion,
} from "@passround/chain";
import {
  bufToHex,
  DomainError,
  getIntent,
  getMapping,
  hexToBuf,
  transitionIntent,
  withTenantTx,
  type DeploymentConfig,
  type IntentRecord,
  type Tx,
} from "@passround/domain";
import { buildCallPlan, decodeReview, walletFingerprint, type ReviewSummary } from "./callplan.ts";
import { evaluatePolicy, getActivePolicy, largestAllowedAmount, type PolicyDecision } from "./policy.ts";

export interface ApprovalDeps {
  pool: pg.Pool;
  deployment: DeploymentConfig & { entryPoint: Address; paymaster?: Address };
  /** Independent chain observations; all must agree that the mapping is current. */
  readers: ChainReader[];
  rp: RelyingParty;
  environment: string;
  now?: () => Date;
  /** FIXED (local, deterministic) or CHAIN (fees quoted from the chain within caps). Default FIXED. */
  gas?: GasPolicy;
  /** Prepare envelopes sponsored by deployment.paymaster. Default false. */
  sponsorship?: boolean;
  /** Arc: the native gas token is the same USDC balance, so an unsponsored envelope also spends USDC. */
  nativeGasIsUsdc?: boolean;
}

export interface NetworkFee {
  /** Who pays gas for this envelope. */
  paidBy: "SPONSOR" | "SENDER";
  /** Worst-case USDC (minor units) the envelope can take from the account for gas; 0 when not USDC-paid. */
  maxChargeMinor: string;
}

/** Shared by funding approvals and claim/refund/cancel actions. */
export async function envelopeGasFor(deps: ApprovalDeps): Promise<{ fields: EnvelopeGasFields; fee: NetworkFee }> {
  const sponsored = Boolean(deps.sponsorship && deps.deployment.paymaster);
  let fields: EnvelopeGasFields;
  try {
    fields = await prepareEnvelopeGas(
      deps.readers[0]!,
      deps.gas ?? FIXED_GAS,
      sponsored ? deps.deployment.paymaster : undefined,
    );
  } catch (e) {
    if (e instanceof GasPriceAboveCapError)
      throw new DomainError("APPROVAL_REQUIRED", "network fees are above the configured cap; try again later", {
        reason: "NETWORK_FEE_ABOVE_CAP",
      });
    throw e;
  }
  const charge = !sponsored && deps.nativeGasIsUsdc ? nativeWeiToUsdcMinorCeil(maxGasCostWei(fields)) : 0n;
  return { fields, fee: { paidBy: sponsored ? "SPONSOR" : "SENDER", maxChargeMinor: charge.toString() } };
}

/** Refuses to prepare an envelope the account cannot pay for (amount plus any USDC-paid gas). */
export async function assertCanPay(deps: ApprovalDeps, account: Address, amount: bigint, fee: NetworkFee) {
  const required = amount + BigInt(fee.maxChargeMinor);
  const balance = await deps.readers[0]!.usdcBalance(account);
  if (balance < required) {
    throw new DomainError(
      "APPROVAL_REQUIRED",
      `insufficient USDC: the account holds ${balance} and needs ${required} (amount plus the most gas can cost, minor units)`,
      { reason: "INSUFFICIENT_BALANCE", balanceMinor: balance.toString(), requiredMinor: required.toString() },
    );
  }
}

/** Gas and sponsorship check for a returned envelope, with the live base fee in CHAIN mode. */
export async function envelopeGasProblem(
  deps: ApprovalDeps,
  op: EnvelopeGasFields,
  allowSponsored: boolean,
): Promise<string | null> {
  const policy = deps.gas ?? FIXED_GAS;
  return checkEnvelopeGas(op, policy, {
    paymaster: deps.deployment.paymaster,
    allowSponsored,
    currentBaseFee: policy.mode === "CHAIN" ? await deps.readers[0]!.baseFee() : undefined,
  });
}

export const DUAL_CONTROL_DOMAIN = "Passround.DualControl.v1";

export function dualControlChallenge(opHash: Hex): Hex {
  return keccak256(concat([toBytes(DUAL_CONTROL_DOMAIN), opHash]));
}

// ------------------------------------------------------------ credentials

export async function registerPasskeyCredential(
  pool: pg.Pool,
  tenantId: string,
  cred: PasskeyPublicKey & {
    smartAccount: Address | null;
    role: "PARTICIPANT" | "DUAL_CONTROL_APPROVER";
    rpId: string;
  },
): Promise<void> {
  await withTenantTx(pool, tenantId, (c) =>
    c.query(
      `INSERT INTO passkey_credentials (tenant_id, credential_id, smart_account, role, qx, qy, rp_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        tenantId,
        cred.credentialId,
        cred.smartAccount ? hexToBuf(getAddress(cred.smartAccount)) : null,
        cred.role,
        hexToBuf(cred.qx),
        hexToBuf(cred.qy),
        cred.rpId,
      ],
    ),
  );
}

interface CredentialRow {
  credential_id: string;
  qx: Buffer;
  qy: Buffer;
  sign_count: string;
  rp_id: string;
}

async function credentialsFor(
  c: Tx,
  tenantId: string,
  where: { account?: Address; role: string },
): Promise<CredentialRow[]> {
  const r = await c.query<CredentialRow>(
    `SELECT credential_id, qx, qy, sign_count, rp_id FROM passkey_credentials
     WHERE tenant_id = $1 AND role = $2 AND ($3::bytea IS NULL OR smart_account = $3) FOR UPDATE`,
    [tenantId, where.role, where.account ? hexToBuf(getAddress(where.account)) : null],
  );
  return r.rows;
}

// -------------------------------------------------------------- snapshot

export interface Freshness {
  fresh: boolean;
  reason?: "MAPPING_CHANGED" | "MAPPING_NOT_ACTIVE" | "REGISTRY_NOT_CURRENT" | "PROVIDER_DISAGREEMENT";
  current?: { version: string; walletFingerprint: string | null; status: string };
  approved: { version: string; walletFingerprint: string };
}

/** INV-11: the approved mapping version must still be current offchain AND on every chain reader. */
export async function checkMappingFreshness(c: Tx, deps: ApprovalDeps, intent: IntentRecord): Promise<Freshness> {
  const approved = {
    version: intent.terms.recipientMappingVersion.toString(),
    walletFingerprint: walletFingerprint(intent.terms.recipient),
  };
  const m = await getMapping(c, intent.tenantId, intent.recipientMappingId);
  if (intent.mode === "TRANSFER") {
    // DR-0007: no binding exists; the approval names the exact address and nothing can rebind it.
    const ok = !!m && m.status !== "REVOKED";
    return {
      fresh: ok,
      reason: ok ? undefined : "MAPPING_NOT_ACTIVE",
      current: m ? { version: "0", walletFingerprint: approved.walletFingerprint, status: m.status } : undefined,
      approved,
    };
  }
  if (intent.mode === "RESERVE") {
    // A reservation names no wallet: it stays valid while the identity is not revoked. The wallet is
    // checked against the registry when the sender releases (contract and offchain), not here.
    const ok = !!m && m.status !== "REVOKED";
    return {
      fresh: ok,
      reason: ok ? undefined : "MAPPING_NOT_ACTIVE",
      current: m ? { version: m.version.toString(), walletFingerprint: null, status: m.status } : undefined,
      approved: { version: "0", walletFingerprint: "none" },
    };
  }
  const current = m
    ? {
        version: m.version.toString(),
        walletFingerprint: m.wallet ? walletFingerprint(m.wallet) : null,
        status: m.status,
      }
    : undefined;
  if (!m || m.status !== "ACTIVE") return { fresh: false, reason: "MAPPING_NOT_ACTIVE", current, approved };
  if (m.version !== intent.terms.recipientMappingVersion || m.wallet !== intent.terms.recipient) {
    return { fresh: false, reason: "MAPPING_CHANGED", current, approved };
  }
  const views = await Promise.all(
    deps.readers.map((r) =>
      r.isCurrent(intent.terms.recipientCommitment, intent.terms.recipient, intent.terms.recipientMappingVersion).then(
        (v) => v,
        () => null,
      ),
    ),
  );
  if (views.some((v) => v === null) || new Set(views).size > 1)
    return { fresh: false, reason: "PROVIDER_DISAGREEMENT", current, approved };
  if (views[0] !== true) return { fresh: false, reason: "REGISTRY_NOT_CURRENT", current, approved };
  return { fresh: true, current, approved };
}

const EXPOSURE_STATES = [
  "AUTHORIZED",
  "SUBMITTING",
  "SUBMITTED",
  "UNKNOWN",
  "CONFIRMED",
  "CLAIMABLE",
  "CLAIMED",
  "RESERVED",
  "RELEASABLE",
];
const OPEN_EXPOSURE_STATES = [
  "AUTHORIZED",
  "SUBMITTING",
  "SUBMITTED",
  "UNKNOWN",
  "CLAIMABLE",
  "RESERVED",
  "RELEASABLE",
];

/**
 * Security scan 2026-11-26 F19: a payment counts toward the sender's 24-hour total if it was created or approved in
 * that window. Counting by creation alone let a payment approved from an old draft escape the daily limit.
 */
const IN_DAILY_WINDOW = `(created_at > now() - interval '24 hours' OR EXISTS (
  SELECT 1 FROM intent_events e WHERE e.tenant_id = payment_intents.tenant_id AND e.intent_id = payment_intents.intent_id
    AND e.to_state = 'AUTHORIZED' AND e.created_at > now() - interval '24 hours'))`;

/** What `sender` has put at risk in the last 24 hours (F19), leaving out `except` (the payment being judged). */
export async function senderDailyTotal(c: Tx, tenantId: string, sender: Address, except?: Hex): Promise<bigint> {
  const r = await c.query<{ total: string }>(
    `SELECT coalesce(sum(amount_minor), 0)::text AS total FROM payment_intents
     WHERE tenant_id = $1 AND sender_wallet = $2 AND state = ANY($3) AND ${IN_DAILY_WINDOW}
       AND ($4::bytea IS NULL OR intent_id <> $4)`,
    [tenantId, hexToBuf(sender), EXPOSURE_STATES, except ? hexToBuf(except) : null],
  );
  return BigInt(r.rows[0]?.total ?? 0);
}

/**
 * DR-0047: how much `sender` can pay `recipientWallet` in one payment right now, at most `balance`, judged with the
 * same totals the approval uses. A first payment to that wallet has the lower first-recipient limit.
 */
export async function sendableNow(
  c: Tx,
  tenantId: string,
  sender: Address,
  recipientWallet: Address,
  balance: bigint,
): Promise<bigint> {
  const active = await getActivePolicy(c, tenantId);
  const sum = async (sql: string, params: unknown[]) => BigInt((await c.query(sql, params)).rows[0].total ?? 0);
  const dailyTotal = await senderDailyTotal(c, tenantId, sender);
  const environmentExposure = await sum(
    `SELECT coalesce(sum(amount_minor), 0)::text AS total FROM payment_intents WHERE tenant_id = $1 AND state = ANY($2)`,
    [tenantId, OPEN_EXPOSURE_STATES],
  );
  const prior = await c.query(
    `SELECT 1 FROM payment_intents WHERE tenant_id = $1 AND sender_wallet = $2 AND recipient_wallet = $3
     AND state = ANY($4) LIMIT 1`,
    [tenantId, hexToBuf(sender), hexToBuf(recipientWallet), ["CONFIRMED", "CLAIMABLE", "CLAIMED"]],
  );
  return largestAllowedAmount(active.body, {
    balance,
    isFirstPaymentToRecipient: prior.rowCount === 0,
    senderDailyTotal: dailyTotal,
    environmentExposure,
    frozen: active.frozen,
  });
}

export async function evaluateIntentPolicy(
  c: Tx,
  deps: ApprovalDeps,
  intent: IntentRecord,
): Promise<PolicyDecision & { stale: boolean }> {
  const active = await getActivePolicy(c, intent.tenantId);
  const sum = async (sql: string, params: unknown[]) => BigInt((await c.query(sql, params)).rows[0].total ?? 0);
  const dailyTotal = await senderDailyTotal(c, intent.tenantId, intent.terms.sender, intent.intentId);
  const environmentExposure = await sum(
    `SELECT coalesce(sum(amount_minor), 0)::text AS total FROM payment_intents WHERE tenant_id = $1 AND state = ANY($2) AND intent_id <> $3`,
    [intent.tenantId, OPEN_EXPOSURE_STATES, hexToBuf(intent.intentId)],
  );
  const prior = await c.query(
    `SELECT 1 FROM payment_intents WHERE tenant_id = $1 AND sender_wallet = $2 AND recipient_commitment = $3
     AND state = ANY($4) AND intent_id <> $5 LIMIT 1`,
    [
      intent.tenantId,
      hexToBuf(intent.terms.sender),
      hexToBuf(intent.terms.recipientCommitment),
      ["CONFIRMED", "CLAIMABLE", "CLAIMED"],
      hexToBuf(intent.intentId),
    ],
  );
  const nowUnix = BigInt(Math.floor((deps.now?.() ?? new Date()).getTime() / 1000));
  const decision = evaluatePolicy(active.body, {
    amount: intent.terms.amount,
    // A reservation is escrow until the sender releases it, so policy treats it like a claim escrow.
    // A direct transfer is judged like a direct payment (including the lower first-recipient limit).
    mode: intent.mode === "RESERVE" ? "CLAIM" : intent.mode === "TRANSFER" ? "DIRECT" : intent.mode,
    asset: "USDC",
    chainId: intent.terms.chainId,
    environment: deps.environment,
    recipientCommitment: intent.terms.recipientCommitment,
    isFirstPaymentToRecipient: prior.rowCount === 0,
    senderDailyTotal: dailyTotal,
    environmentExposure,
    expiresInSeconds: intent.terms.expiresAt - nowUnix,
    frozen: active.frozen,
  });
  return { ...decision, stale: decision.policyDigest !== intent.terms.policyDigest };
}

// --------------------------------------------------------------- prepare

export interface PreparedApproval {
  intentId: Hex;
  resourceVersion: number;
  operationDigest: Hex;
  review: ReviewSummary;
  decision: PolicyDecision;
  freshness: Freshness;
  unsignedUserOperation: PackedUserOperation;
  userOpHash: Hex;
  dualControlChallenge: Hex | null;
  networkFee: NetworkFee;
}

async function rejectIntent(c: Tx, intent: IntentRecord, reason: string, payload: Record<string, unknown>) {
  if (["DRAFT", "APPROVAL_REQUIRED", "AUTHORIZED"].includes(intent.state)) {
    await transitionIntent(c, intent.tenantId, intent.intentId, {
      to: "REJECTED",
      eventType: "APPROVAL_INVALIDATED",
      actor: "system:approval",
      reasonCode: reason,
      payload,
    });
  }
}

/**
 * Evaluates policy and freshness, moves DRAFT -> APPROVAL_REQUIRED and returns the complete unsigned
 * envelope (nonce, gas and any sponsorship fields final) with the review decoded from its calldata.
 */
export async function prepareApproval(
  deps: ApprovalDeps,
  tenantId: string,
  intentId: Hex,
  opts: { sponsored?: boolean } = {},
): Promise<PreparedApproval> {
  if (opts.sponsored !== undefined) deps = { ...deps, sponsorship: opts.sponsored };
  // Rejections are committed before the error is raised, so the journal records them (INV-12).
  const out = await withTenantTx(deps.pool, tenantId, async (c): Promise<PreparedApproval | DomainError> => {
    let intent = await getIntent(c, tenantId, intentId, true);
    if (!intent) throw new DomainError("NOT_FOUND", "intent not found");
    if (intent.state !== "DRAFT" && intent.state !== "APPROVAL_REQUIRED") {
      throw new DomainError("APPROVAL_REQUIRED", `intent is ${intent.state}; no approval can be prepared`, {
        state: intent.state,
      });
    }
    const freshness = await checkMappingFreshness(c, deps, intent);
    const decision = await evaluateIntentPolicy(c, deps, intent);
    if (!freshness.fresh || decision.stale) {
      await rejectIntent(c, intent, "APPROVAL_SNAPSHOT_STALE", { freshness, policyStale: decision.stale });
      return new DomainError("APPROVAL_SNAPSHOT_STALE", "mapping or policy changed; a new request is required", {
        freshness,
      });
    }
    if (decision.outcome === "DENY") {
      await rejectIntent(c, intent, "POLICY_DENIED", { reasons: decision.reasons });
      return new DomainError("POLICY_DENIED", "policy denied the payment", { reasons: decision.reasons });
    }
    if (intent.state === "DRAFT") {
      intent = await transitionIntent(c, tenantId, intentId, {
        to: "APPROVAL_REQUIRED",
        eventType: "POLICY_EVALUATED",
        actor: "system:policy",
        payload: { outcome: decision.outcome, reasons: decision.reasons, policyVersion: decision.policyVersion },
      });
    }
    const plan = buildCallPlan(intent);
    const nonce = await deps.readers[0]!.entryPointNonce(intent.terms.sender);
    // Gas and sponsorship are final before review and signing (TDD 8.1); the account must cover them.
    const gas = await envelopeGasFor(deps);
    await assertCanPay(deps, intent.terms.sender, intent.terms.amount, gas.fee);
    const op: PackedUserOperation = {
      sender: intent.terms.sender,
      nonce,
      initCode: "0x",
      callData: plan.callData,
      ...gas.fields,
      signature: "0x",
    };
    const hash = userOpHash(op, deps.deployment.entryPoint, deps.deployment.chainId);
    return {
      intentId,
      resourceVersion: intent.rowVersion,
      operationDigest: intent.operationDigest,
      review: decodeReview(op.callData, deps.deployment, intent),
      decision,
      freshness,
      unsignedUserOperation: op,
      userOpHash: hash,
      dualControlChallenge: decision.outcome === "DUAL_CONTROL" ? dualControlChallenge(hash) : null,
      networkFee: gas.fee,
    };
  });
  if (out instanceof DomainError) throw out;
  return out;
}

// ---------------------------------------------------------------- submit

export interface ApprovalSubmission {
  signedUserOperation: PackedUserOperation;
  expectedResourceVersion: number;
  dualControlAssertion?: { credentialId: string; assertion: WebAuthnAssertion };
}

export interface ApprovalResult {
  intent: IntentRecord;
  userOpHash: Hex;
  envelopeDigest: Hex;
  idempotent: boolean;
}

function reject(reason: string, detail: Record<string, unknown> = {}): never {
  throw new DomainError("APPROVAL_REQUIRED", `approval rejected: ${reason}`, { reason, ...detail });
}

export async function submitApproval(
  deps: ApprovalDeps,
  tenantId: string,
  intentId: Hex,
  sub: ApprovalSubmission,
): Promise<ApprovalResult> {
  const op = sub.signedUserOperation;
  const hash = userOpHash(op, deps.deployment.entryPoint, deps.deployment.chainId);
  const out = await withTenantTx(deps.pool, tenantId, async (c): Promise<ApprovalResult | DomainError> => {
    const intent = await getIntent(c, tenantId, intentId, true);
    if (!intent) throw new DomainError("NOT_FOUND", "intent not found");
    if (intent.state === "AUTHORIZED" && intent.signedUserOperationHash === hash) {
      return { intent, userOpHash: hash, envelopeDigest: envelopeDigest(op), idempotent: true };
    }
    if (intent.state !== "APPROVAL_REQUIRED") reject(`intent is ${intent.state}`);
    if (sub.expectedResourceVersion !== intent.rowVersion) {
      throw new DomainError("VERSION_CONFLICT", "intent changed since review", { resourceVersion: intent.rowVersion });
    }
    const nowUnix = BigInt(Math.floor((deps.now?.() ?? new Date()).getTime() / 1000));
    if (nowUnix >= intent.terms.expiresAt) {
      await transitionIntent(c, tenantId, intentId, {
        to: "EXPIRED",
        eventType: "APPROVAL_EXPIRED",
        actor: "system:approval",
      });
      return new DomainError("APPROVAL_REQUIRED", "approval rejected: authorization expired", { reason: "EXPIRED" });
    }
    const freshness = await checkMappingFreshness(c, deps, intent);
    // F19: one approval per sender at a time, so two approvals cannot both read the daily total before either counts.
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `approval:${tenantId}:${intent.terms.sender.toLowerCase()}`,
    ]);
    const decision = await evaluateIntentPolicy(c, deps, intent);
    if (!freshness.fresh || decision.stale) {
      await rejectIntent(c, intent, "APPROVAL_SNAPSHOT_STALE", { freshness, policyStale: decision.stale });
      return new DomainError("APPROVAL_SNAPSHOT_STALE", "mapping or policy changed; request a new approval", {
        freshness,
      });
    }
    if (decision.outcome === "DENY") {
      await rejectIntent(c, intent, "POLICY_DENIED", { reasons: decision.reasons });
      return new DomainError("POLICY_DENIED", "policy denied the payment", { reasons: decision.reasons });
    }

    // Envelope identity: exact sender, no factory, exact batch decoded back to this intent's digest.
    if (getAddress(op.sender) !== getAddress(intent.terms.sender)) reject("sender account mismatch");
    if (op.initCode !== "0x") reject("unexpected factory/initCode");
    const feeProblem = await envelopeGasProblem(deps, op, true);
    if (feeProblem) reject(feeProblem);
    const review = decodeReview(op.callData, deps.deployment, intent);
    if (review.operationDigest !== intent.operationDigest) reject("call batch is for a different operation");
    const plan = buildCallPlan(intent);
    if (op.callData.toLowerCase() !== plan.callData.toLowerCase()) reject("call batch differs from the canonical plan");
    const expectedNonce = await deps.readers[0]!.entryPointNonce(intent.terms.sender);
    if (op.nonce !== expectedNonce) reject("account nonce mismatch", { expected: expectedNonce.toString() });

    // WebAuthn ceremony over the exact userOpHash.
    let assertion: WebAuthnAssertion;
    try {
      assertion = decodeAssertion(op.signature);
    } catch {
      reject("signature is not a WebAuthn assertion");
    }
    const creds = await credentialsFor(c, tenantId, { account: intent.terms.sender, role: "PARTICIPANT" });
    const onchainKey = await deps.readers[0]!.accountKey(intent.terms.sender);
    let verified: { credentialId: string; signCount: number } | null = null;
    let lastReason = "NO_CREDENTIAL";
    for (const cr of creds) {
      const key = { credentialId: cr.credential_id, qx: bufToHex(cr.qx), qy: bufToHex(cr.qy) };
      if (!onchainKey || onchainKey.qx !== key.qx || onchainKey.qy !== key.qy) {
        lastReason = "ACCOUNT_KEY_MISMATCH";
        continue;
      }
      // DR-0041: each passkey is checked on the host it was made for, and only there.
      const host = rpOfCredential(deps.rp, cr.rp_id);
      if (!host) {
        lastReason = "RP_ID_MISMATCH";
        continue;
      }
      const v = verifyAssertion(assertion, {
        challenge: hash,
        ...host,
        key,
        previousSignCount: Number(cr.sign_count),
        requireUV: true,
      });
      if (v.ok) {
        verified = { credentialId: cr.credential_id, signCount: v.signCount! };
        break;
      }
      lastReason = v.reason!;
    }
    if (!verified) reject(lastReason);

    // Stronger decision: a distinct dual-control approver passkey over the same envelope.
    let dualControl: Record<string, unknown> | null = null;
    if (decision.outcome === "DUAL_CONTROL") {
      const dc = sub.dualControlAssertion;
      if (!dc) reject("dual control approval required");
      const approvers = await credentialsFor(c, tenantId, { role: "DUAL_CONTROL_APPROVER" });
      const ap = approvers.find((a) => a.credential_id === dc.credentialId);
      if (!ap || ap.credential_id === verified.credentialId)
        reject("dual control approver is not a distinct registered approver");
      const apHost = rpOfCredential(deps.rp, ap.rp_id);
      if (!apHost) reject("dual control RP_ID_MISMATCH");
      const v = verifyAssertion(dc.assertion, {
        challenge: dualControlChallenge(hash),
        ...apHost,
        key: { credentialId: ap.credential_id, qx: bufToHex(ap.qx), qy: bufToHex(ap.qy) },
        previousSignCount: Number(ap.sign_count),
        requireUV: true,
      });
      if (!v.ok) reject(`dual control ${v.reason}`);
      await c.query("UPDATE passkey_credentials SET sign_count = $3 WHERE tenant_id = $1 AND credential_id = $2", [
        tenantId,
        ap.credential_id,
        v.signCount,
      ]);
      dualControl = { approverCredentialId: ap.credential_id, signCount: v.signCount };
    }

    // Independent onchain checks: ERC-1271 over the hash and a no-state-change execution simulation.
    const sigOk = await deps.readers[0]!.isValidSignature(intent.terms.sender, hash, op.signature);
    if (!sigOk) reject("account rejected the passkey signature (ERC-1271)");
    const sim = await deps.readers[0]!.simulateAccountCall(intent.terms.sender, op.callData);
    if (!sim.ok) reject(`execution simulation failed: ${sim.error}`);

    const envDigest = envelopeDigest(op);
    await c.query("UPDATE passkey_credentials SET sign_count = $3 WHERE tenant_id = $1 AND credential_id = $2", [
      tenantId,
      verified.credentialId,
      verified.signCount,
    ]);
    await c.query(
      `INSERT INTO approvals (tenant_id, intent_id, smart_account, user_op_hash, signed_user_op, envelope_digest, account_nonce,
         call_plan_digest, credential_id, sign_count, policy_decision, dual_control, verification, expires_at_unix)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        tenantId,
        hexToBuf(intentId),
        hexToBuf(intent.terms.sender),
        hexToBuf(hash),
        hexToBuf(encodeUserOp(op)),
        hexToBuf(envDigest),
        op.nonce.toString(),
        hexToBuf(plan.callPlanDigest),
        verified.credentialId,
        verified.signCount,
        decision.outcome,
        dualControl ? JSON.stringify(dualControl) : null,
        JSON.stringify({
          webauthn: "OK",
          erc1271: "OK",
          simulation: "OK",
          freshness: "OK",
          policyDigest: decision.policyDigest,
        }),
        intent.terms.expiresAt.toString(),
      ],
    );
    const updated = await transitionIntent(c, tenantId, intentId, {
      to: "AUTHORIZED",
      eventType: "APPROVAL_VERIFIED",
      actor: `passkey:${verified.credentialId}`,
      signedUserOperationHash: hash,
      payload: { userOpHash: hash, envelopeDigest: envDigest, policyOutcome: decision.outcome },
    });
    return { intent: updated, userOpHash: hash, envelopeDigest: envDigest, idempotent: false };
  });
  if (out instanceof DomainError) throw out;
  return out;
}

/** Loads the persisted byte-identical envelope for relay (M04) and re-verifies its identity. */
export async function loadAuthorizedEnvelope(
  c: Tx,
  tenantId: string,
  intentId: Hex,
): Promise<{ op: PackedUserOperation; userOpHash: Hex }> {
  const r = await c.query<{ signed_user_op: Buffer; user_op_hash: Buffer; envelope_digest: Buffer }>(
    "SELECT signed_user_op, user_op_hash, envelope_digest FROM approvals WHERE tenant_id = $1 AND intent_id = $2",
    [tenantId, hexToBuf(intentId)],
  );
  const row = r.rows[0];
  if (!row) throw new DomainError("APPROVAL_REQUIRED", "no stored approval");
  const { decodeUserOp } = await import("@passround/chain");
  const op = decodeUserOp(bufToHex(row.signed_user_op));
  if (envelopeDigest(op) !== bufToHex(row.envelope_digest))
    throw new DomainError("CHAIN_EVIDENCE_MISMATCH", "stored envelope corrupted");
  return { op, userOpHash: bufToHex(row.user_op_hash) };
}
