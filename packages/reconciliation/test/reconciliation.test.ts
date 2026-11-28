// T-012, T-014, T-015, T-017 — fenced submission and independent Arc reconciliation (local chain).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import { encodeAssertion, mine, setAutomine, usdcBalance } from "@passround/chain";
import { acceptChannelCommand, hexToBuf, withTenantTx } from "@passround/domain";
import { loadAuthorizedEnvelope } from "@passround/policy";
import { openCases, reconcileAll, reconcileIntent, submitIntent } from "../src/index.ts";
import {
  authorize,
  claimAuthorized,
  count,
  directAuthorized,
  eventsOf,
  pay,
  reconcilerDeps,
  recipientWithCredential,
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

describe("T-012 confirm direct registered transfer", () => {
  it("is SUBMITTED before any receipt and CONFIRMED only from the canonical receipt and exact transfer", async () => {
    const intent = await directAuthorized(w, { amountMinor: "11000000" });
    const before = await usdcBalance(w.stack, bob.account);
    await setAutomine(w.stack, false);
    try {
      const s = await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
      expect(s.kind).toBe("SUBMITTED");
      expect(await stateOf(w, intent.intentId)).toBe("SUBMITTED");
      // Bundler acceptance is not settlement: no receipt yet, so nothing is projected.
      const pending = await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
      expect(pending.to).toBe("SUBMITTED");
      await mine(w.stack);
    } finally {
      await setAutomine(w.stack, true);
    }
    const done = await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
    expect(done).toMatchObject({ to: "CONFIRMED", verdict: "CONFIRMED_DIRECT" });
    expect((await usdcBalance(w.stack, bob.account)) - before).toBe(11_000_000n);
    const ev = await eventsOf(w, intent.intentId);
    expect(ev.map((e) => e.toState)).toEqual([
      "DRAFT",
      "APPROVAL_REQUIRED",
      "AUTHORIZED",
      "SUBMITTING",
      "SUBMITTED",
      "CONFIRMED",
    ]);
    const obs = await count(w, "SELECT count(*) FROM chain_observations WHERE intent_id = $1", [
      hexToBuf(intent.intentId),
    ]);
    expect(obs).toBeGreaterThanOrEqual(4); // two readers x two observations
  });

  it("a raw USDC transfer that bypasses ClaimVault is never accepted as settlement evidence", async () => {
    const intent = await directAuthorized(w, { amountMinor: "12000000" });
    // Raw sender -> recipient transfer of the exact amount (e.g. App Kit send), outside ClaimVault.
    const { encodeExecute } = await import("@passround/chain");
    const { op } = await withTenantTx(w.db.pool, w.tenantId, (c) =>
      loadAuthorizedEnvelope(c, w.tenantId, intent.intentId),
    );
    const raw = {
      ...op,
      callData: encodeExecute({
        target: w.stack.addresses.usdc,
        value: 0n,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [bob.account, 12_000_000n] }),
      }),
    };
    raw.signature = encodeAssertion(w.sender.auth.assert(w.bundler.hashOf(raw)));
    await w.stack.publicClient.waitForTransactionReceipt({ hash: (await w.bundler.relay(raw)).txHash });
    // The approved operation itself can no longer run (nonce consumed); its digest was never used.
    await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    const r = await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
    expect(r.to).not.toBe("CONFIRMED");
    expect(await stateOf(w, intent.intentId)).not.toBe("CONFIRMED");
  });
});

describe("T-014 replayed operation digest", () => {
  it("concurrent submissions create one attempt; DB and onchain layers each fail closed on replay", async () => {
    const intent = await directAuthorized(w, { amountMinor: "13000000" });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => submitIntent(submitterDeps(w), w.tenantId, intent.intentId)),
    );
    expect(results.filter((r) => r.kind === "SUBMITTED")).toHaveLength(1);
    expect(results.filter((r) => r.kind === "EXISTING")).toHaveLength(4);
    expect(
      await count(w, "SELECT count(*) FROM submission_attempts WHERE intent_id = $1", [hexToBuf(intent.intentId)]),
    ).toBe(1);
    await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
    const bobAfter = await usdcBalance(w.stack, bob.account);

    // Layer 1 (database): a second attempt row for the same intent is refused by constraints.
    await expect(
      w.db.pool.query(
        `INSERT INTO submission_attempts (tenant_id, intent_id, submission_generation, fencing_token, worker_id) VALUES ($1, $2, 2, 2, 'rogue')`,
        [w.tenantId, hexToBuf(intent.intentId)],
      ),
    ).rejects.toThrow(/submission_attempts_single/);
    // Layer 2 (onchain), with the application bypassed: replaying the same envelope fails at EntryPoint,
    // and a freshly signed envelope for the same operation digest is refused by ClaimVault.
    const { op } = await withTenantTx(w.db.pool, w.tenantId, (c) =>
      loadAuthorizedEnvelope(c, w.tenantId, intent.intentId),
    );
    await expect(
      w.bundler.relay(op).then((r) => w.stack.publicClient.waitForTransactionReceipt({ hash: r.txHash })),
    ).resolves.toMatchObject({
      status: "reverted",
    });
    const nonce = await w.readers[0]!.entryPointNonce(op.sender);
    const again = { ...op, nonce };
    again.signature = encodeAssertion(w.sender.auth.assert(w.bundler.hashOf(again)));
    await w.stack.publicClient.waitForTransactionReceipt({ hash: (await w.bundler.relay(again)).txHash });
    expect(await usdcBalance(w.stack, bob.account)).toBe(bobAfter);
    expect(await stateOf(w, intent.intentId)).toBe("CONFIRMED");
  });
});

describe("T-015 recover lost submission response", () => {
  it("broadcast + lost response -> UNKNOWN; a restarted reconciler finds the UserOperation by hash without resubmitting", async () => {
    const carol = await recipientWithCredential(w, "tg:@carol15");
    const { bindViaInvitation } = await import("./helpers.ts");
    await bindViaInvitation(w, carol);
    const intent = await claimAuthorized(w, carol, { amountMinor: "14000000" });
    w.bundler.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    const relayedBefore = w.bundler.relayed.length;
    const s = await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    w.bundler.fault = "NONE";
    expect(s.kind).toBe("UNKNOWN");
    const cases = await withTenantTx(w.db.pool, w.tenantId, (c) => openCases(c, w.tenantId, intent.intentId));
    expect(cases.map((x) => x.reason)).toContain("UNKNOWN_OUTCOME");
    // No automatic economic replay: submitting again returns the existing intent.
    expect((await submitIntent(submitterDeps(w), w.tenantId, intent.intentId)).kind).toBe("EXISTING");
    const restarted = reconcilerDeps(w);
    const r = await reconcileIntent(restarted, w.tenantId, intent.intentId);
    expect(r).toMatchObject({ to: "CLAIMABLE", verdict: "FUNDED_CLAIM" });
    expect(w.bundler.relayed.length - relayedBefore).toBe(1);
    expect(
      await count(w, "SELECT count(*) FROM reconciliation_cases WHERE intent_id = $1 AND state <> 'RESOLVED'", [
        hexToBuf(intent.intentId),
      ]),
    ).toBe(0);
  });
});

describe("T-017 preserve UNKNOWN on provider disagreement", () => {
  it.each([
    ["HIDE_RECEIPTS", "lagging provider without receipt"],
    ["MALFORMED_LOGS", "provider returning a receipt without logs"],
    ["TIMEOUT", "provider timing out"],
  ] as const)("%s (%s) keeps the intent UNKNOWN with a case, then converges", async (fault, _why) => {
    const intent = await directAuthorized(w, { amountMinor: "15000000", purpose: `disagree-${fault}` });
    await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    w.rpcState.fault = fault;
    try {
      const r1 = await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
      expect(r1.to).toBe("UNKNOWN");
      const r2 = await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
      expect(r2.to).toBe("UNKNOWN");
      expect(
        await count(
          w,
          "SELECT count(*) FROM reconciliation_cases WHERE intent_id = $1 AND reason = 'PROVIDER_DISAGREEMENT' AND state = 'OPEN'",
          [hexToBuf(intent.intentId)],
        ),
      ).toBe(1);
    } finally {
      w.rpcState.fault = "NONE";
    }
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId)).to).toBe("CONFIRMED");
  });

  it("while UNKNOWN, a retry with a new idempotency key and new digest is denied; the late prior success supersedes it", async () => {
    const first = await directAuthorized(w, { amountMinor: "16000000", purpose: "same payment" });
    w.bundler.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    await submitIntent(submitterDeps(w), w.tenantId, first.intentId);
    w.bundler.fault = "NONE";
    w.rpcState.fault = "HIDE_RECEIPTS";
    try {
      expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, first.intentId)).to).toBe("UNKNOWN");
      // The user (or any operator role) retries: new source event => new idempotency key and new digest.
      const retry = await acceptChannelCommand(w.journal, pay(w, { amountMinor: "16000000", purpose: "same payment" }));
      if (retry.kind !== "ACCEPTED") throw new Error(retry.kind);
      expect(retry.intent.operationDigest).not.toBe(first.operationDigest);
      const authorized = await authorize(w, retry.intent);
      await expect(submitIntent(submitterDeps(w), w.tenantId, authorized.intentId)).rejects.toThrow(
        /prior attempt for this payment is unresolved/,
      );
      expect(await stateOf(w, authorized.intentId)).toBe("AUTHORIZED");
      w.rpcState.fault = "NONE";
      // Late success of the first attempt: confirmed, and the retry can never execute.
      expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, first.intentId)).to).toBe("CONFIRMED");
      expect(await stateOf(w, authorized.intentId)).toBe("REJECTED");
      expect((await eventsOf(w, authorized.intentId)).at(-1)?.reasonCode).toBe("DUPLICATE_OF_LATE_SUCCESS");
      expect((await submitIntent(submitterDeps(w), w.tenantId, authorized.intentId)).kind).toBe("EXISTING");
    } finally {
      w.rpcState.fault = "NONE";
    }
  });

  it("restart recovery replays observations for every nonterminal intent without resubmitting", async () => {
    const relayed = w.bundler.relayed.length;
    const results = await reconcileAll(reconcilerDeps(w), w.tenantId);
    for (const r of results)
      expect(["CONFIRMED", "CLAIMABLE", "UNKNOWN", "SUBMITTED", "FAILED", "REVERTED"]).toContain(r.to);
    expect(w.bundler.relayed.length).toBe(relayed);
  });
});

export type { Hex };
