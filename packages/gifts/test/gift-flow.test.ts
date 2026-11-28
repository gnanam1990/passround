// M05 integration (03-TEST-PLAN.md): draft → passkey approval → funded (reconciled from vault events) → notice queued.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Attribution } from "ox/erc8021";
import { withTenantTx } from "@passround/domain";
import { createGiftDraft, getApproval, reconcileAll, submitApproval, GiftError } from "../src/index.ts";
import { buildGiftWorld, type GiftWorld, type User } from "./world.ts";

let w: GiftWorld;
let alice: User;

beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("tg:alice");
  await w.mint(alice.account, 10n * 10n ** 8n);
}, 120_000);
afterAll(async () => w?.stop());

const draft = (over: Record<string, unknown> = {}) =>
  createGiftDraft(w.deps, {
    channel: "telegram",
    senderIdentity: "tg:alice",
    chatRef: "-100777",
    ticker: "DEV",
    shares: "1",
    audience: { kind: "chat" },
    slots: 4,
    message: "for the group",
    ...over,
  });

async function giftRow(giftId: string) {
  return withTenantTx(w.db.pool, w.deps.tenantId, async (c) => {
    const g = await c.query("SELECT status, fund_tx FROM gifts WHERE gift_id = $1", [giftId]);
    const s = await c.query("SELECT slot, state FROM gift_slots WHERE gift_id = $1 ORDER BY slot", [giftId]);
    const n = await c.query("SELECT kind, dedupe_key FROM gift_notices WHERE gift_id = $1", [giftId]);
    return { gift: g.rows[0], slots: s.rows, notices: n.rows };
  });
}

describe("gift draft", () => {
  it("splits shares into raw slots and prepares an approval", async () => {
    const r = await draft();
    expect(r.preview).toMatchObject({
      symbol: "DEV",
      shares: "1",
      sharesPerSlot: "0.25",
      totalRaw: "100000000",
      slots: 4,
    });
    expect(r.approvalUrl).toMatch(/^https:\/\/app\.passround\.test\/a\/[A-Za-z0-9_-]{16,}$/);
    expect(r.giftUrl).toMatch(/^https:\/\/app\.passround\.test\/g\//);
    expect(r.linkSecret).toBeNull();
    const a = await getApproval(w.deps, r.approvalId);
    expect(a).toMatchObject({ kind: "FUND", state: "PENDING", giftId: r.giftId });
    expect((await giftRow(r.giftId)).gift.status).toBe("DRAFT");
  });

  it.each([
    [{ ticker: "NOPE" }, "UNKNOWN_TICKER"],
    [{ senderIdentity: "tg:stranger" }, "UNKNOWN_SENDER"],
    [{ shares: "0.00000003", slots: 4 }, "AMOUNT_TOO_SMALL"],
    [{ shares: "21", slots: 2 }, "CAP_EXCEEDED"], // 10.5 per slot > 10
    [{ shares: "26", slots: 10 }, "CAP_EXCEEDED"],
    [{ notBefore: "2020-01-01T00:00:00Z" }, "BAD_WINDOW"],
    [{ audience: { kind: "person" } }, "INVALID_REQUEST"],
    [{ chatRef: undefined }, "INVALID_REQUEST"],
  ])("refuses %j with %s", async (over, code) => {
    await expect(draft(over)).rejects.toMatchObject({ code });
  });

  it("a link gift returns its secret once, in the link fragment only", async () => {
    const r = await draft({ audience: { kind: "link" }, chatRef: undefined });
    expect(r.linkSecret).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.giftUrl.endsWith(`#s=${r.linkSecret!.slice(2)}`)).toBe(true);
  });
});

describe("approval and funding", () => {
  it("the sender's passkey approves; the gift is funded in one sponsored operation and reconciled", async () => {
    const r = await draft({ shares: "2", slots: 2 });
    const tx = await submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash));
    expect(tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await getApproval(w.deps, r.approvalId)).state).toBe("CONFIRMED");
    expect(await w.balance(w.deps.addresses.vault)).toBe(2n * 10n ** 8n);
    expect(await w.stack.publicClient.getBalance({ address: alice.account })).toBe(0n); // the paymaster paid gas

    // The Builder Code rides inside the user operation's callData.
    const t = await w.stack.publicClient.getTransaction({ hash: tx });
    expect(t.input).toContain(Attribution.toDataSuffix({ codes: ["bc_passround_test"] }).slice(2));

    expect(await reconcileAll(w.deps)).toBeGreaterThanOrEqual(1);
    const row = await giftRow(r.giftId);
    expect(row.gift).toMatchObject({ status: "FUNDED", fund_tx: tx });
    expect(row.slots).toEqual([
      { slot: 0, state: "OPEN" },
      { slot: 1, state: "OPEN" },
    ]);
    expect(row.notices).toEqual([{ kind: "FUNDED", dedupe_key: `funded:${r.giftId}` }]);
    // Replaying the chain changes nothing.
    await reconcileAll(w.deps);
    expect((await giftRow(r.giftId)).notices).toHaveLength(1);
  });

  it("refuses a passkey that is not the sender's, and a second submission", async () => {
    const mallory = await w.user("tg:mallory");
    const r = await draft({ shares: "1", slots: 1 });
    await expect(submitApproval(w.deps, r.approvalId, mallory.auth.assert(r.userOpHash))).rejects.toMatchObject({
      code: "BAD_PASSKEY",
    });
    expect((await getApproval(w.deps, r.approvalId)).state).toBe("PENDING");
    await submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash));
    await expect(submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash))).rejects.toMatchObject({
      code: "NOT_OPEN",
    });
  });

  it("an expired approval cannot be used", async () => {
    const r = await draft({ shares: "1", slots: 1 });
    w.setNow(new Date(Date.now() + 31 * 60 * 1000));
    try {
      await expect(submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash))).rejects.toBeInstanceOf(
        GiftError,
      );
      expect((await getApproval(w.deps, r.approvalId)).state).toBe("EXPIRED");
    } finally {
      w.setNow(null);
    }
  });

  it("an unknown approval id is not found", async () => {
    await expect(getApproval(w.deps, "nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(getApproval(w.deps, "x".repeat(22))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
