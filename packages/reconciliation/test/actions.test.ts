// T-041 — recover post-funding economic actions (CLAIM, REFUND, CANCEL) on a real local chain.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { encodeAssertion, increaseTime, usdcBalance, type PackedUserOperation } from "@passround/chain";
import { hexToBuf, type IntentRecord } from "@passround/domain";
import {
  authorizeAction,
  expireActions,
  getActions,
  prepareAction,
  prepareCancellationConsent,
  reconcileAction,
  reconcileIntent,
  refreshExpiry,
  submitAction,
  submitCancellationConsent,
  submitIntent,
  type ActionType,
} from "../src/index.ts";
import {
  actionDeps,
  claimAuthorized,
  count,
  eventsOf,
  reconcilerDeps,
  stateOf,
  submitterDeps,
  world,
  type Party,
  type World,
} from "./helpers.ts";

let w: World;
let bob: Party;
beforeAll(async () => {
  ({ w, bob } = await world());
}, 240_000);
afterAll(() => w.stop());

async function claimable(amountMinor: string): Promise<IntentRecord> {
  const intent = await claimAuthorized(w, bob, { amountMinor, purpose: `escrow-${amountMinor}` });
  await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
  expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId)).to).toBe("CLAIMABLE");
  return intent;
}

async function authorizeSigned(intent: IntentRecord, type: ActionType, signer: Party) {
  const prep = await prepareAction(actionDeps(w), w.tenantId, intent.intentId, type);
  const signed: PackedUserOperation = {
    ...prep.unsignedUserOperation,
    signature: encodeAssertion(signer.auth.assert(prep.userOpHash)),
  };
  return authorizeAction(actionDeps(w), w.tenantId, intent.intentId, type, signed);
}

const senderParty = () => ({ alias: w.sender.alias, auth: w.sender.auth, account: w.sender.account }) as Party;

describe("T-041 claim", () => {
  it("lost response -> action UNKNOWN, intent stays CLAIMABLE, conflicts blocked; restart reconciles CLAIMED without a second relay", async () => {
    const intent = await claimable("21000000");
    // Only the stored recipient account can claim: the sender's passkey over the claim envelope fails,
    // and an envelope from the sender's own account is refused outright.
    await expect(authorizeSigned(intent, "CLAIM", senderParty())).rejects.toThrow(/passkey assertion not valid/);
    const prep = await prepareAction(actionDeps(w), w.tenantId, intent.intentId, "CLAIM");
    const fromSender = { ...prep.unsignedUserOperation, sender: w.sender.account };
    await expect(
      authorizeAction(actionDeps(w), w.tenantId, intent.intentId, "CLAIM", {
        ...fromSender,
        signature: encodeAssertion(w.sender.auth.assert(w.bundler.hashOf(fromSender))),
      }),
    ).rejects.toThrow(/stored recipient/);
    const signed = { ...prep.unsignedUserOperation, signature: encodeAssertion(bob.auth.assert(prep.userOpHash)) };
    const action = await authorizeAction(actionDeps(w), w.tenantId, intent.intentId, "CLAIM", signed);
    expect(action.state).toBe("AUTHORIZED");
    // Duplicate authorization returns the same action resource.
    const again = await authorizeAction(actionDeps(w), w.tenantId, intent.intentId, "CLAIM", signed);
    expect(again).toMatchObject({ actionId: action.actionId, duplicate: true });

    w.bundler.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    const relayedBefore = w.bundler.relayed.length;
    const sub = await submitAction(actionDeps(w), w.tenantId, action.actionId);
    w.bundler.fault = "NONE";
    expect(sub.state).toBe("UNKNOWN");
    expect(await stateOf(w, intent.intentId)).toBe("CLAIMABLE");
    // A conflicting cancellation cannot be authorized while the claim is unresolved.
    const ce = (await w.readers[0]!.blockTimestamp()) + 3600n;
    const consent = await prepareCancellationConsent(actionDeps(w), w.tenantId, intent.intentId, ce);
    await submitCancellationConsent(
      actionDeps(w),
      w.tenantId,
      intent.intentId,
      ce,
      encodeAssertion(bob.auth.assert(consent.consentDigest)),
    );
    await expect(authorizeSigned(intent, "CANCEL", senderParty())).rejects.toThrow(/unresolved|simulation failed/);
    // Resubmission never happens for the same action.
    expect((await submitAction(actionDeps(w), w.tenantId, action.actionId)).state).toBe("UNKNOWN");
    const before = await usdcBalance(w.stack, bob.account);
    const r = await reconcileAction(actionDeps(w), w.tenantId, action.actionId);
    expect(r.state).toBe("CONFIRMED");
    expect(await stateOf(w, intent.intentId)).toBe("CLAIMED");
    expect(w.bundler.relayed.length - relayedBefore).toBe(1);
    expect(before).toBe(await usdcBalance(w.stack, bob.account)); // funds moved at execution time, before reconciliation
    const evs = await eventsOf(w, intent.intentId);
    expect(evs.at(-1)).toMatchObject({ toState: "CLAIMED", eventType: "CLAIM_CONFIRMED" });
  });
});

describe("T-041 consented cancellation", () => {
  it("recipient consent + sender operation; lost response reconciles to CANCELLED", async () => {
    const intent = await claimable("22000000");
    const ce = (await w.readers[0]!.blockTimestamp()) + 3600n;
    const consent = await prepareCancellationConsent(actionDeps(w), w.tenantId, intent.intentId, ce);
    // A sender-signed "consent" is rejected: the stored recipient wallet must consent.
    await expect(
      submitCancellationConsent(
        actionDeps(w),
        w.tenantId,
        intent.intentId,
        ce,
        encodeAssertion(w.sender.auth.assert(consent.consentDigest)),
      ),
    ).rejects.toThrow(/stored recipient wallet/);
    await submitCancellationConsent(
      actionDeps(w),
      w.tenantId,
      intent.intentId,
      ce,
      encodeAssertion(bob.auth.assert(consent.consentDigest)),
    );
    const action = await authorizeSigned(intent, "CANCEL", senderParty());
    const senderBefore = await usdcBalance(w.stack, w.sender.account);
    w.bundler.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    expect((await submitAction(actionDeps(w), w.tenantId, action.actionId)).state).toBe("UNKNOWN");
    w.bundler.fault = "NONE";
    expect(await stateOf(w, intent.intentId)).toBe("CLAIMABLE");
    expect((await reconcileAction(actionDeps(w), w.tenantId, action.actionId)).state).toBe("CONFIRMED");
    expect(await stateOf(w, intent.intentId)).toBe("CANCELLED");
    expect((await usdcBalance(w.stack, w.sender.account)) - senderBefore).toBe(22_000_000n);
  });

  it("an authorized action that is never submitted expires without touching the intent", async () => {
    const intent = await claimable("23000000");
    const ce = (await w.readers[0]!.blockTimestamp()) + 30n;
    const consent = await prepareCancellationConsent(actionDeps(w), w.tenantId, intent.intentId, ce);
    await submitCancellationConsent(
      actionDeps(w),
      w.tenantId,
      intent.intentId,
      ce,
      encodeAssertion(bob.auth.assert(consent.consentDigest)),
    );
    const action = await authorizeSigned(intent, "CANCEL", senderParty());
    await increaseTime(w.stack, 60); // chain time passes the consent expiry
    expect(await expireActions(actionDeps(w), w.tenantId)).toBeGreaterThanOrEqual(1);
    expect(
      (await getActions(actionDeps(w), w.tenantId, intent.intentId)).find((a) => a.actionId === action.actionId)?.state,
    ).toBe("EXPIRED");
    expect(await stateOf(w, intent.intentId)).toBe("CLAIMABLE");
    // An expired action no longer blocks a newly authorized safe action.
    expect((await authorizeSigned(intent, "CLAIM", bob)).state).toBe("AUTHORIZED");
  });
});

describe("T-041 refund, mined revert, and a newly authorized safe action", () => {
  let late: IntentRecord;
  let lateClaim: { actionId: string };
  let refundOnly: IntentRecord;

  it("setup: one escrow gets a claim authorized but not yet submitted; another stays untouched", async () => {
    late = await claimable("24000000");
    lateClaim = await authorizeSigned(late, "CLAIM", bob);
    refundOnly = await claimable("25000000");
  });

  it("a claim submitted after expiry is mined but reverts: action REVERTED, intent unchanged, evidence appended", async () => {
    const before = (await eventsOf(w, late.intentId)).length;
    // Submission is accepted 2s before expiry, but the transaction is mined after the claim window.
    const setNext = (ts: bigint) =>
      w.stack.publicClient.request({ method: "evm_setNextBlockTimestamp" as never, params: [Number(ts)] as never });
    await setNext(late.terms.expiresAt - 2n);
    await w.stack.publicClient.request({ method: "evm_mine" as never, params: [] as never });
    await setNext(late.terms.expiresAt + 5n);
    expect((await submitAction(actionDeps(w), w.tenantId, lateClaim.actionId)).state).toBe("SUBMITTED");
    expect((await reconcileAction(actionDeps(w), w.tenantId, lateClaim.actionId)).state).toBe("REVERTED");
    expect(await stateOf(w, late.intentId)).toBe("CLAIMABLE");
    const evs = await eventsOf(w, late.intentId);
    expect(evs.length).toBe(before + 1);
    expect(evs.at(-1)?.eventType).toBe("ACTION_REVERTED");
  });

  it("refund: CLAIMABLE -> REFUNDABLE from chain evidence; lost response reconciles REFUNDED", async () => {
    await increaseTime(w.stack, 2 * 24 * 3600); // chain time passes every intent's expiry
    for (const i of [late, refundOnly])
      expect(await refreshExpiry(reconcilerDeps(w), w.tenantId, i.intentId)).toBe("REFUNDABLE");
    await expect(authorizeSigned(late, "REFUND", bob)).rejects.toThrow(/passkey assertion not valid/);
    const senderBefore = await usdcBalance(w.stack, w.sender.account);
    for (const i of [late, refundOnly]) {
      const a = await authorizeSigned(i, "REFUND", senderParty());
      w.bundler.fault = "DROP_RESPONSE_AFTER_BROADCAST";
      expect((await submitAction(actionDeps(w), w.tenantId, a.actionId)).state).toBe("UNKNOWN");
      w.bundler.fault = "NONE";
      expect(await stateOf(w, i.intentId)).toBe("REFUNDABLE");
      expect((await reconcileAction(actionDeps(w), w.tenantId, a.actionId)).state).toBe("CONFIRMED");
      expect(await stateOf(w, i.intentId)).toBe("REFUNDED");
    }
    expect((await usdcBalance(w.stack, w.sender.account)) - senderBefore).toBe(49_000_000n);
  });

  it("claimed value can never also refund, and history is append-only", async () => {
    const claimed = await w.db.pool.query("SELECT intent_id FROM payment_intents WHERE state = 'CLAIMED' LIMIT 1");
    const id = `0x${claimed.rows[0].intent_id.toString("hex")}` as Hex;
    await expect(prepareAction(actionDeps(w), w.tenantId, id, "REFUND")).rejects.toThrow(/intent is CLAIMED/);
    await expect(w.db.pool.query("UPDATE economic_action_events SET to_state = 'X'")).rejects.toThrow(/append-only/);
    await expect(
      w.db.pool.query("UPDATE economic_actions SET state = 'AUTHORIZED' WHERE state = 'CONFIRMED'"),
    ).rejects.toThrow(/terminal/);
    expect(
      await count(w, "SELECT count(*) FROM economic_actions WHERE intent_id = $1 AND state = 'CONFIRMED'", [
        hexToBuf(id),
      ]),
    ).toBe(1);
  });
});
