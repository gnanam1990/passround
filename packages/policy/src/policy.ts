// Deterministic payment policy (FR-10, NFR-07, T-021, T-022). Pure function of an immutable,
// content-addressed policy snapshot and explicit inputs. Model output, UI flags or chat text are not
// inputs and cannot change a decision. The policy digest is bound into every operation digest.
import { keccak256, toBytes, type Hex } from "viem";
import type pg from "pg";
import { bufToHex, DomainError, hexToBuf, withTenantTx, type Tx } from "@passround/domain";

export interface PolicyBody {
  schema: "passround.policy.v1";
  version: number;
  environment: "local" | "base-sepolia" | "base-mainnet";
  chainId: string;
  asset: "USDC";
  allowedModes: ("DIRECT" | "CLAIM")[];
  limits: {
    perIntentMaxMinor: string;
    dailySenderMaxMinor: string;
    firstRecipientMaxMinor: string;
    stepUpThresholdMinor: string;
    dualControlThresholdMinor: string;
    environmentExposureCapMinor: string;
  };
  maxExpirySeconds: number;
  blockedRecipientCommitments: Hex[];
}

export type PolicyOutcome = "ALLOW" | "STEP_UP" | "DUAL_CONTROL" | "DENY";

/** Reason codes are stable; `DENIAL_CATALOG` maps them to display text that leaks no thresholds. */
export type ReasonCode =
  | "TENANT_FROZEN"
  | "UNSUPPORTED_ROUTE"
  | "MODE_NOT_ALLOWED"
  | "RECIPIENT_NOT_ALLOWED"
  | "LIMIT_PER_INTENT"
  | "LIMIT_DAILY"
  | "EXPOSURE_CAP"
  | "EXPIRY_TOO_FAR"
  | "FIRST_RECIPIENT_LIMIT"
  | "FIRST_RECIPIENT"
  | "HIGH_VALUE"
  | "DUAL_CONTROL_VALUE";

export const DENIAL_CATALOG: Record<ReasonCode, { severity: "DENY" | "STEP_UP"; display: string }> = {
  TENANT_FROZEN: { severity: "DENY", display: "Payments are temporarily paused by your organization." },
  UNSUPPORTED_ROUTE: { severity: "DENY", display: "This asset or network is not supported for this account." },
  MODE_NOT_ALLOWED: { severity: "DENY", display: "This payment type is not available for this account." },
  RECIPIENT_NOT_ALLOWED: { severity: "DENY", display: "This recipient cannot receive payments from this account." },
  LIMIT_PER_INTENT: { severity: "DENY", display: "This payment exceeds a limit set by your organization." },
  LIMIT_DAILY: { severity: "DENY", display: "This payment exceeds your daily limit." },
  EXPOSURE_CAP: { severity: "DENY", display: "Payments are at capacity right now. Try again later." },
  EXPIRY_TOO_FAR: { severity: "DENY", display: "Choose an earlier expiry for this payment." },
  FIRST_RECIPIENT_LIMIT: { severity: "DENY", display: "First payments to a new recipient have a lower limit." },
  FIRST_RECIPIENT: { severity: "STEP_UP", display: "First payment to this recipient: confirm with your passkey." },
  HIGH_VALUE: { severity: "STEP_UP", display: "Higher-value payment: confirm with your passkey." },
  DUAL_CONTROL_VALUE: { severity: "STEP_UP", display: "This payment also needs approval from a second approver." },
};

export interface PolicyInput {
  amount: bigint;
  mode: "DIRECT" | "CLAIM";
  asset: string;
  chainId: bigint;
  environment: string;
  recipientCommitment: Hex;
  isFirstPaymentToRecipient: boolean;
  senderDailyTotal: bigint;
  environmentExposure: bigint;
  expiresInSeconds: bigint;
  frozen: boolean;
}

export interface PolicyDecision {
  outcome: PolicyOutcome;
  reasons: ReasonCode[];
  policyDigest: Hex;
  policyVersion: number;
}

/** Canonical JSON: sorted keys, no whitespace. Changing any field changes the digest. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

export function policyDigest(body: PolicyBody): Hex {
  return keccak256(toBytes(`Passround.Policy.v1|${canonicalJson(body)}`));
}

export function evaluatePolicy(body: PolicyBody, input: PolicyInput): PolicyDecision {
  const deny: ReasonCode[] = [];
  const step: ReasonCode[] = [];
  const L = body.limits;
  const big = (s: string) => BigInt(s);
  if (input.frozen) deny.push("TENANT_FROZEN");
  if (input.asset !== body.asset || input.chainId !== BigInt(body.chainId) || input.environment !== body.environment) {
    deny.push("UNSUPPORTED_ROUTE");
  }
  if (!body.allowedModes.includes(input.mode)) deny.push("MODE_NOT_ALLOWED");
  if (body.blockedRecipientCommitments.map((h) => h.toLowerCase()).includes(input.recipientCommitment.toLowerCase())) {
    deny.push("RECIPIENT_NOT_ALLOWED");
  }
  if (input.amount > big(L.perIntentMaxMinor)) deny.push("LIMIT_PER_INTENT");
  if (input.senderDailyTotal + input.amount > big(L.dailySenderMaxMinor)) deny.push("LIMIT_DAILY");
  if (input.environmentExposure + input.amount > big(L.environmentExposureCapMinor)) deny.push("EXPOSURE_CAP");
  if (input.expiresInSeconds > BigInt(body.maxExpirySeconds)) deny.push("EXPIRY_TOO_FAR");
  if (input.isFirstPaymentToRecipient && input.amount > big(L.firstRecipientMaxMinor))
    deny.push("FIRST_RECIPIENT_LIMIT");
  const digest = policyDigest(body);
  if (deny.length) return { outcome: "DENY", reasons: deny, policyDigest: digest, policyVersion: body.version };
  if (input.amount >= big(L.dualControlThresholdMinor)) step.push("DUAL_CONTROL_VALUE");
  if (input.amount >= big(L.stepUpThresholdMinor)) step.push("HIGH_VALUE");
  if (input.isFirstPaymentToRecipient) step.push("FIRST_RECIPIENT");
  const outcome: PolicyOutcome = step.includes("DUAL_CONTROL_VALUE")
    ? "DUAL_CONTROL"
    : step.length
      ? "STEP_UP"
      : "ALLOW";
  return { outcome, reasons: step, policyDigest: digest, policyVersion: body.version };
}

/**
 * DR-0047: the largest amount, at most `balance`, that this policy allows in one payment without a second approver.
 * It only sizes a payment the person still reviews and signs; approval evaluates the policy again as always.
 */
export function largestAllowedAmount(
  body: PolicyBody,
  input: {
    balance: bigint;
    isFirstPaymentToRecipient: boolean;
    senderDailyTotal: bigint;
    environmentExposure: bigint;
    frozen: boolean;
  },
): bigint {
  if (input.frozen) return 0n;
  const L = body.limits;
  const caps = [
    input.balance,
    BigInt(L.perIntentMaxMinor),
    BigInt(L.dailySenderMaxMinor) - input.senderDailyTotal,
    BigInt(L.environmentExposureCapMinor) - input.environmentExposure,
    BigInt(L.dualControlThresholdMinor) - 1n,
  ];
  if (input.isFirstPaymentToRecipient) caps.push(BigInt(L.firstRecipientMaxMinor));
  const least = caps.reduce((a, b) => (b < a ? b : a));
  return least > 0n ? least : 0n;
}

// ------------------------------------------------------------- store

/** Least-privilege route scopes (API-CONTRACTS.md authorization matrix, policy/freeze rows). */
export const ROLE_SCOPES: Record<string, readonly string[]> = {
  SECURITY_ADMIN: [
    "policy:write",
    "freeze:write",
    "binding:revoke",
    "audit:export",
    "case:read",
    "case:reconcile",
    "case:write",
  ],
  TENANT_ADMIN: ["policy:write", "freeze:write", "tenant:admin", "binding:revoke", "audit:export", "case:read"],
  RECONCILER: ["case:read", "case:reconcile", "case:write", "receipt:resend"],
  SUPPORT: ["case:read", "case:write", "receipt:resend"],
  OPERATOR_VIEWER: ["case:read"],
};

export function assertScope(role: string, scope: string): void {
  if (!ROLE_SCOPES[role]?.includes(scope)) throw new DomainError("POLICY_DENIED", `role ${role} lacks ${scope}`);
}

export interface ActivePolicy {
  body: PolicyBody;
  digest: Hex;
  frozen: boolean;
  resourceVersion: number;
}

export async function getActivePolicy(c: Tx, tenantId: string): Promise<ActivePolicy> {
  const r = await c.query<{
    active_policy_digest: Buffer;
    frozen: boolean;
    resource_version: number;
    body: PolicyBody;
  }>(
    `SELECT s.active_policy_digest, s.frozen, s.resource_version, p.body
     FROM tenant_policy_state s JOIN policy_snapshots p ON p.tenant_id = s.tenant_id AND p.policy_digest = s.active_policy_digest
     WHERE s.tenant_id = $1`,
    [tenantId],
  );
  const row = r.rows[0];
  if (!row) throw new DomainError("POLICY_DENIED", "tenant has no active policy");
  return {
    body: row.body,
    digest: bufToHex(row.active_policy_digest),
    frozen: row.frozen,
    resourceVersion: row.resource_version,
  };
}

/** Activates a new immutable snapshot. Append-only audited; requires policy:write and the fresh resource version. */
export async function activatePolicy(
  pool: pg.Pool,
  tenantId: string,
  body: PolicyBody,
  actor: { id: string; role: string; reason: string; expectedResourceVersion: number | null },
): Promise<Hex> {
  assertScope(actor.role, "policy:write");
  if (!actor.reason.trim()) throw new DomainError("INVALID_REQUEST", "a reason is required");
  const digest = policyDigest(body);
  return withTenantTx(pool, tenantId, async (c) => {
    await c.query(
      `INSERT INTO policy_snapshots (tenant_id, policy_digest, policy_version, body, created_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, policy_digest) DO NOTHING`,
      [tenantId, hexToBuf(digest), body.version, JSON.stringify(body), actor.id],
    );
    if (actor.expectedResourceVersion === null) {
      await c.query(`INSERT INTO tenant_policy_state (tenant_id, active_policy_digest) VALUES ($1, $2)`, [
        tenantId,
        hexToBuf(digest),
      ]);
    } else {
      const u = await c.query(
        `UPDATE tenant_policy_state SET active_policy_digest = $2, resource_version = resource_version + 1, updated_at = now()
         WHERE tenant_id = $1 AND resource_version = $3`,
        [tenantId, hexToBuf(digest), actor.expectedResourceVersion],
      );
      if (u.rowCount !== 1) throw new DomainError("VERSION_CONFLICT", "policy state changed; reload and retry");
    }
    await c.query(
      `INSERT INTO policy_config_events (tenant_id, action, policy_digest, actor, actor_role, reason) VALUES ($1, 'POLICY_ACTIVATED', $2, $3, $4, $5)`,
      [tenantId, hexToBuf(digest), actor.id, actor.role, actor.reason],
    );
    return digest;
  });
}

export async function setTenantFrozen(
  pool: pg.Pool,
  tenantId: string,
  frozen: boolean,
  actor: { id: string; role: string; reason: string; expectedResourceVersion: number },
): Promise<void> {
  assertScope(actor.role, "freeze:write");
  if (!actor.reason.trim()) throw new DomainError("INVALID_REQUEST", "a reason is required");
  await withTenantTx(pool, tenantId, async (c) => {
    const u = await c.query(
      `UPDATE tenant_policy_state SET frozen = $2, resource_version = resource_version + 1, updated_at = now()
       WHERE tenant_id = $1 AND resource_version = $3`,
      [tenantId, frozen, actor.expectedResourceVersion],
    );
    if (u.rowCount !== 1) throw new DomainError("VERSION_CONFLICT", "policy state changed; reload and retry");
    await c.query(
      `INSERT INTO policy_config_events (tenant_id, action, actor, actor_role, reason) VALUES ($1, $2, $3, $4, $5)`,
      [tenantId, frozen ? "TENANT_FROZEN" : "TENANT_UNFROZEN", actor.id, actor.role, actor.reason],
    );
  });
}

/** JournalDeps.policyDigest provider: the active snapshot digest is bound into every new operation. */
export async function activePolicyDigest(ctx: { tenantId: string; c: Tx }): Promise<Hex> {
  return (await getActivePolicy(ctx.c, ctx.tenantId)).digest;
}
