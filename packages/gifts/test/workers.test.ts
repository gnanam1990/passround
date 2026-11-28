// M05 workers (03-TEST-PLAN.md): the expiry worker refunds all open slots once, idempotent across restarts; the
// corporate-action watcher notifies once per gift; notices back off and are delivered once; eligibility rows go
// 30 days after the gift closes; public stats come from chain events.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { increaseTime } from "@passround/chain";
import { withTenantTx } from "@passround/domain";
import {
  checkEligibility,
  createGiftDraft,
  dispatchGiftNotices,
  publicStats,
  purgeEligibility,
  reconcileAll,
  refundExpiredGifts,
  StockCatalog,
  submitApproval,
  watchCorporateActions,
  type GiftNotice,
} from "../src/index.ts";
import { buildGiftWorld, type GiftWorld, type User } from "./world.ts";

let w: GiftWorld;
let alice: User;

beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("tg:alice");
  await w.mint(alice.account, 40n * 10n ** 8n);
}, 120_000);
afterAll(async () => w?.stop());

async function fundedGift(slots = 3, shares = "0.3"): Promise<Hex> {
  const r = await createGiftDraft(w.deps, {
    channel: "telegram",
    senderIdentity: "tg:alice",
    chatRef: "-1",
    ticker: "DEV",
    shares,
    audience: { kind: "chat" },
    slots,
    expiresInDays: 1,
  });
  await submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash));
  await reconcileAll(w.deps);
  return r.giftId;
}

const q = <T>(sql: string, args: unknown[] = []) =>
  withTenantTx(w.db.pool, w.deps.tenantId, async (c) => (await c.query(sql, args)).rows as T[]);

describe("corporate-action watcher", () => {
  it("records an action and notifies each open gift of that stock once", async () => {
    const g1 = await fundedGift();
    const g2 = await fundedGift();
    const uuid = "6f1c2b8e-3d4a-4b5c-9e7f-0a1b2c3d4e5f";
    const logs = {
      async getLogs() {
        return [
          {
            blockNumber: 1n,
            transactionHash: `0x${"ab".repeat(32)}`,
            args: { id: "7", description: "2-for-1 split", uri: `https://api.example/corporate-actions/${uuid}` },
          },
        ];
      },
    };
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: "ANNOUNCED" }) });
    const src = { logs, fetch, fromBlock: 0n } as never;
    expect(await watchCorporateActions(w.deps, src)).toBe(2);
    expect(await watchCorporateActions(w.deps, src)).toBe(0); // once per gift
    const rows = await q<{ gift_id: string; payload: { actionId: string } }>(
      "SELECT gift_id, payload FROM gift_notices WHERE kind = 'CORPORATE_ACTION' ORDER BY gift_id",
    );
    expect(rows.map((r) => r.gift_id).sort()).toEqual([g1, g2].sort());
    expect(rows[0]!.payload.actionId).toBe(uuid);
    const ca = await w.db.pool.query("SELECT status FROM corporate_actions WHERE action_id = $1", [uuid]);
    expect(ca.rows).toEqual([{ status: "ANNOUNCED" }]);
  });
});

describe("notice outbox", () => {
  it("delivers each notice once and backs off after a failure", async () => {
    await fundedGift(1, "0.1");
    let fail = true;
    const seen: GiftNotice[] = [];
    const send = async (n: GiftNotice) => {
      if (fail) throw new Error("telegram is down at https://api.telegram.org/bot123:SECRET/sendMessage");
      seen.push(n);
    };
    const first = await dispatchGiftNotices(w.deps, send);
    expect(first.delivered).toBe(0);
    expect(first.failed).toBeGreaterThan(0);
    expect(JSON.stringify(w.logs)).not.toContain("SECRET"); // URLs are stripped from logged errors
    fail = false;
    expect((await dispatchGiftNotices(w.deps, send)).delivered).toBe(0); // backing off
    w.setNow(new Date(Date.now() + 2 * 60_000));
    try {
      const again = await dispatchGiftNotices(w.deps, send);
      expect(again.delivered).toBe(first.failed);
      expect((await dispatchGiftNotices(w.deps, send)).delivered).toBe(0);
    } finally {
      w.setNow(null);
    }
    expect(new Set(seen.map((n) => n.noticeId)).size).toBe(seen.length);
  });
});

describe("expiry refunder", () => {
  it("refunds every open slot after expiry once, even when run again before reconciling", async () => {
    const giftId = await fundedGift(3, "0.3");
    // A final refusal refunds slot 0 right away.
    await checkEligibility(w.deps, {
      giftId,
      slot: 0,
      declaredCountry: "US",
      declaredAdult: true,
      principal: { channel: "telegram", platformUserId: "mike", chatRef: "-1" },
      signalCountry: "ID",
    });
    expect((await refundExpiredGifts(w.deps)).slots).toBe(0); // not expired yet
    await increaseTime(w.stack, 2 * 86_400);
    const before = await w.balance(alice.account);
    const run1 = await refundExpiredGifts(w.deps);
    expect(run1.slots).toBeGreaterThanOrEqual(2);
    const run2 = await refundExpiredGifts(w.deps); // a restart before reconciliation
    expect(run2.slots).toBe(0);
    await reconcileAll(w.deps);
    const states = await q<{ state: string }>("SELECT state FROM gift_slots WHERE gift_id = $1 ORDER BY slot", [
      giftId,
    ]);
    expect(states.map((s) => s.state)).toEqual(["REFUNDED_INELIGIBLE", "REFUNDED_EXPIRED", "REFUNDED_EXPIRED"]);
    expect(await w.balance(alice.account)).toBeGreaterThan(before);
    expect((await q<{ status: string }>("SELECT status FROM gifts WHERE gift_id = $1", [giftId]))[0]!.status).toBe(
      "CLOSED",
    );
    expect((await refundExpiredGifts(w.deps)).slots).toBe(0);
  });
});

describe("privacy", () => {
  it("deletes eligibility rows 30 days after the gift closed, and keeps the rest", async () => {
    const closed = `SELECT count(*) AS n FROM eligibility_checks e
                      JOIN gifts g ON g.tenant_id = e.tenant_id AND g.gift_id = e.gift_id WHERE g.status = 'CLOSED'`;
    expect(Number((await q<{ n: string }>(closed))[0]!.n)).toBeGreaterThan(0);
    expect(await purgeEligibility(w.deps)).toBe(0); // closed today
    w.setNow(new Date(Date.now() + 31 * 86_400_000));
    try {
      expect(await purgeEligibility(w.deps)).toBeGreaterThan(0);
    } finally {
      w.setNow(null);
    }
    expect(Number((await q<{ n: string }>(closed))[0]!.n)).toBe(0);
  });
});

describe("public stats and the stock catalog", () => {
  it("counts gifts and slots from chain events, with explorer links", async () => {
    const s = await publicStats(w.deps, { fromBlock: 0n, explorer: "https://sepolia.basescan.org/" });
    const funded = await w.db.pool.query("SELECT count(*) AS n, sum(slots) AS s FROM gifts WHERE fund_tx IS NOT NULL");
    expect(s.giftsFunded).toBe(Number(funded.rows[0].n));
    expect(s.slotsFunded).toBe(Number(funded.rows[0].s));
    expect(s.slotsRefunded).toBeGreaterThanOrEqual(3);
    expect(s.recent[0]!.url).toMatch(/^https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]{64}$/);
  });

  it("the stock catalog loads every page and lists the stocks", async () => {
    const first = {
      tokens: [{ symbol: "NVDAc", name: "NVIDIA", contract_address: `0x${"b2".repeat(20)}`, decimals: 8 }],
      next_page_token: "p2",
    };
    const second = {
      tokens: [{ symbol: "TSLAc", name: "Tesla", contract_address: `0x${"b3".repeat(20)}`, decimals: 8 }],
    };
    const fetch = async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.includes("page_token=p2") ? second : first),
    });
    const cat = new StockCatalog(fetch);
    expect(cat.list().stocks).toEqual([]);
    expect(await cat.refresh()).toBe(2);
    expect(cat.list().stocks.map((s) => s.symbol)).toEqual(["NVDAc", "TSLAc"]);
    expect(cat.list().refreshedAt).not.toBeNull();
  });
});
