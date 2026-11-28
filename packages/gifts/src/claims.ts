// Claims (M05 step 4): start (a single-use passkey challenge), eligibility (02-TDD.md 6: rules + signals + the
// token's policy), a 10-minute ticket from the compliance signer, and the claim operation the receiver signs.
// Final refusals ("Send it back", a declared excluded country, under 18) refund the slot to the sender at once with a
// signed verdict. Only country codes and booleans are stored; never an IP.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { toHex, type Address, type Hex } from "viem";
import { claimCallData, refundIneligibleData, type WebAuthnAssertion } from "@passround/chain";
import {
  claimTicketTypedData,
  evaluate,
  identityCommitment,
  isCountryCode,
  normalizeSignalCountry,
  reasonHash,
  verdictTypedData,
  type EligibilityReason,
  type EligibilityResult,
  type FinalReason,
} from "@passround/eligibility";
import { consumeChallengeOnce, withTenantTx } from "@passround/domain";
import { CHANNEL_CODES, chatCommitment, linkCommitment } from "./draft.ts";
import { accountFor, buildUserOp, relayCall, serializeOp, verifyOpPasskey } from "./ops.ts";
import { GiftError, type GiftChannel, type GiftDeps, type P256Key } from "./types.ts";

/** Who is claiming, as the channel adapter verified it (signed platform data; chat membership checked there). */
export interface ClaimPrincipal {
  channel: GiftChannel;
  platformUserId: string;
  /** The chat the adapter saw the claimer in (for chat gifts). */
  chatRef?: string;
  /** The secret from a link gift's URL fragment (for link gifts). */
  linkSecret?: Hex;
}

export interface ClaimTarget {
  giftId: Hex;
  slot: number;
  principal: ClaimPrincipal;
}

export interface EligibilityInput extends ClaimTarget {
  declaredCountry: string;
  declaredAdult: boolean;
  /** The edge's country signal (Cloudflare CF-IPCountry); the IP itself is never passed in. */
  signalCountry: string | null;
  /** Needed for an eligible claim: the receiver's passkey key, the start token and the assertion over it. */
  passkey?: { key: P256Key; token: string; assertion: WebAuthnAssertion };
}

export interface EligibilityOutcome {
  result: EligibilityResult;
  reason: EligibilityReason;
  ticket?: { giftId: Hex; slot: number; recipient: Address; identity: Hex; validUntil: number; nonce: Hex };
  signature?: Hex;
  /** For an eligible claim: the operation the receiver signs next (submitApproval). */
  claim?: { approvalId: string; userOpHash: Hex };
  /** For a final refusal: the verdict refund transaction. */
  refundTx?: Hex;
}

const CHALLENGE_TTL_S = 300;
const ATTEMPTS_PER_HOUR = 20;
const TICKET_LIFETIME_S = 600n;
const APPROVAL_TTL_MS = 10 * 60 * 1000;

interface GiftRow {
  gift_id: Hex;
  status: string;
  asset: Address;
  slots: number;
  not_before: Date;
  expires_at: Date;
  audience_kind: "person" | "chat" | "link";
  audience_commitment: Hex;
}

async function loadGift(d: GiftDeps, giftId: Hex): Promise<GiftRow> {
  if (!/^0x[0-9a-f]{64}$/.test(giftId)) throw new GiftError("NOT_FOUND", "no such gift", 404);
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<GiftRow>(
      `SELECT gift_id, status, asset, slots, not_before, expires_at, audience_kind, audience_commitment
         FROM gifts WHERE tenant_id = $1 AND gift_id = $2`,
      [d.tenantId, giftId],
    ),
  );
  const g = r.rows[0];
  if (!g || g.status === "DRAFT" || g.status === "APPROVED") throw new GiftError("NOT_FOUND", "no such gift", 404);
  return g;
}

// ------------------------------------------------------------------ challenge tokens

function mac(d: GiftDeps, giftId: Hex, body: string): string {
  return createHmac("sha256", Buffer.from(d.challengeKey.slice(2), "hex"))
    .update(`gift-claim|${d.tenantId}|${giftId}|${body}`)
    .digest("base64url");
}

/** The WebAuthn challenge a token stands for. */
export function challengeOf(token: string): Hex {
  return toHex(createHash("sha256").update(token).digest());
}

/** Starts a claim: a single-use, 5-minute token whose hash is the passkey challenge. */
export async function startClaim(
  d: GiftDeps,
  giftId: Hex,
): Promise<{ token: string; challenge: Hex; expiresAt: string }> {
  await loadGift(d, giftId);
  const exp = Date.now() + CHALLENGE_TTL_S * 1000;
  const body = `${exp}.${randomBytes(16).toString("base64url")}`;
  const token = `${body}.${mac(d, giftId, body)}`;
  return { token, challenge: challengeOf(token), expiresAt: new Date(exp).toISOString() };
}

async function checkToken(d: GiftDeps, giftId: Hex, token: string): Promise<void> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new GiftError("BAD_PASSKEY", "invalid claim token", 401);
  const body = `${parts[0]}.${parts[1]}`;
  const want = Buffer.from(mac(d, giftId, body));
  const got = Buffer.from(parts[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got))
    throw new GiftError("BAD_PASSKEY", "invalid claim token", 401);
  if (!(Number(parts[0]) > Date.now())) throw new GiftError("BAD_PASSKEY", "the claim token has expired", 401);
  const fresh = await withTenantTx(d.pool, d.tenantId, (c) =>
    consumeChallengeOnce(c, "gift-claim", token, CHALLENGE_TTL_S),
  );
  if (!fresh) throw new GiftError("BAD_PASSKEY", "this claim token was already used", 401);
}

// ------------------------------------------------------------------ audience, identity, window

function identityOf(d: GiftDeps, p: ClaimPrincipal): Hex {
  return identityCommitment(CHANNEL_CODES[p.channel], p.platformUserId, d.identitySalt);
}

function checkAudience(d: GiftDeps, g: GiftRow, p: ClaimPrincipal, identity: Hex) {
  const want = g.audience_commitment.toLowerCase();
  const ok =
    g.audience_kind === "person"
      ? identity.toLowerCase() === want
      : g.audience_kind === "chat"
        ? !!p.chatRef && chatCommitment(p.channel, p.chatRef, d.identitySalt) === want
        : !!p.linkSecret && linkCommitment(p.linkSecret) === want;
  if (!ok) throw new GiftError("NOT_IN_AUDIENCE", "this gift is for someone else", 403);
}

async function checkIdentityAndRate(d: GiftDeps, giftId: Hex, identity: Hex) {
  const r = await withTenantTx(d.pool, d.tenantId, async (c) => {
    const taken = await c.query(
      `SELECT 1 FROM gift_slots WHERE tenant_id = $1 AND gift_id = $2 AND identity_commitment = $3
       UNION ALL
       SELECT 1 FROM eligibility_checks WHERE tenant_id = $1 AND gift_id = $2 AND identity_commitment = $3
          AND result = 'INELIGIBLE_FINAL'`,
      [d.tenantId, giftId, identity],
    );
    const recent = await c.query<{ n: string }>(
      `SELECT count(*) AS n FROM eligibility_checks
        WHERE tenant_id = $1 AND identity_commitment = $2 AND created_at > now() - interval '1 hour'`,
      [d.tenantId, identity],
    );
    return { taken: (taken.rowCount ?? 0) > 0, recent: Number(recent.rows[0]!.n) };
  });
  if (r.taken) throw new GiftError("ALREADY_TAKEN", "you already have a slot of this gift", 409);
  if (r.recent >= ATTEMPTS_PER_HOUR) throw new GiftError("RATE_LIMITED", "too many attempts; try again later", 429);
}

const chainTime = async (d: GiftDeps) => (await d.publicClient.getBlock()).timestamp;

/** Loads the gift and runs every check that does not depend on the receiver's answers. */
async function precheck(d: GiftDeps, t: ClaimTarget): Promise<{ g: GiftRow; identity: Hex; now: bigint }> {
  if (!Number.isInteger(t.slot) || t.slot < 0 || t.slot > 49)
    throw new GiftError("INVALID_REQUEST", "slot must be 0 to 49");
  const g = await loadGift(d, t.giftId);
  if (t.slot >= g.slots) throw new GiftError("NOT_OPEN", "this gift has no such slot", 409);
  const identity = identityOf(d, t.principal);
  checkAudience(d, g, t.principal, identity);
  await checkIdentityAndRate(d, g.gift_id, identity);
  const now = await chainTime(d);
  if (now > BigInt(Math.floor(g.expires_at.getTime() / 1000)))
    throw new GiftError("EXPIRED", "this gift has expired", 410);
  const open = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(`SELECT 1 FROM gift_slots WHERE tenant_id = $1 AND gift_id = $2 AND slot = $3 AND state = 'OPEN'`, [
      d.tenantId,
      g.gift_id,
      t.slot,
    ]),
  );
  if (open.rowCount !== 1) throw new GiftError("NOT_OPEN", "this slot is taken", 409);
  return { g, identity, now };
}

// ------------------------------------------------------------------ outcomes

interface CheckRow {
  declaredCountry: string | null;
  declaredAdult: boolean | null;
  signal: string | null;
  policy: { authorized: boolean | null; paused: boolean } | null;
}

async function record(
  d: GiftDeps,
  t: ClaimTarget,
  identity: Hex,
  row: CheckRow,
  result: EligibilityResult,
  reason: EligibilityReason,
) {
  await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `INSERT INTO eligibility_checks (tenant_id, gift_id, slot, identity_commitment, declared_country, declared_adult,
          signal_country, policy_authorized, token_paused, result, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        d.tenantId,
        t.giftId,
        t.slot,
        identity,
        row.declaredCountry,
        row.declaredAdult,
        row.signal,
        row.policy?.authorized ?? null,
        row.policy?.paused ?? null,
        result,
        reason,
      ],
    ),
  );
  d.log?.("gift.eligibility", { giftId: t.giftId, slot: t.slot, result, reason });
}

async function finalRefund(
  d: GiftDeps,
  t: ClaimTarget,
  identity: Hex,
  row: CheckRow,
  reason: FinalReason,
): Promise<EligibilityOutcome> {
  await checkRefusalCap(d, t.giftId);
  const verdict = {
    giftId: t.giftId,
    slot: t.slot,
    identity,
    reason: reasonHash(reason),
    issuedAt: await chainTime(d),
  };
  const sig = await d.compliance.signTypedData(
    verdictTypedData({ chainId: d.chainId, verifyingContract: d.addresses.vault }, verdict),
  );
  const refundTx = await relayCall(d, refundIneligibleData(verdict, sig, d.builderCode));
  // Recorded only once the refund went through, so a failed relay never locks the identity out.
  await record(d, t, identity, row, "INELIGIBLE_FINAL", reason);
  return { result: "INELIGIBLE_FINAL", reason, refundTx };
}

/**
 * Refusals need no passkey, so one gift accepts at most half its slots (at least one) as refusals; after that the
 * slot stays open for others and goes back to the sender at expiry anyway. Gifts to one person are not capped.
 */
async function checkRefusalCap(d: GiftDeps, giftId: Hex): Promise<void> {
  const r = await withTenantTx(d.pool, d.tenantId, async (c) => {
    const g = await c.query<{ slots: number; audience_kind: string }>(
      `SELECT slots, audience_kind FROM gifts WHERE tenant_id = $1 AND gift_id = $2`,
      [d.tenantId, giftId],
    );
    const n = await c.query<{ n: string }>(
      `SELECT count(*) AS n FROM eligibility_checks
        WHERE tenant_id = $1 AND gift_id = $2 AND result = 'INELIGIBLE_FINAL'`,
      [d.tenantId, giftId],
    );
    return { gift: g.rows[0], refusals: Number(n.rows[0]!.n) };
  });
  if (!r.gift || r.gift.audience_kind === "person") return;
  const cap = Math.max(1, Math.floor(r.gift.slots / 2));
  if (r.refusals >= cap)
    throw new GiftError("RATE_LIMITED", "this gift has had too many refusals; try again later", 429);
}

/** "Send it back": a final decline that refunds the slot to the sender. No passkey is needed. */
export async function declineGift(d: GiftDeps, t: ClaimTarget): Promise<EligibilityOutcome> {
  const { identity } = await precheck(d, t);
  return finalRefund(
    d,
    t,
    identity,
    { declaredCountry: null, declaredAdult: null, signal: null, policy: null },
    "DECLINED",
  );
}

/** Runs the eligibility rules for one claim attempt and acts on the answer. */
export async function checkEligibility(d: GiftDeps, input: EligibilityInput): Promise<EligibilityOutcome> {
  if (!isCountryCode(input.declaredCountry)) throw new GiftError("INVALID_REQUEST", "unknown country code");
  const { g, identity, now } = await precheck(d, input);
  if (now < BigInt(Math.floor(g.not_before.getTime() / 1000)))
    throw new GiftError("NOT_UNLOCKED", `this gift opens at ${g.not_before.toISOString()}`, 409);

  const signal = normalizeSignalCountry(input.signalCountry);
  const config = { excluded: d.excludedCountries, allowUnknownSignal: d.allowUnknownSignal };
  const base = {
    declined: false,
    declaredCountry: input.declaredCountry,
    declaredAdult: input.declaredAdult,
    signalCountry: signal,
  };
  const row: CheckRow = {
    declaredCountry: input.declaredCountry.toUpperCase(),
    declaredAdult: input.declaredAdult,
    signal,
    policy: null,
  };
  // Final answers and signal retries do not depend on the receiver's account, so they need no passkey.
  const pre = evaluate({ ...base, policyAuthorized: null, paused: false }, config);
  if (pre.result === "INELIGIBLE_FINAL") return finalRefund(d, input, identity, row, pre.reason as FinalReason);
  // Country-signal retries do not depend on the account either.
  if (pre.result === "RETRY") {
    await record(d, input, identity, row, pre.result, pre.reason);
    return { result: pre.result, reason: pre.reason };
  }

  if (!input.passkey) throw new GiftError("BAD_PASSKEY", "a passkey is needed to claim", 401);
  await checkToken(d, g.gift_id, input.passkey.token);
  const account = await accountFor(d, input.passkey.key);
  await verifyOpPasskey(
    d,
    account.address,
    account.initCode,
    challengeOf(input.passkey.token),
    input.passkey.assertion,
  );

  const asset = d.assets.byAddress(g.asset);
  row.policy = asset ? await asset.policy(account.address) : { authorized: null, paused: false };
  const v = evaluate({ ...base, policyAuthorized: row.policy.authorized, paused: row.policy.paused }, config);
  await record(d, input, identity, row, v.result, v.reason);
  if (v.result !== "ELIGIBLE") return { result: v.result, reason: v.reason };

  const ticket = {
    giftId: g.gift_id,
    slot: input.slot,
    recipient: account.address,
    identity,
    validUntil: now + TICKET_LIFETIME_S,
    nonce: toHex(randomBytes(32)),
  };
  const signature = await d.compliance.signTypedData(
    claimTicketTypedData({ chainId: d.chainId, verifyingContract: d.addresses.vault }, ticket),
  );
  const callData = claimCallData(d.addresses.vault, ticket, signature, d.builderCode);
  const { op, hash } = await buildUserOp(d, account.address, account.initCode, callData);
  const approvalId = randomBytes(16).toString("base64url");
  await withTenantTx(d.pool, d.tenantId, async (c) => {
    await c.query(
      `INSERT INTO tickets (tenant_id, nonce, gift_id, slot, recipient_account, identity_commitment, valid_until)
       VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7))`,
      [d.tenantId, ticket.nonce, g.gift_id, input.slot, account.address, identity, Number(ticket.validUntil)],
    );
    await c.query(
      `INSERT INTO gift_approvals (tenant_id, approval_id, gift_id, kind, user_op, user_op_hash, state, expires_at)
       VALUES ($1,$2,$3,'CLAIM',$4,$5,'PENDING',$6)`,
      [
        d.tenantId,
        approvalId,
        g.gift_id,
        JSON.stringify(serializeOp(op)),
        hash,
        new Date(Date.now() + APPROVAL_TTL_MS),
      ],
    );
  });
  return {
    result: v.result,
    reason: v.reason,
    ticket: { ...ticket, validUntil: Number(ticket.validUntil) },
    signature,
    claim: { approvalId, userOpHash: hash },
  };
}
