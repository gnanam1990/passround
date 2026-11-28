// M04 test helpers on top of the M03 integration harness (real anvil + PostgreSQL + passkeys).
import type { Hex } from "viem";
import { acceptChannelCommand, getIntent, getIntentEvents, withTenantTx, type IntentRecord } from "@passround/domain";
import { prepareApproval, registerPasskeyCredential, submitApproval } from "@passround/policy";
import {
  bindViaInvitation,
  buildWorld,
  newRecipient,
  pay,
  RP_ID,
  sign,
  type Party,
  type World,
} from "../../policy/test/harness.ts";
import type { ActionDeps, ReconcilerDeps, SubmitterDeps } from "../src/index.ts";

export { bindViaInvitation, newRecipient, pay, sign, type Party, type World };

export async function world(opts: Parameters<typeof buildWorld>[0] = {}): Promise<{ w: World; bob: Party }> {
  const w = await buildWorld(opts);
  const bob = await recipientWithCredential(w, "tg:@bob");
  await bindViaInvitation(w, bob);
  return { w, bob };
}

export async function recipientWithCredential(w: World, alias: string): Promise<Party> {
  const p = await newRecipient(w, alias);
  await registerPasskeyCredential(w.db.pool, w.tenantId, {
    ...p.auth.publicKey,
    smartAccount: p.account,
    role: "PARTICIPANT",
    rpId: RP_ID,
  });
  return p;
}

export async function authorize(
  w: World,
  intent: IntentRecord,
  opts: { sponsored?: boolean } = {},
): Promise<IntentRecord> {
  const prep = await prepareApproval(w.approval, w.tenantId, intent.intentId, opts);
  const res = await submitApproval(w.approval, w.tenantId, intent.intentId, {
    signedUserOperation: sign(prep.unsignedUserOperation, w.sender.auth, prep.userOpHash),
    expectedResourceVersion: prep.resourceVersion,
  });
  return res.intent;
}

export async function directAuthorized(w: World, payload: Record<string, unknown> = {}): Promise<IntentRecord> {
  const r = await acceptChannelCommand(w.journal, pay(w, payload));
  if (r.kind !== "ACCEPTED") throw new Error(`expected ACCEPTED, got ${r.kind}`);
  return authorize(w, r.intent);
}

export async function claimAuthorized(
  w: World,
  recipient: Party,
  payload: Record<string, unknown> = {},
): Promise<IntentRecord> {
  const r = await acceptChannelCommand(
    w.journal,
    pay(w, { recipientAlias: recipient.alias, modePreference: "CLAIM", ...payload }),
  );
  if (r.kind !== "ACCEPTED") throw new Error(`expected ACCEPTED, got ${r.kind}`);
  return authorize(w, r.intent);
}

export const submitterDeps = (w: World, extra: Partial<SubmitterDeps> = {}): SubmitterDeps => ({
  approval: w.approval,
  relay: w.bundler,
  ...extra,
});
export const reconcilerDeps = (w: World, extra: Partial<ReconcilerDeps> = {}): ReconcilerDeps => ({
  pool: w.db.pool,
  readers: w.readers,
  ...extra,
});
export const actionDeps = (w: World): ActionDeps => ({
  approval: w.approval,
  reconciler: reconcilerDeps(w),
  relay: w.bundler,
});

export async function stateOf(w: World, id: Hex) {
  return (await withTenantTx(w.db.pool, w.tenantId, (c) => getIntent(c, w.tenantId, id)))!.state;
}

export async function eventsOf(w: World, id: Hex) {
  return withTenantTx(w.db.pool, w.tenantId, (c) => getIntentEvents(c, w.tenantId, id));
}

export async function count(w: World, sql: string, params: unknown[] = []): Promise<number> {
  return Number((await w.db.pool.query(sql, params)).rows[0].count);
}
