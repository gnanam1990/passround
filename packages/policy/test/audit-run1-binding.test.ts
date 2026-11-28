// Regression test for audit run-1 F-23: the background binding worker re-applies the direct-path request
// checks (SELF_PAYMENT, SENDER_UNBOUND) before creating a deferred CLAIM intent.
import type { Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeAssertion, type SoftwareAuthenticator } from "@passround/chain";
import { acceptChannelCommand, appendMappingVersion, resolveAlias, withTenantTx } from "@passround/domain";
import { acceptInvitation, invitationToken, prepareAcceptance } from "../src/index.ts";
import { buildWorld, newRecipient, pay, type World } from "./harness.ts";

let w: World;
beforeAll(async () => {
  w = await buildWorld();
}, 240_000);
afterAll(() => w.stop());

/** Sender requests a payment to an unlinked alias; the invitee then binds `wallet` signed by `auth`. */
async function inviteAndBind(
  alias: string,
  wallet: Address,
  auth: SoftwareAuthenticator,
  beforeConfirm?: () => Promise<void>,
) {
  await newRecipient(w, alias);
  const r = await acceptChannelCommand(
    w.journal,
    pay(w, { recipientAlias: alias, modePreference: "CLAIM", amountMinor: "12000000" }),
  );
  if (r.kind !== "UNLINKED_RECIPIENT") throw new Error(`expected UNLINKED_RECIPIENT, got ${r.kind}`);
  const invitationId = r.detail.invitationId as string;
  const token = invitationToken(w.keys, invitationId);
  const prep = await prepareAcceptance(w.binding, w.tenantId, invitationId, {
    token,
    authenticatedAlias: alias,
    wallet,
  });
  const acc = await acceptInvitation(w.binding, w.tenantId, invitationId, {
    token,
    authenticatedAlias: alias,
    wallet,
    recipientSignature: encodeAssertion(auth.assert(prep.updateDigest)),
  });
  await beforeConfirm?.();
  await w.worker.submitNext(w.tenantId);
  const done = await w.worker.reconcile(w.tenantId, acc.updateId);
  expect(done.state).toBe("CONFIRMED");
  const inv = await w.db.pool.query("SELECT state, intent_id FROM recipient_invitations WHERE invitation_id = $1", [
    invitationId,
  ]);
  const events = await w.db.pool.query("SELECT evidence FROM binding_update_events WHERE update_id = $1 ORDER BY seq", [
    acc.updateId,
  ]);
  return { inv: inv.rows[0], events: events.rows.map((e) => e.evidence) };
}

describe("F-23 deferred CLAIM intent creation re-checks the request", () => {
  it("SELF_PAYMENT: the invitee binds the sender's own wallet -> invitation DECLINED, no intent", async () => {
    const { inv, events } = await inviteAndBind("tg:@selfpay_f23", w.sender.account, w.sender.auth);
    expect(inv).toMatchObject({ state: "DECLINED", intent_id: null });
    expect(events.at(-1)).toMatchObject({ invitation: "DECLINED", reason: "SELF_PAYMENT" });
  });

  it("SENDER_UNBOUND: the sender's own mapping is revoked before confirmation -> invitation DECLINED, no intent", async () => {
    const invitee = await newRecipient(w, "tg:@dave_f23_wallet");
    const { inv, events } = await inviteAndBind("tg:@dave_f23", invitee.account, invitee.auth, async () => {
      await withTenantTx(w.db.pool, w.tenantId, async (c) => {
        const sender = (await resolveAlias(c, w.keys, "tg:id:1001"))!;
        await appendMappingVersion(
          c,
          w.keys,
          sender.mappingId,
          { status: "REVOKED", reason: "sender rotated device" },
          async () => {},
        );
      });
    });
    expect(inv).toMatchObject({ state: "DECLINED", intent_id: null });
    expect(events.at(-1)).toMatchObject({ invitation: "DECLINED", reason: "SENDER_UNBOUND" });
  });
});
