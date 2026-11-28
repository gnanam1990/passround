// T-003, T-004, T-005, T-022 — exact passkey approval on a real local ERC-4337 chain.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEventLogs, type Hex } from "viem";
import {
  ClaimVaultArtifact,
  encodeAssertion,
  encodePaymasterAndData,
  packUint128Pair,
  SoftwareAuthenticator,
  usdcBalance,
  type PackedUserOperation,
} from "@passround/chain";
import {
  acceptChannelCommand,
  getIntent,
  getIntentEvents,
  resolveAlias,
  withTenantTx,
  type IntentRecord,
} from "@passround/domain";
import {
  activatePolicy,
  buildCallPlan,
  decodeReview,
  diffIntents,
  prepareApproval,
  registerPasskeyCredential,
  requestRevocation,
  submitApproval,
} from "../src/index.ts";
import {
  bindViaInvitation,
  buildWorld,
  newRecipient,
  pay,
  policyBody,
  RP_ID,
  sign,
  type Party,
  type World,
} from "./harness.ts";

let w: World;
let bob: Party;

beforeAll(async () => {
  w = await buildWorld();
  bob = await newRecipient(w, "tg:@bob");
  await bindViaInvitation(w, bob); // bob now has a confirmed registry binding (version 1)
}, 240_000);
afterAll(() => w.stop());

async function directIntentBase(payload: Record<string, unknown> = {}): Promise<IntentRecord> {
  const r = await acceptChannelCommand(w.journal, pay(w, payload));
  if (r.kind !== "ACCEPTED") throw new Error(r.kind);
  return r.intent;
}

const directIntent = directIntentBase;
const state = async (id: Hex) =>
  (await withTenantTx(w.db.pool, w.tenantId, (c) => getIntent(c, w.tenantId, id)))!.state;

describe("T-003 approval digest matches displayed fields", () => {
  it("review, canonical digest, call batch, signed envelope and the contract-recomputed digest are one object", async () => {
    const intent = await directIntent();
    const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId);
    // The review is decoded from the exact calldata that will be signed.
    expect(prep.review).toMatchObject({
      mode: "DIRECT",
      sender: w.sender.account,
      recipient: bob.account,
      amountMinor: "25000000",
      amountDisplay: "0.25 DEV", // 25000000 raw units at 8 decimals
      feeMinor: "0",
      recipientMappingVersion: "1",
      operationDigest: intent.operationDigest,
      chainId: "31337",
    });
    expect(prep.unsignedUserOperation.callData).toBe(buildCallPlan(intent).callData);
    const signed = sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash);
    const res = await submitApproval(w.approval, w.tenantId, intent.intentId, {
      signedUserOperation: signed,
      expectedResourceVersion: prep.resourceVersion,
    });
    expect(res.intent.state).toBe("AUTHORIZED");
    expect(res.intent.signedUserOperationHash).toBe(prep.userOpHash);
    // Idempotent duplicate submission.
    const again = await submitApproval(w.approval, w.tenantId, intent.intentId, {
      signedUserOperation: signed,
      expectedResourceVersion: prep.resourceVersion,
    });
    expect(again.idempotent).toBe(true);
    // Executing the persisted envelope: ClaimVault recomputes and emits the same operation digest.
    const before = await usdcBalance(w.stack, bob.account);
    const relay = await w.bundler.relay(signed);
    const receipt = await w.stack.publicClient.waitForTransactionReceipt({ hash: relay.txHash });
    const ev = parseEventLogs({ abi: ClaimVaultArtifact.abi, logs: receipt.logs, eventName: "IntentFunded" });
    expect(ev).toHaveLength(1);
    expect((ev[0]!.args as { operationDigest: Hex }).operationDigest).toBe(intent.operationDigest);
    expect((await usdcBalance(w.stack, bob.account)) - before).toBe(25_000_000n);
  });

  it("every post-signing mutation of gas, nonce, factory, paymaster, target, value, calldata or signature is rejected", async () => {
    const intent = await directIntent({ amountMinor: "26000000" });
    const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId);
    const signed = sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash);
    const otherVaultPlan = buildCallPlan({
      ...intent,
      terms: { ...intent.terms, vault: "0x000000000000000000000000000000000000dEaD" },
    });
    const valuePlan = signed.callData.replace(/^(0x[0-9a-f]{8})/i, "$1") as Hex;
    const mutations: [string, Partial<PackedUserOperation>][] = [
      ["gas", { accountGasLimits: packUint128Pair(3_000_001n, 1_500_000n) }],
      ["fees", { gasFees: packUint128Pair(1_000_000_000n, 9_000_000_000n) }],
      ["preVerificationGas", { preVerificationGas: signed.preVerificationGas + 1n }],
      ["nonce", { nonce: signed.nonce + 1n }],
      ["factory", { initCode: "0x1234" }],
      ["paymaster", { paymasterAndData: encodePaymasterAndData(w.deployment.paymaster, 300_000n, 50_000n) }],
      ["target", { callData: otherVaultPlan.callData }],
      [
        "calldata",
        {
          callData: buildCallPlan({ ...intent, terms: { ...intent.terms, amount: intent.terms.amount + 1n } }).callData,
        },
      ],
      [
        "signature",
        { signature: (signed.signature.slice(0, -2) + (signed.signature.endsWith("0") ? "1" : "0")) as Hex },
      ],
    ];
    void valuePlan;
    for (const [name, patch] of mutations) {
      await expect(
        submitApproval(w.approval, w.tenantId, intent.intentId, {
          signedUserOperation: { ...signed, ...patch },
          expectedResourceVersion: prep.resourceVersion,
        }),
        name,
      ).rejects.toThrow();
      expect(await state(intent.intentId), name).toBe("APPROVAL_REQUIRED");
    }
    // A non-zero native value in the batch is rejected by the review decoder.
    const calls = buildCallPlan(intent).calls.map((c, i) => (i === 1 ? { ...c, value: 1n } : c));
    const { encodeExecuteBatch } = await import("@passround/chain");
    expect(() => decodeReview(encodeExecuteBatch(calls), w.deployment)).toThrow(/zero native value/);
    // The untouched envelope is still accepted exactly once.
    await submitApproval(w.approval, w.tenantId, intent.intentId, {
      signedUserOperation: signed,
      expectedResourceVersion: prep.resourceVersion,
    });
    expect(await state(intent.intentId)).toBe("AUTHORIZED");
  });

  it("rejects wrong origin, wrong RP ID, missing user verification and a rolled-back sign counter", async () => {
    const intent = await directIntent({ amountMinor: "27000000" });
    const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId);
    const h = prep.userOpHash;
    const op = prep.unsignedUserOperation;
    const cases: [string, Hex][] = [
      ["ORIGIN_MISMATCH", encodeAssertion(w.sender.auth.assert(h, { origin: "https://evil.test" }))],
      ["RP_ID_MISMATCH", encodeAssertion(w.sender.auth.assert(h, { rpId: "evil.test" }))],
      ["USER_NOT_VERIFIED", encodeAssertion(w.sender.auth.assert(h, { userVerified: false }))],
      ["SIGN_COUNTER_ROLLBACK", encodeAssertion(w.sender.auth.assert(h, { counter: 1 }))],
      ["CHALLENGE_MISMATCH", encodeAssertion(w.sender.auth.assert(`0x${"11".repeat(32)}`))],
    ];
    for (const [reason, signature] of cases) {
      await expect(
        submitApproval(w.approval, w.tenantId, intent.intentId, {
          signedUserOperation: { ...op, signature },
          expectedResourceVersion: prep.resourceVersion,
        }),
        reason,
      ).rejects.toThrow(new RegExp(reason));
    }
    // Wrong tenant: the same envelope under another tenant id finds nothing (RLS).
    await expect(
      submitApproval(w.approval, crypto.randomUUID(), intent.intentId, {
        signedUserOperation: sign(op, w.sender.auth, h),
        expectedResourceVersion: prep.resourceVersion,
      }),
    ).rejects.toThrow(/not found/);
    // Stale resource version.
    await expect(
      submitApproval(w.approval, w.tenantId, intent.intentId, {
        signedUserOperation: sign(op, w.sender.auth, h),
        expectedResourceVersion: prep.resourceVersion - 1,
      }),
    ).rejects.toThrow(/changed since review/);
  });
});

describe("T-004 changed fields invalidate approval", () => {
  it("each consequential change yields a new digest; the prior signature cannot authorize the new revision", async () => {
    // One fixed expiry so only the deliberately changed field differs between revisions.
    const expiresAt = new Date(Date.now() + 20 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const directIntent = (p: Record<string, unknown>) => directIntentBase({ expiresAt, ...p });
    const a = await directIntent({ amountMinor: "28000000", purpose: "Rev A" });
    const prepA = await prepareApproval(w.approval, w.tenantId, a.intentId);
    const signedA = sign(prepA.unsignedUserOperation, w.sender.auth, prepA.userOpHash);
    const b = await directIntent({ amountMinor: "28000001", purpose: "Rev A" });
    expect(b.operationDigest).not.toBe(a.operationDigest);
    const changes = diffIntents(a, b).map((c) => c.field);
    expect(changes).toContain("amount");
    expect(changes).not.toContain("recipient");
    const prepB = await prepareApproval(w.approval, w.tenantId, b.intentId);
    await expect(
      submitApproval(w.approval, w.tenantId, b.intentId, {
        signedUserOperation: signedA,
        expectedResourceVersion: prepB.resourceVersion,
      }),
    ).rejects.toThrow(/different operation|differs|nonce/);
    // Mode, expiry and purpose changes each move the digest too.
    const claimRev = await directIntent({ amountMinor: "28000000", purpose: "Rev A", modePreference: "CLAIM" });
    const purposeRev = await directIntent({ amountMinor: "28000000", purpose: "Rev B" });
    expect(
      new Set([a.operationDigest, b.operationDigest, claimRev.operationDigest, purposeRev.operationDigest]).size,
    ).toBe(4);
    expect(diffIntents(a, claimRev).map((c) => c.field)).toContain("mode");
    expect(diffIntents(a, purposeRev).map((c) => c.field)).toEqual(["purposeDigest"]);
  });

  it("a nonzero fee cannot be requested in V1 and the review always shows fee 0", async () => {
    const r = await acceptChannelCommand(w.journal, pay(w, { feeMinor: "100" }));
    expect(r.kind).toBe("REJECTED_INPUT");
    const intent = await directIntent({ amountMinor: "28500000" });
    expect(decodeReview(buildCallPlan(intent).callData, w.deployment).feeMinor).toBe("0");
  });
});

describe("T-005 changed recipient mapping invalidates approval", () => {
  it("revocation after approval: API refuses, direct EntryPoint submission of the old envelope reverts, nothing is paid", async () => {
    const carol = await newRecipient(w, "tg:@carol5");
    const { intent } = await bindViaInvitation(w, carol, { amountMinor: "30000000" });
    expect(intent.mode).toBe("CLAIM");
    const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId);
    const signed = sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash);
    await submitApproval(w.approval, w.tenantId, intent.intentId, {
      signedUserOperation: signed,
      expectedResourceVersion: prep.resourceVersion,
    });
    expect(await state(intent.intentId)).toBe("AUTHORIZED");

    const mapping = (await withTenantTx(w.db.pool, w.tenantId, (c) => resolveAlias(c, w.keys, carol.alias)))!;
    const rev = await requestRevocation(w.binding, w.tenantId, mapping.mappingId, {
      id: "sec",
      role: "SECURITY_ADMIN",
      reason: "rotation",
    });
    await w.worker.submitNext(w.tenantId);
    expect((await w.worker.reconcile(w.tenantId, rev.updateId)).state).toBe("CONFIRMED");

    // API side: the unexecuted approval was invalidated in the same transaction as the mapping change.
    expect(await state(intent.intentId)).toBe("REJECTED");
    const events = await withTenantTx(w.db.pool, w.tenantId, (c) => getIntentEvents(c, w.tenantId, intent.intentId));
    expect(events.at(-1)?.reasonCode).toBe("APPROVAL_SNAPSHOT_STALE");
    await expect(prepareApproval(w.approval, w.tenantId, intent.intentId)).rejects.toThrow(
      /no approval can be prepared/,
    );

    // Attacker bypass: the old signed envelope goes straight to EntryPoint. ClaimVault rejects it onchain.
    const vaultBefore = await usdcBalance(w.stack, w.stack.addresses.vault);
    const senderBefore = await usdcBalance(w.stack, w.sender.account);
    const r = await w.bundler.relay(signed);
    await w.stack.publicClient.waitForTransactionReceipt({ hash: r.txHash });
    expect(await w.readers[0]!.vaultIntent(intent.intentId)).toMatchObject({ status: 0 });
    expect(await usdcBalance(w.stack, w.stack.addresses.vault)).toBe(vaultBefore);
    expect(await usdcBalance(w.stack, w.sender.account)).toBe(senderBefore);
  });

  it("the user sees the old and new safe identity facts when freshness fails", async () => {
    const dan = await newRecipient(w, "tg:@dan5");
    const { intent } = await bindViaInvitation(w, dan, { amountMinor: "31000000" });
    const mapping = (await withTenantTx(w.db.pool, w.tenantId, (c) => resolveAlias(c, w.keys, dan.alias)))!;
    // Registry revoked out-of-band (e.g. another Passround instance) before the offchain mirror updates.
    const rev = await requestRevocation(w.binding, w.tenantId, mapping.mappingId, {
      id: "sec",
      role: "SECURITY_ADMIN",
      reason: "test",
    });
    const { hashBindingRevocation } = await import("../src/index.ts");
    void hashBindingRevocation;
    await w.worker.submitNext(w.tenantId); // mined, not yet reconciled offchain
    const err = await prepareApproval(w.approval, w.tenantId, intent.intentId).catch((e) => e);
    expect(err.code).toBe("APPROVAL_SNAPSHOT_STALE");
    expect(err.detail.freshness).toMatchObject({
      fresh: false,
      reason: "REGISTRY_NOT_CURRENT",
      approved: { version: "1" },
    });
    await w.worker.reconcile(w.tenantId, rev.updateId);
  });
});

describe("T-022 high-risk approval requires a stronger ceremony", () => {
  it("first payment to a new recipient is STEP_UP; amounts above the first-recipient limit are denied", async () => {
    const eve = await newRecipient(w, "tg:@eve");
    const { intent } = await bindViaInvitation(w, eve, { amountMinor: "20000000" });
    const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId);
    expect(prep.decision).toMatchObject({ outcome: "STEP_UP", reasons: ["FIRST_RECIPIENT"] });
    const fay = await newRecipient(w, "tg:@fay");
    const big = await bindViaInvitation(w, fay, { amountMinor: "350000000" });
    await expect(prepareApproval(w.approval, w.tenantId, big.intent.intentId)).rejects.toThrow(/policy denied/);
    expect(await state(big.intent.intentId)).toBe("REJECTED");
  });

  it("dual-control value needs a distinct registered approver passkey over the same envelope", async () => {
    // Policy v2 raises the first-recipient limit so this case isolates the dual-control rule.
    const { getActivePolicy } = await import("../src/index.ts");
    const active = await withTenantTx(w.db.pool, w.tenantId, (c) => getActivePolicy(c, w.tenantId));
    await activatePolicy(w.db.pool, w.tenantId, policyBody({ firstRecipientMaxMinor: "500000000" }, 2), {
      id: "admin-1",
      role: "SECURITY_ADMIN",
      reason: "raise first-recipient limit",
      expectedResourceVersion: active.resourceVersion,
    });
    const approver = new SoftwareAuthenticator(RP_ID, "https://approve.passround.test");
    await registerPasskeyCredential(w.db.pool, w.tenantId, {
      ...approver.publicKey,
      smartAccount: null,
      role: "DUAL_CONTROL_APPROVER",
      rpId: RP_ID,
    });
    const intent = await directIntent({ amountMinor: "450000000" });
    const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId);
    expect(prep.decision.outcome).toBe("DUAL_CONTROL");
    expect(prep.dualControlChallenge).not.toBeNull();
    const signed = sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash);
    const sub = { signedUserOperation: signed, expectedResourceVersion: prep.resourceVersion };
    await expect(submitApproval(w.approval, w.tenantId, intent.intentId, sub)).rejects.toThrow(
      /dual control approval required/,
    );
    // The payer's own passkey cannot satisfy dual control.
    await expect(
      submitApproval(w.approval, w.tenantId, intent.intentId, {
        ...sub,
        signedUserOperation: sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash),
        dualControlAssertion: {
          credentialId: w.sender.auth.publicKey.credentialId,
          assertion: w.sender.auth.assert(prep.dualControlChallenge!),
        },
      }),
    ).rejects.toThrow(/distinct registered approver/);
    // An assertion over the plain envelope hash (lower-assurance reuse) does not satisfy the dual-control challenge.
    await expect(
      submitApproval(w.approval, w.tenantId, intent.intentId, {
        ...sub,
        signedUserOperation: sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash),
        dualControlAssertion: {
          credentialId: approver.publicKey.credentialId,
          assertion: approver.assert(prep.userOpHash),
        },
      }),
    ).rejects.toThrow(/dual control CHALLENGE_MISMATCH/);
    const ok = await submitApproval(w.approval, w.tenantId, intent.intentId, {
      ...sub,
      signedUserOperation: sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash),
      dualControlAssertion: {
        credentialId: approver.publicKey.credentialId,
        assertion: approver.assert(prep.dualControlChallenge!),
      },
    });
    expect(ok.intent.state).toBe("AUTHORIZED");
  });
});

describe("security scan F19: the daily limit counts a payment from when it was approved", () => {
  it("an old draft approved today still counts toward today's total", async () => {
    const { senderDailyTotal } = await import("../src/index.ts");
    const row = (
      await w.db.pool.query<{ intent_id: Buffer; sender_wallet: Buffer; amount_minor: string }>(
        `SELECT i.intent_id, i.sender_wallet, i.amount_minor::text FROM payment_intents i
          WHERE i.tenant_id = $1 AND EXISTS (SELECT 1 FROM intent_events e WHERE e.tenant_id = i.tenant_id
            AND e.intent_id = i.intent_id AND e.to_state = 'AUTHORIZED')
            AND i.state IN ('AUTHORIZED','SUBMITTING','SUBMITTED','UNKNOWN','CONFIRMED','CLAIMABLE','RESERVED')
          LIMIT 1`,
        [w.tenantId],
      )
    ).rows[0]!;
    expect(row).toBeDefined();
    const sender = `0x${row.sender_wallet.toString("hex")}` as Hex;
    const c = await w.db.pool.connect();
    try {
      await c.query("BEGIN");
      const before = await senderDailyTotal(c, w.tenantId, sender);
      // The draft was made two days ago (triggers off, in this rolled-back transaction only).
      await c.query("SET LOCAL session_replication_role = replica");
      await c.query(
        "UPDATE payment_intents SET created_at = now() - interval '2 days' WHERE tenant_id = $1 AND intent_id = $2",
        [w.tenantId, row.intent_id],
      );
      expect(await senderDailyTotal(c, w.tenantId, sender)).toBe(before);
      // Approved two days ago as well: now it is outside the window.
      await c.query(
        "UPDATE intent_events SET created_at = now() - interval '2 days' WHERE tenant_id = $1 AND intent_id = $2",
        [w.tenantId, row.intent_id],
      );
      expect(await senderDailyTotal(c, w.tenantId, sender)).toBe(before - BigInt(row.amount_minor));
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
});
