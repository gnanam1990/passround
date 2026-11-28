// T-039 — durable recipient binding update journal on a real local chain and real PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeAssertion, RecipientBindingRegistryArtifact } from "@passround/chain";
import { acceptChannelCommand, getMapping, resolveAlias, withTenantTx } from "@passround/domain";
import {
  acceptInvitation,
  BindingWorker,
  getBindingUpdate,
  hashBindingUpdate,
  invitationToken,
  LocalBindingRelay,
  prepareAcceptance,
  requestRevocation,
  type BindingUpdateMsg,
} from "../src/index.ts";
import { bindViaInvitation, buildWorld, newRecipient, pay, type Party, type World } from "./harness.ts";

let w: World;
beforeAll(async () => {
  w = await buildWorld();
}, 180_000);
afterAll(() => w.stop());

async function invite(r: Party) {
  const res = await acceptChannelCommand(w.journal, pay(w, { recipientAlias: r.alias }));
  expect(res.kind).toBe("UNLINKED_RECIPIENT");
  const invitationId = (res as unknown as { detail: { invitationId: string } }).detail.invitationId;
  const token = invitationToken(w.keys, invitationId);
  const prep = await prepareAcceptance(w.binding, w.tenantId, invitationId, {
    token,
    authenticatedAlias: r.alias,
    wallet: r.account,
  });
  const recipientSignature = encodeAssertion(r.auth.assert(prep.updateDigest));
  return { invitationId, token, prep, recipientSignature };
}

const registryVersion = async (rc: `0x${string}`) => (await w.readers[0]!.binding(rc)).version;
const submissions = async (updateId: string) =>
  Number(
    (
      await withTenantTx(w.db.pool, w.tenantId, (c) =>
        c.query("SELECT submissions FROM binding_updates WHERE update_id = $1", [updateId]),
      )
    ).rows[0].submissions,
  );

describe("T-039 durable recipient binding update", () => {
  it("rejects a forwarded invitation: the authenticated channel identity must be the invited recipient", async () => {
    const r = await newRecipient(w, "tg:@forwarded");
    const res = await acceptChannelCommand(w.journal, pay(w, { recipientAlias: r.alias }));
    const id = (res as unknown as { detail: { invitationId: string } }).detail.invitationId;
    await expect(
      prepareAcceptance(w.binding, w.tenantId, id, {
        token: invitationToken(w.keys, id),
        authenticatedAlias: "tg:@mallory",
        wallet: r.account,
      }),
    ).rejects.toThrow(/not the invited recipient/);
    await expect(
      prepareAcceptance(w.binding, w.tenantId, id, {
        token: "00".repeat(32),
        authenticatedAlias: r.alias,
        wallet: r.account,
      }),
    ).rejects.toThrow(/token mismatch/);
  });

  it("duplicate acceptance yields one update digest and one registry effect; approval stays unavailable until CONFIRMED", async () => {
    const r = await newRecipient(w, "tg:@dup");
    const { invitationId, token, prep, recipientSignature } = await invite(r);
    const input = { token, authenticatedAlias: r.alias, wallet: r.account, recipientSignature };
    const [a, b] = await Promise.all([
      acceptInvitation(w.binding, w.tenantId, invitationId, input),
      acceptInvitation(w.binding, w.tenantId, invitationId, input).catch(() => null),
    ]);
    const again = await acceptInvitation(w.binding, w.tenantId, invitationId, input);
    expect(again.duplicate).toBe(true);
    expect(again.updateId).toBe(a.updateId);
    expect(b === null || b.updateId === a.updateId).toBe(true);
    expect(a.updateDigest).toBe(prep.updateDigest);
    // Before confirmation no CLAIM intent exists, so no sender approval can be prepared.
    const before = await withTenantTx(w.db.pool, w.tenantId, (c) =>
      c.query("SELECT intent_id FROM recipient_invitations WHERE invitation_id = $1", [invitationId]),
    );
    expect(before.rows[0].intent_id).toBeNull();
    await w.worker.submitNext(w.tenantId);
    const done = await w.worker.reconcile(w.tenantId, a.updateId);
    expect(done.state).toBe("CONFIRMED");
    expect(await registryVersion(prep.update.recipientCommitment)).toBe(1n);
    const after = await withTenantTx(w.db.pool, w.tenantId, (c) =>
      c.query("SELECT state, intent_id FROM recipient_invitations WHERE invitation_id = $1", [invitationId]),
    );
    expect(after.rows[0].state).toBe("INTENT_CREATED");
    expect(after.rows[0].intent_id).not.toBeNull();
    const mapping = await withTenantTx(w.db.pool, w.tenantId, (c) => resolveAlias(c, w.keys, r.alias));
    expect(mapping).toMatchObject({ status: "ACTIVE", version: 1n, wallet: r.account });
  });

  it("suppressed submission response -> UNKNOWN -> restarted worker reconciles the exact event without resubmitting", async () => {
    const r = await newRecipient(w, "tg:@lost");
    const { invitationId, token, prep, recipientSignature } = await invite(r);
    const acc = await acceptInvitation(w.binding, w.tenantId, invitationId, {
      token,
      authenticatedAlias: r.alias,
      wallet: r.account,
      recipientSignature,
    });
    w.relay.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    const s = await w.worker.submitNext(w.tenantId);
    w.relay.fault = "NONE";
    expect(s?.state).toBe("UNKNOWN");
    expect(s?.txHash).toBeNull();
    // A UNKNOWN update is never picked up for another submission.
    expect(await w.worker.submitNext(w.tenantId)).toBeNull();
    const restarted = new BindingWorker(w.binding, new LocalBindingRelay(w.stack), "restarted-worker");
    const done = await restarted.reconcile(w.tenantId, acc.updateId);
    expect(done.state).toBe("CONFIRMED");
    expect(await submissions(acc.updateId)).toBe(1);
    expect(await registryVersion(prep.update.recipientCommitment)).toBe(1n);
  });

  it("a mined revert (a competing N->N+1 update landed first) is REVERTED; a later update must start from the confirmed version", async () => {
    const r = await newRecipient(w, "tg:@race");
    const { invitationId, token, prep, recipientSignature } = await invite(r);
    const acc = await acceptInvitation(w.binding, w.tenantId, invitationId, {
      token,
      authenticatedAlias: r.alias,
      wallet: r.account,
      recipientSignature,
    });
    // Another relayer lands a different, validly signed 0 -> 1 update for the same commitment first.
    const competitor: BindingUpdateMsg = { ...prep.update, nonce: `0x${"ab".repeat(32)}` };
    const cd = hashBindingUpdate(competitor);
    const tx = await w.stack.relayer.writeContract({
      address: w.stack.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "registerOrRotate",
      args: [competitor, await w.binding.signer.signDigest(cd), encodeAssertion(r.auth.assert(cd))],
    });
    await w.stack.publicClient.waitForTransactionReceipt({ hash: tx });
    await w.worker.submitNext(w.tenantId);
    const done = await w.worker.reconcile(w.tenantId, acc.updateId);
    expect(done.state).toBe("REVERTED");
    expect(await registryVersion(prep.update.recipientCommitment)).toBe(1n);
  });

  it("the journal admits only one update per target version (two acceptances racing N -> N+1)", async () => {
    const r = await newRecipient(w, "tg:@twoinv");
    const first = await invite(r);
    const second = await invite(r);
    const admitted = await acceptInvitation(w.binding, w.tenantId, first.invitationId, {
      token: first.token,
      authenticatedAlias: r.alias,
      wallet: r.account,
      recipientSignature: first.recipientSignature,
    });
    await expect(
      acceptInvitation(w.binding, w.tenantId, second.invitationId, {
        token: second.token,
        authenticatedAlias: r.alias,
        wallet: r.account,
        recipientSignature: second.recipientSignature,
      }),
    ).rejects.toThrow(/duplicate key/);
    // Drain the admitted update so later tests start from an empty READY queue.
    await w.worker.submitNext(w.tenantId);
    expect((await w.worker.reconcile(w.tenantId, admitted.updateId)).state).toBe("CONFIRMED");
  });

  it("persistent provider disagreement keeps the update UNKNOWN until observations converge", async () => {
    const r = await newRecipient(w, "tg:@disagree");
    const { invitationId, token, recipientSignature } = await invite(r);
    const acc = await acceptInvitation(w.binding, w.tenantId, invitationId, {
      token,
      authenticatedAlias: r.alias,
      wallet: r.account,
      recipientSignature,
    });
    await w.worker.submitNext(w.tenantId);
    w.rpcState.fault = "HIDE_RECEIPTS";
    expect((await w.worker.reconcile(w.tenantId, acc.updateId)).state).toBe("UNKNOWN");
    expect((await w.worker.reconcile(w.tenantId, acc.updateId)).state).toBe("UNKNOWN");
    w.rpcState.fault = "TIMEOUT";
    expect((await w.worker.reconcile(w.tenantId, acc.updateId)).state).toBe("UNKNOWN");
    w.rpcState.fault = "NONE";
    expect((await w.worker.reconcile(w.tenantId, acc.updateId)).state).toBe("CONFIRMED");
  });

  it("revocation: suppressed response reconciles BindingRevoked, selects no wallet; reactivation needs both signatures at the next version", async () => {
    const r = await newRecipient(w, "tg:@revoke");
    await bindViaInvitation(w, r);
    const mapping = (await withTenantTx(w.db.pool, w.tenantId, (c) => resolveAlias(c, w.keys, r.alias)))!;
    await expect(
      requestRevocation(w.binding, w.tenantId, mapping.mappingId, { id: "support-1", role: "SUPPORT", reason: "x" }),
    ).rejects.toThrow(/lacks binding:revoke/);
    const rev = await requestRevocation(w.binding, w.tenantId, mapping.mappingId, {
      id: "sec-1",
      role: "SECURITY_ADMIN",
      reason: "recipient reported account takeover",
    });
    w.relay.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    expect((await w.worker.submitNext(w.tenantId))?.state).toBe("UNKNOWN");
    w.relay.fault = "NONE";
    expect((await w.worker.reconcile(w.tenantId, rev.updateId)).state).toBe("CONFIRMED");
    const onchain = await w.readers[0]!.binding(mapping.recipientCommitment);
    expect(onchain).toEqual({ wallet: "0x0000000000000000000000000000000000000000", version: 2n, active: false });
    const after = await withTenantTx(w.db.pool, w.tenantId, (c) => getMapping(c, w.tenantId, mapping.mappingId));
    expect(after).toMatchObject({ status: "REVOKED", version: 2n, wallet: null });
    // Reactivation is a fresh invitation acceptance at version 3 with both signatures.
    const again = await bindViaInvitation(w, r);
    expect(again.intent.terms.recipientMappingVersion).toBe(3n);
  });

  it("registry update pause blocks new updates (mined revert) without changing state of the journal invariants", async () => {
    const r = await newRecipient(w, "tg:@paused");
    const { invitationId, token, recipientSignature } = await invite(r);
    const acc = await acceptInvitation(w.binding, w.tenantId, invitationId, {
      token,
      authenticatedAlias: r.alias,
      wallet: r.account,
      recipientSignature,
    });
    const p = await w.stack.governance.writeContract({
      address: w.stack.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "pauseBindingUpdates",
    });
    await w.stack.publicClient.waitForTransactionReceipt({ hash: p });
    await w.worker.submitNext(w.tenantId);
    expect((await w.worker.reconcile(w.tenantId, acc.updateId)).state).toBe("REVERTED");
    const u = await w.stack.governance.writeContract({
      address: w.stack.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "unpauseBindingUpdates",
    });
    await w.stack.publicClient.waitForTransactionReceipt({ hash: u });
    expect((await getBindingUpdate(w.db.pool, w.tenantId, acc.updateId))?.state).toBe("REVERTED");
  });

  it("binding journal history is append-only", async () => {
    await expect(w.db.pool.query("UPDATE binding_update_events SET to_state = 'X'")).rejects.toThrow(/append-only/);
    await expect(
      w.db.pool.query("UPDATE binding_updates SET state = 'READY' WHERE state = 'CONFIRMED'"),
    ).rejects.toThrow(/terminal/);
  });
});
