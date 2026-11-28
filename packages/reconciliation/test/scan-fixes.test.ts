// Regression tests for the 2026-11-22 vulnerability scan (DR-0019): M1 (a direct TRANSFER is not provably
// failed by expiry) and M4 (an expired SUBMITTED operation must not stall reconciliation).
// Real anvil + PostgreSQL + passkeys.
import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { increaseTime, usdcBalance, userOpHash, type PackedUserOperation } from "@passround/chain";
import { acceptChannelCommand, hexToBuf, withTenantTx, type IntentRecord } from "@passround/domain";
import { loadAuthorizedEnvelope } from "@passround/policy";
import { reconcileAll, reconcileIntent, submitIntent } from "../src/index.ts";
import { inHours } from "../../policy/test/harness.ts";
import {
  authorize,
  directAuthorized,
  pay,
  reconcilerDeps,
  stateOf,
  submitterDeps,
  world,
  type World,
} from "./helpers.ts";

let w: World;
beforeAll(async () => {
  ({ w } = await world());
}, 240_000);
afterAll(() => w.stop());

/** A relay whose response is lost before it broadcast anything. */
const lostRelay = {
  relay: async (): Promise<{ userOpHash: Hex; txHash: Hex }> => {
    throw new Error("HTTP request timed out.");
  },
};

// The first test moves chain time 2 days ahead of the wall clock, so later intents expire in 3 days.
const LATER = inHours(72);

const holder = () => privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`).address;

async function transferAuthorized(to: string, amountMinor: string): Promise<IntentRecord> {
  const r = await acceptChannelCommand(
    w.journal,
    pay(w, {
      recipientAlias: `tg:evm:${to.toLowerCase()}`,
      amountMinor,
      purpose: `t${amountMinor}`,
      expiresAt: inHours(72),
    }),
  );
  if (r.kind !== "ACCEPTED") throw new Error(`expected ACCEPTED, got ${r.kind}`);
  expect(r.intent.mode).toBe("TRANSFER");
  return authorize(w, r.intent);
}

async function envelope(intentId: Hex): Promise<PackedUserOperation> {
  return (await withTenantTx(w.db.pool, w.tenantId, (c) => loadAuthorizedEnvelope(c, w.tenantId, intentId))).op;
}

describe("M1: a TRANSFER operation stays executable after expiry, so expiry never proves it failed", () => {
  it("expired but unexecuted stays UNKNOWN; the same signed operation can still land and is then CONFIRMED", async () => {
    const to = holder();
    const i = await transferAuthorized(to, "3000000");
    const sub = await submitIntent(submitterDeps(w, { relay: lostRelay }), w.tenantId, i.intentId);
    expect(sub.intent.state).toBe("UNKNOWN");

    await increaseTime(w.stack, 2 * 24 * 3600);
    const r1 = await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId);
    expect(r1.to).toBe("UNKNOWN"); // before the fix: FAILED / EXPIRED_UNEXECUTED, inviting a second payment
    expect(await stateOf(w, i.intentId)).toBe("UNKNOWN");

    // The account signs no validUntil: anyone holding the signed bytes can still execute them.
    const { txHash } = await w.bundler.relay(await envelope(i.intentId));
    await w.stack.publicClient.waitForTransactionReceipt({ hash: txHash });
    expect(await usdcBalance(w.stack, to as Hex)).toBe(3_000_000n);
    const r2 = await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId);
    expect(r2.to).toBe("CONFIRMED");
  });

  it("is FAILED only once another operation spent the account nonce", async () => {
    const to = holder();
    const i = await transferAuthorized(to, "4000000");
    await submitIntent(submitterDeps(w, { relay: lostRelay }), w.tenantId, i.intentId);
    expect(await stateOf(w, i.intentId)).toBe("UNKNOWN");
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId)).to).toBe("UNKNOWN");

    // A different payment from the same wallet is signed with the same (unspent) nonce and lands.
    const other = await directAuthorized(w, { amountMinor: "5000000", purpose: "spends the nonce", expiresAt: LATER });
    const op = await envelope(other.intentId);
    expect(op.nonce).toBe((await envelope(i.intentId)).nonce);
    await submitIntent(submitterDeps(w), w.tenantId, other.intentId);
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, other.intentId)).to).toBe("CONFIRMED");

    const r = await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId);
    expect(r).toMatchObject({ to: "FAILED", verdict: "NONCE_SPENT_UNEXECUTED" });
    const ev = await w.db.pool.query(
      "SELECT payload FROM intent_events WHERE intent_id = $1 AND event_type = 'OPERATION_IMPOSSIBLE'",
      [hexToBuf(i.intentId)],
    );
    expect(ev.rows[0].payload.nonceWitness.readers).toHaveLength(w.readers.length);
    expect(await usdcBalance(w.stack, to as Hex)).toBe(0n);
  });
});

describe("M4: an expired SUBMITTED operation resolves through UNKNOWN instead of stopping the worker", () => {
  it("SUBMITTED past expiry -> UNKNOWN -> FAILED, and reconcileAll keeps going", async () => {
    // The relay claims acceptance but nothing reaches the chain (a node that dropped the transaction).
    const dropped = {
      relay: async (op: PackedUserOperation) => ({
        userOpHash: userOpHash(op, w.stack.addresses.entryPoint, w.stack.chainId),
        txHash: `0x${randomBytes(32).toString("hex")}` as Hex,
      }),
    };
    const i = await directAuthorized(w, { amountMinor: "6000000", purpose: "dropped", expiresAt: LATER });
    const sub = await submitIntent(submitterDeps(w, { relay: dropped }), w.tenantId, i.intentId);
    expect(sub.intent.state).toBe("SUBMITTED");
    await increaseTime(w.stack, 2 * 24 * 3600);

    const results = await reconcileAll(reconcilerDeps(w), w.tenantId);
    expect(results.find((r) => r.intentId === i.intentId)).toMatchObject({
      from: "SUBMITTED",
      to: "FAILED",
      verdict: "EXPIRED_UNEXECUTED",
    });
    const events = await w.db.pool.query(
      "SELECT to_state FROM intent_events WHERE intent_id = $1 ORDER BY event_sequence",
      [hexToBuf(i.intentId)],
    );
    expect(events.rows.map((r) => r.to_state).slice(-2)).toEqual(["UNKNOWN", "FAILED"]);
  });
});

describe("DR-0021: one RPC reader never proves that an operation failed", () => {
  it("with a single reader an expired, dropped operation stays UNKNOWN; two readers then prove FAILED", async () => {
    const dropped = {
      relay: async (op: PackedUserOperation) => ({
        userOpHash: userOpHash(op, w.stack.addresses.entryPoint, w.stack.chainId),
        txHash: `0x${randomBytes(32).toString("hex")}` as Hex,
      }),
    };
    // Earlier tests moved chain time ahead of the wall clock, so expiry is set from chain time.
    const chainNow = Number((await w.stack.publicClient.getBlock()).timestamp);
    const expiresAt = new Date((chainNow + 2 * 3600) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const i = await directAuthorized(w, { amountMinor: "7000000", purpose: "one reader", expiresAt });
    await submitIntent(submitterDeps(w, { relay: dropped }), w.tenantId, i.intentId);
    await increaseTime(w.stack, 24 * 3600);
    const single = reconcilerDeps(w, { readers: [w.readers[0]!], observationWindowSeconds: 0 });
    expect(await reconcileIntent(single, w.tenantId, i.intentId)).toMatchObject({ to: "UNKNOWN" });
    expect(await reconcileIntent(single, w.tenantId, i.intentId)).toMatchObject({ to: "UNKNOWN" });
    expect(await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId)).toMatchObject({
      to: "FAILED",
      verdict: "EXPIRED_UNEXECUTED",
    });
  });
});
