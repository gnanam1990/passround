// Regression tests for audit run-1 (docs/security/audits/2026-11-14-cloudflare-quick): F-18, F-19, F-20.
// Real anvil + PostgreSQL + passkeys. Each test reproduces the source-traced failure path, then shows the fix.
import { http, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChainReader, encodeAssertion, increaseTime, type PackedUserOperation } from "@passround/chain";
import { hexToBuf, providerErrorSummary, redactUrls, type IntentRecord } from "@passround/domain";
import {
  authorizeAction,
  prepareAction,
  reconcileAction,
  reconcileIntent,
  submitAction,
  submitIntent,
  type ActionType,
} from "../src/index.ts";
import {
  actionDeps,
  claimAuthorized,
  count,
  directAuthorized,
  reconcilerDeps,
  stateOf,
  submitterDeps,
  world,
  type Party,
  type World,
} from "./helpers.ts";

let w: World;
beforeAll(async () => {
  ({ w } = await world());
}, 240_000);
afterAll(() => w.stop());

const CANARY = "CANARYRPCKEY0001";

/** A relay that times out without broadcasting, with a credential-bearing URL in its error text. */
const timeoutRelay = {
  relay: async (): Promise<{ userOpHash: Hex; txHash: Hex }> => {
    throw new Error(
      `HTTP request timed out.\n\nURL: https://rpc.example.invalid/v2/${CANARY}?apikey=${CANARY}\nVersion: viem@2`,
    );
  },
};

async function authorizeSigned(intent: IntentRecord, type: ActionType, signer: Party) {
  const prep = await prepareAction(actionDeps(w), w.tenantId, intent.intentId, type);
  const signed: PackedUserOperation = {
    ...prep.unsignedUserOperation,
    signature: encodeAssertion(signer.auth.assert(prep.userOpHash)),
  };
  return { prep, action: await authorizeAction(actionDeps(w), w.tenantId, intent.intentId, type, signed) };
}

describe("F-20 provider error text never carries credential-bearing URLs into evidence", () => {
  it("summarizer keeps the error class and first line, replaces URLs and key parameters", () => {
    const e = Object.assign(new Error(`HTTP request failed.\n\nURL: https://arc.example/v2/${CANARY}`), {
      name: "HttpRequestError",
    });
    expect(providerErrorSummary(e)).toBe("HttpRequestError: HTTP request failed.");
    expect(redactUrls(`see https://x.example/v2/${CANARY} and token=${CANARY}`)).not.toContain(CANARY);
  });

  it("a failing reader's error and a timed-out relay's error are stored without the canary", async () => {
    const i = await directAuthorized(w, { amountMinor: "7000000", purpose: "f20" });
    const sub = await submitIntent(submitterDeps(w, { relay: timeoutRelay }), w.tenantId, i.intentId);
    expect(sub.intent.state).toBe("UNKNOWN");
    const failing = new ChainReader(
      http(`http://127.0.0.1:9/v2/${CANARY}?key=${CANARY}`, { retryCount: 0, timeout: 2000 }),
      w.readers[0]!.addresses,
      "failing",
    );
    await reconcileIntent(reconcilerDeps(w, { readers: [w.readers[0]!, failing] }), w.tenantId, i.intentId);
    const rows = await w.db.pool.query("SELECT decoded::text AS d FROM chain_observations WHERE intent_id = $1", [
      hexToBuf(i.intentId),
    ]);
    expect(rows.rows.some((r) => r.d.includes("ERROR") || r.d.includes("error"))).toBe(true);
    for (const r of rows.rows) expect(r.d).not.toContain(CANARY);
    const events = await w.db.pool.query("SELECT payload::text AS p FROM intent_events WHERE intent_id = $1", [
      hexToBuf(i.intentId),
    ]);
    for (const r of events.rows) expect(r.p).not.toContain(CANARY);
  });
});

describe("F-19 FAILED needs a unanimous, pre-observation expiry witness", () => {
  it("one reader reporting a future head cannot finalize an unexecuted operation; all readers past expiry can", async () => {
    const i = await directAuthorized(w, { amountMinor: "8000000", purpose: "f19" });
    const sub = await submitIntent(submitterDeps(w, { relay: timeoutRelay }), w.tenantId, i.intentId);
    expect(sub.intent.state).toBe("UNKNOWN");
    // readers[0] claims chain time is already past expiry; the other reader shows real (earlier) time.
    const ahead = Object.assign(Object.create(Object.getPrototypeOf(w.readers[0]!)), w.readers[0]!, {
      blockTimestamp: async () => i.terms.expiresAt + 1000n,
    }) as ChainReader;
    const r1 = await reconcileIntent(reconcilerDeps(w, { readers: [ahead, w.readers[1]!] }), w.tenantId, i.intentId);
    expect(r1.to).toBe("UNKNOWN");
    expect(await stateOf(w, i.intentId)).toBe("UNKNOWN");
    // Once every reader's head is past expiry before observing, non-occurrence is provable.
    await increaseTime(w.stack, 2 * 24 * 3600);
    const r2 = await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId);
    expect(r2).toMatchObject({ to: "FAILED", verdict: "EXPIRED_UNEXECUTED" });
    const ev = await w.db.pool.query(
      "SELECT payload FROM intent_events WHERE intent_id = $1 AND event_type = 'OPERATION_IMPOSSIBLE'",
      [hexToBuf(i.intentId)],
    );
    expect(ev.rows[0].payload.expiryWitness).toHaveLength(w.readers.length);
  });
});

describe("F-18 a nonce-unconsumed terminal action does not block a contract-permitted retry", () => {
  let fresh: World;
  let freshBob: Party;
  beforeAll(async () => {
    ({ w: fresh, bob: freshBob } = await world());
  }, 240_000);
  afterAll(() => fresh.stop());

  it("claim rejected before broadcast (REVERTED, nonce unchanged) can be re-authorized and then settles", async () => {
    const saved = w;
    w = fresh;
    try {
      const intent = await claimAuthorized(w, freshBob, { amountMinor: "9000000", purpose: "f18" });
      await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
      expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId)).to).toBe("CLAIMABLE");

      const first = await authorizeSigned(intent, "CLAIM", freshBob);
      w.bundler.fault = "REJECT_BEFORE_BROADCAST";
      expect((await submitAction(actionDeps(w), w.tenantId, first.action.actionId)).state).toBe("REVERTED");
      w.bundler.fault = "NONE";

      // Same nonce, same canonical calldata: the retry reproduces the identical UserOperation hash.
      const retry = await authorizeSigned(intent, "CLAIM", freshBob);
      expect(retry.prep.userOpHash).toBe(first.prep.userOpHash);
      expect(retry.action.duplicate).toBeFalsy();
      expect(retry.action.actionId).not.toBe(first.action.actionId);
      expect(retry.action.state).toBe("AUTHORIZED");
      // While it is live, the same envelope is idempotent again.
      const again = await authorizeSigned(intent, "CLAIM", freshBob);
      expect(again.action).toMatchObject({ actionId: retry.action.actionId, duplicate: true });

      await submitAction(actionDeps(w), w.tenantId, retry.action.actionId);
      expect((await reconcileAction(actionDeps(w), w.tenantId, retry.action.actionId)).state).toBe("CONFIRMED");
      expect(await stateOf(w, intent.intentId)).toBe("CLAIMED");
      // History keeps both rows; exactly one action confirmed.
      expect(
        await count(w, "SELECT count(*) FROM economic_actions WHERE intent_id = $1", [hexToBuf(intent.intentId)]),
      ).toBe(2);
      expect(
        await count(w, "SELECT count(*) FROM economic_actions WHERE intent_id = $1 AND state = 'CONFIRMED'", [
          hexToBuf(intent.intentId),
        ]),
      ).toBe(1);
      // A CONFIRMED action still blocks any duplicate row.
      await expect(
        w.db.pool.query(
          "INSERT INTO economic_actions SELECT tenant_id, gen_random_uuid(), intent_id, action_type, actor, action_digest, calldata_hash, signed_user_op, user_op_hash, envelope_digest, consent, expires_at_unix, 'AUTHORIZED', 0, NULL, NULL, NULL, 0, now(), now() FROM economic_actions WHERE intent_id = $1 AND state = 'CONFIRMED'",
          [hexToBuf(intent.intentId)],
        ),
      ).rejects.toThrow(/economic_actions_live_|economic_actions_one_open/);
    } finally {
      w = saved;
    }
  });
});
