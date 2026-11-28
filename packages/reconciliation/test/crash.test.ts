// T-016 (mined revert) and T-018 (journal recovery after interruption at every durable boundary).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClaimVaultArtifact, increaseTime, usdcBalance } from "@passround/chain";
import { bufToHex, getIntent, hexToBuf, withTenantTx } from "@passround/domain";
import {
  OutboxDispatcher,
  reconcileAll,
  reconcileIntent,
  recoverExpiredSubmissions,
  SimulatedCrash,
  submitIntent,
  type ChannelSender,
} from "../src/index.ts";
import { observeFunding } from "../src/evidence.ts";
import {
  count,
  directAuthorized,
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

const crash = (point: string) => () => {
  throw new SimulatedCrash(point);
};
const expireLeases = () =>
  w.db.pool.query(
    "UPDATE submission_attempts SET lease_expires_at = now() - interval '1 second' WHERE result_class = 'IN_FLIGHT'",
  );

describe("T-018 recover journal after restart", () => {
  it("crash before the submission journal commits: nothing persisted, a restarted submitter proceeds normally", async () => {
    const intent = await directAuthorized(w, { amountMinor: "10000000", purpose: "crash-before-commit" });
    await expect(
      submitIntent(
        submitterDeps(w, { faults: { beforeClaimCommit: crash("before commit") } }),
        w.tenantId,
        intent.intentId,
      ),
    ).rejects.toThrow(SimulatedCrash);
    expect(await stateOf(w, intent.intentId)).toBe("AUTHORIZED");
    expect(
      await count(w, "SELECT count(*) FROM submission_attempts WHERE intent_id = $1", [hexToBuf(intent.intentId)]),
    ).toBe(0);
    expect((await submitIntent(submitterDeps(w), w.tenantId, intent.intentId)).kind).toBe("SUBMITTED");
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId)).to).toBe("CONFIRMED");
  });

  it("crash after the execution claim but before relay: UNKNOWN, never resubmitted; impossible once expired", async () => {
    const intent = await directAuthorized(w, { amountMinor: "10100000", purpose: "crash-after-claim" });
    await expect(
      submitIntent(
        submitterDeps(w, { faults: { afterClaimCommit: crash("after claim") } }),
        w.tenantId,
        intent.intentId,
      ),
    ).rejects.toThrow(SimulatedCrash);
    expect(await stateOf(w, intent.intentId)).toBe("SUBMITTING");
    expect((await submitIntent(submitterDeps(w), w.tenantId, intent.intentId)).kind).toBe("EXISTING");
    await expireLeases();
    expect(await recoverExpiredSubmissions(w.db.pool, w.tenantId)).toContain(intent.intentId);
    expect(await stateOf(w, intent.intentId)).toBe("UNKNOWN");
    // Nothing was broadcast: reconciliation finds nothing and must keep UNKNOWN while it could still run.
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId)).to).toBe("UNKNOWN");
    expect((await submitIntent(submitterDeps(w), w.tenantId, intent.intentId)).kind).toBe("EXISTING");
    // Later scenarios in this file move chain time past expiry, which settles this case (see last test).
  });

  it("crash after broadcast: the restarted path recovers the outcome from chain evidence only", async () => {
    const intent = await directAuthorized(w, { amountMinor: "10200000", purpose: "crash-after-broadcast" });
    const before = await usdcBalance(w.stack, bob.account);
    await expect(
      submitIntent(
        submitterDeps(w, { faults: { afterBroadcast: crash("after broadcast") } }),
        w.tenantId,
        intent.intentId,
      ),
    ).rejects.toThrow(SimulatedCrash);
    expect(await stateOf(w, intent.intentId)).toBe("SUBMITTING");
    await expireLeases();
    await recoverExpiredSubmissions(w.db.pool, w.tenantId);
    expect(await stateOf(w, intent.intentId)).toBe("UNKNOWN");
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId)).to).toBe("CONFIRMED");
    expect((await usdcBalance(w.stack, bob.account)) - before).toBe(10_200_000n);
  });

  it("crash after receipt persistence but before projection: replay is idempotent", async () => {
    const intent = await directAuthorized(w, { amountMinor: "10300000", purpose: "crash-after-observation" });
    await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    await expect(
      reconcileIntent(
        reconcilerDeps(w, { faults: { afterObservation: crash("after observation") } }),
        w.tenantId,
        intent.intentId,
      ),
    ).rejects.toThrow(SimulatedCrash);
    expect(await stateOf(w, intent.intentId)).toBe("SUBMITTED");
    const obs = await count(w, "SELECT count(*) FROM chain_observations WHERE intent_id = $1", [
      hexToBuf(intent.intentId),
    ]);
    expect(obs).toBe(2);
    for (let i = 0; i < 3; i++) await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
    expect(await stateOf(w, intent.intentId)).toBe("CONFIRMED");
    const events = await eventsOf(w, intent.intentId);
    expect(events.filter((e) => e.toState === "CONFIRMED")).toHaveLength(1);
  });

  it("crash before outbox delivery: the restarted dispatcher delivers each projection once and never invents state", async () => {
    const delivered: string[] = [];
    const sender: ChannelSender = {
      async deliver(m) {
        delivered.push(`${m.intentId}:${(m.payload as { state: string }).state}`);
        return { result: "DELIVERED", providerRef: m.dedupeKey };
      },
    };
    const d1 = new OutboxDispatcher(w.db.pool, { TELEGRAM: sender });
    await d1.dispatchDue(w.tenantId, 500);
    const d2 = new OutboxDispatcher(w.db.pool, { TELEGRAM: sender }); // restart
    await d2.dispatchDue(w.tenantId, 500);
    expect(new Set(delivered).size).toBe(delivered.length);
    for (const entry of delivered) {
      const state = entry.split(":")[1]!;
      expect([
        "DRAFT",
        "APPROVAL_REQUIRED",
        "AUTHORIZED",
        "SUBMITTING",
        "SUBMITTED",
        "CONFIRMED",
        "UNKNOWN",
        "REJECTED",
      ]).toContain(state);
    }
  });

  it("repeated restarts converge on the same canonical history", async () => {
    const before = await count(w, "SELECT count(*) FROM intent_events");
    for (let i = 0; i < 3; i++) await reconcileAll(reconcilerDeps(w), w.tenantId);
    // Only intents still UNKNOWN may gain evidence; no terminal history is rewritten.
    const terminalRewrites = await count(
      w,
      `SELECT count(*) FROM intent_events e JOIN payment_intents p USING (tenant_id, intent_id)
       WHERE p.state = 'CONFIRMED' AND e.event_sequence > p.row_version`,
    );
    expect(terminalRewrites).toBe(0);
    expect(await count(w, "SELECT count(*) FROM intent_events")).toBe(before);
  });
});

describe("T-016 surface mined revert", () => {
  it("a mined operation whose call batch reverts is REVERTED with no confirmed/claimable notification", async () => {
    const intent = await directAuthorized(w, { amountMinor: "10400000", purpose: "will-revert" });
    const pause = await w.stack.guardian.writeContract({
      address: w.stack.addresses.vault,
      abi: ClaimVaultArtifact.abi,
      functionName: "pauseFunding",
    });
    await w.stack.publicClient.waitForTransactionReceipt({ hash: pause });
    const before = await usdcBalance(w.stack, bob.account);
    const s = await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    expect(s.kind).toBe("SUBMITTED"); // the bundler accepted and mined it
    const r = await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
    expect(r).toMatchObject({ to: "REVERTED", verdict: "REVERTED" });
    expect(await usdcBalance(w.stack, bob.account)).toBe(before);
    const outbox = await w.db.pool.query("SELECT payload->>'state' AS s FROM outbox_messages WHERE intent_id = $1", [
      hexToBuf(intent.intentId),
    ]);
    expect(outbox.rows.map((x) => x.s)).not.toContain("CONFIRMED");
    expect(outbox.rows.map((x) => x.s)).toContain("REVERTED");
    const obs = await w.db.pool.query(
      "SELECT decoded FROM chain_observations WHERE intent_id = $1 AND verdict = 'REVERTED' LIMIT 1",
      [hexToBuf(intent.intentId)],
    );
    expect(obs.rows[0].decoded).toMatchObject({ userOpSuccess: false, digestUsed: false });
    // A corrected request is a new operation with a new digest and needs a new approval.
    const governanceUnpause = async () => {
      const p = await w.stack.governance.writeContract({
        address: w.stack.addresses.vault,
        abi: ClaimVaultArtifact.abi,
        functionName: "proposeFundingUnpause",
      });
      await w.stack.publicClient.waitForTransactionReceipt({ hash: p });
      await increaseTime(w.stack, 24 * 3600 + 1);
      const e = await w.stack.governance.writeContract({
        address: w.stack.addresses.vault,
        abi: ClaimVaultArtifact.abi,
        functionName: "executeFundingUnpause",
      });
      await w.stack.publicClient.waitForTransactionReceipt({ hash: e });
    };
    await governanceUnpause();
  });

  it("after chain time passes expiry, a never-broadcast UNKNOWN operation is provably impossible -> FAILED", async () => {
    await increaseTime(w.stack, 2 * 24 * 3600);
    const unknown = await w.db.pool.query("SELECT intent_id FROM payment_intents WHERE state = 'UNKNOWN'");
    expect(unknown.rows.length).toBeGreaterThan(0);
    const results = await reconcileAll(reconcilerDeps(w), w.tenantId);
    const crashed = results.find((r) => r.verdict === "EXPIRED_UNEXECUTED");
    expect(crashed?.to).toBe("FAILED");
  });
});

describe("security scan F30: a relay transaction that reverted before running the operation proves nothing", () => {
  it("is NOT_FOUND (the signed operation can still run), never a final REVERTED", async () => {
    // Any recorded intent will do (funding is paused by now): only the transaction is in question.
    const row = (await w.db.pool.query("SELECT intent_id FROM payment_intents ORDER BY created_at DESC LIMIT 1"))
      .rows[0];
    const intent = (await withTenantTx(w.db.pool, w.tenantId, (c) =>
      getIntent(c, w.tenantId, bufToHex(row.intent_id) as `0x${string}`),
    ))!;
    // A transaction to the vault that reverts at once, as a failed handleOps would: no operation inside it ran.
    const hash = await w.stack.guardian.sendTransaction({
      to: w.stack.addresses.vault,
      data: "0xdeadbeef",
      gas: 100_000n,
    });
    const receipt = await w.stack.publicClient.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("reverted");
    const obs = await observeFunding(w.readers[0]!, intent, {
      userOpHash: `0x${"ab".repeat(32)}`,
      txHash: hash,
      fromBlock: receipt.blockNumber,
    });
    expect(obs.verdict).toBe("NOT_FOUND");
    expect(obs.decoded).toMatchObject({ relayReverted: true, digestUsed: false });
  });
});
