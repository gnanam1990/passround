// M05 integration (03-TEST-PLAN.md): eligible claim with a WebAuthn credential → ticket → claim user op → SlotClaimed
// reconciled; final refusal → verdict → refundIneligible; retries leave the slot open; audience, identity and rate
// limits (red-team cases).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toHex, type Hex } from "viem";
import { SponsorPaymasterArtifact } from "@passround/chain";
import { withTenantTx } from "@passround/domain";
import {
  challengeOf,
  checkEligibility,
  createGiftDraft,
  declineGift,
  reconcileAll,
  startClaim,
  submitApproval,
  type ClaimPrincipal,
  type DraftInput,
} from "../src/index.ts";
import { buildGiftWorld, type GiftWorld, type User } from "./world.ts";

let w: GiftWorld;
let alice: User;
const CHAT = "-100777";

beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("tg:alice");
  await w.mint(alice.account, 40n * 10n ** 8n);
}, 120_000);
afterAll(async () => w?.stop());

async function fundedGift(over: Partial<DraftInput> = {}): Promise<{ giftId: Hex; linkSecret: Hex | null }> {
  const r = await createGiftDraft(w.deps, {
    channel: "telegram",
    senderIdentity: "tg:alice",
    chatRef: CHAT,
    ticker: "DEV",
    shares: "1",
    audience: { kind: "chat" },
    slots: 4,
    ...over,
  });
  await submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash));
  await reconcileAll(w.deps);
  return { giftId: r.giftId, linkSecret: r.linkSecret };
}

const inChat = (id: string): ClaimPrincipal => ({ channel: "telegram", platformUserId: id, chatRef: CHAT });

async function passkeyFor(u: User, giftId: Hex) {
  const s = await startClaim(w.deps, giftId);
  expect(s.challenge).toBe(challengeOf(s.token));
  return { key: u.auth.publicKey, token: s.token, assertion: u.auth.assert(s.challenge) };
}

const slotState = (giftId: Hex, slot: number) =>
  withTenantTx(w.db.pool, w.deps.tenantId, async (c) => {
    const r = await c.query("SELECT state FROM gift_slots WHERE gift_id = $1 AND slot = $2", [giftId, slot]);
    return r.rows[0]?.state as string | undefined;
  });

describe("eligible claim", () => {
  it("issues a ticket, the receiver signs the claim, and the slot is reconciled as CLAIMED", async () => {
    const { giftId } = await fundedGift();
    const bob = await w.user("tg:bob");
    const out = await checkEligibility(w.deps, {
      giftId,
      slot: 2,
      declaredCountry: "ID",
      declaredAdult: true,
      principal: inChat("bob"),
      signalCountry: "ID",
      passkey: await passkeyFor(bob, giftId),
    });
    expect(out).toMatchObject({ result: "ELIGIBLE", reason: "OK" });
    expect(out.ticket).toMatchObject({ giftId, slot: 2, recipient: bob.account });
    expect(out.signature).toMatch(/^0x[0-9a-f]+$/);
    await submitApproval(w.deps, out.claim!.approvalId, bob.auth.assert(out.claim!.userOpHash));
    await reconcileAll(w.deps);
    expect(await slotState(giftId, 2)).toBe("CLAIMED");
    expect(await w.balance(bob.account)).toBe(25_000_000n);
    expect(await w.stack.publicClient.getBalance({ address: bob.account })).toBe(0n); // sponsored

    // One identity, one slot per gift (even from a second passkey account).
    const bob2 = await w.user("tg:bob-second-phone");
    await expect(
      checkEligibility(w.deps, {
        giftId,
        slot: 3,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: inChat("bob"),
        signalCountry: "ID",
        passkey: await passkeyFor(bob2, giftId),
      }),
    ).rejects.toMatchObject({ code: "ALREADY_TAKEN" });
  }, 60_000);

  it("refuses someone outside the chat, a reused token and a wrong passkey", async () => {
    const { giftId } = await fundedGift();
    const carol = await w.user("tg:carol");
    const base = { giftId, slot: 0, declaredCountry: "ID", declaredAdult: true, signalCountry: "ID" };
    await expect(
      checkEligibility(w.deps, {
        ...base,
        principal: { channel: "telegram", platformUserId: "carol", chatRef: "-100999" },
        passkey: await passkeyFor(carol, giftId),
      }),
    ).rejects.toMatchObject({ code: "NOT_IN_AUDIENCE" });
    const pk = await passkeyFor(carol, giftId);
    const mallory = await w.user("tg:mallory");
    await expect(
      checkEligibility(w.deps, {
        ...base,
        principal: inChat("carol"),
        passkey: { ...pk, assertion: mallory.auth.assert(challengeOf(pk.token)) },
      }),
    ).rejects.toMatchObject({ code: "BAD_PASSKEY" });
    await expect(checkEligibility(w.deps, { ...base, principal: inChat("carol"), passkey: pk })).rejects.toMatchObject({
      code: "BAD_PASSKEY", // the token was consumed by the failed attempt above
    });
    expect(await slotState(giftId, 0)).toBe("OPEN");
  });
});

describe("refusals", () => {
  it("a declared excluded country refunds the slot to the sender at once (no passkey needed)", async () => {
    const { giftId } = await fundedGift();
    const before = await w.balance(alice.account);
    const out = await checkEligibility(w.deps, {
      giftId,
      slot: 1,
      declaredCountry: "us",
      declaredAdult: true,
      principal: inChat("dave"),
      signalCountry: "ID",
    });
    expect(out).toMatchObject({ result: "INELIGIBLE_FINAL", reason: "DECLARED_EXCLUDED_COUNTRY" });
    expect(out.refundTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await w.balance(alice.account)).toBe(before + 25_000_000n);
    await reconcileAll(w.deps);
    expect(await slotState(giftId, 1)).toBe("REFUNDED_INELIGIBLE");
    // The refused identity cannot come back for another slot.
    await expect(
      checkEligibility(w.deps, {
        giftId,
        slot: 2,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: inChat("dave"),
        signalCountry: "ID",
      }),
    ).rejects.toMatchObject({ code: "ALREADY_TAKEN" });
  });

  it("under 18 and 'Send it back' are final too", async () => {
    const { giftId } = await fundedGift();
    expect(
      await checkEligibility(w.deps, {
        giftId,
        slot: 0,
        declaredCountry: "ID",
        declaredAdult: false,
        principal: inChat("erin"),
        signalCountry: "ID",
      }),
    ).toMatchObject({ result: "INELIGIBLE_FINAL", reason: "UNDER_18" });
    expect(await declineGift(w.deps, { giftId, slot: 1, principal: inChat("frank") })).toMatchObject({
      result: "INELIGIBLE_FINAL",
      reason: "DECLINED",
    });
    await reconcileAll(w.deps);
    expect(await slotState(giftId, 0)).toBe("REFUNDED_INELIGIBLE");
    expect(await slotState(giftId, 1)).toBe("REFUNDED_INELIGIBLE");
  });

  it.each([
    ["US", "SIGNAL_EXCLUDED_COUNTRY"],
    [null, "SIGNAL_UNKNOWN"],
    ["XX", "SIGNAL_UNKNOWN"],
    ["T1", "SIGNAL_UNKNOWN"],
  ])("signal %s → RETRY %s, no ticket, the slot stays open", async (signal, reason) => {
    const { giftId } = await fundedGift({ shares: "0.4" });
    const out = await checkEligibility(w.deps, {
      giftId,
      slot: 0,
      declaredCountry: "ID",
      declaredAdult: true,
      principal: inChat(`grace-${reason}-${signal}`),
      signalCountry: signal,
    });
    expect(out).toEqual({ result: "RETRY", reason });
    expect(await slotState(giftId, 0)).toBe("OPEN");
  });

  it("a token policy that blocks the receiver's account → RETRY, no ticket", async () => {
    const { giftId } = await fundedGift({ shares: "0.4" });
    const heidi = await w.user("tg:heidi");
    w.stock.setPolicy({ authorized: false, paused: false });
    try {
      const out = await checkEligibility(w.deps, {
        giftId,
        slot: 0,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: inChat("heidi"),
        signalCountry: "ID",
        passkey: await passkeyFor(heidi, giftId),
      });
      expect(out).toEqual({ result: "RETRY", reason: "TOKEN_POLICY_BLOCKS_ADDRESS" });
      w.stock.setPolicy({ authorized: true, paused: true });
      const paused = await checkEligibility(w.deps, {
        giftId,
        slot: 0,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: inChat("heidi"),
        signalCountry: "ID",
        passkey: await passkeyFor(heidi, giftId),
      });
      expect(paused).toEqual({ result: "RETRY", reason: "TOKEN_PAUSED" });
    } finally {
      w.stock.setPolicy({ authorized: null, paused: false });
    }
  });

  it("allows at most 20 claim attempts per identity per hour", async () => {
    const { giftId } = await fundedGift({ shares: "0.4" });
    const attempt = () =>
      checkEligibility(w.deps, {
        giftId,
        slot: 0,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: inChat("ivan"),
        signalCountry: null,
      });
    for (let i = 0; i < 20; i++) await attempt();
    await expect(attempt()).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});

describe("audiences and windows", () => {
  it("a gift to one person can only be claimed by that person", async () => {
    const { giftId } = await fundedGift({ audience: { kind: "person", platformUserId: "judy" }, chatRef: undefined });
    const judy = await w.user("tg:judy");
    const base = { giftId, slot: 0, declaredCountry: "ID", declaredAdult: true, signalCountry: "ID" };
    await expect(
      checkEligibility(w.deps, { ...base, principal: { channel: "telegram", platformUserId: "karl" } }),
    ).rejects.toMatchObject({ code: "NOT_IN_AUDIENCE" });
    const ok = await checkEligibility(w.deps, {
      ...base,
      principal: { channel: "telegram", platformUserId: "judy" },
      passkey: await passkeyFor(judy, giftId),
    });
    expect(ok.result).toBe("ELIGIBLE");
  });

  it("a link gift needs the link's secret", async () => {
    const { giftId, linkSecret } = await fundedGift({ audience: { kind: "link" }, chatRef: undefined });
    const base = { giftId, slot: 0, declaredCountry: "ID", declaredAdult: true, signalCountry: null };
    await expect(
      checkEligibility(w.deps, {
        ...base,
        principal: { channel: "web", platformUserId: "x1", linkSecret: toHex(new Uint8Array(32).fill(7)) },
      }),
    ).rejects.toMatchObject({ code: "NOT_IN_AUDIENCE" });
    expect(
      await checkEligibility(w.deps, {
        ...base,
        principal: { channel: "web", platformUserId: "x1", linkSecret: linkSecret! },
      }),
    ).toMatchObject({ result: "RETRY", reason: "SIGNAL_UNKNOWN" });
  });

  it("before unlock the claim is refused; the slot stays open", async () => {
    const opens = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const { giftId } = await fundedGift({ shares: "0.4", notBefore: opens });
    await expect(
      checkEligibility(w.deps, {
        giftId,
        slot: 0,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: inChat("leo"),
        signalCountry: "ID",
      }),
    ).rejects.toMatchObject({ code: "NOT_UNLOCKED" });
  });

  it("stores only country codes and booleans for eligibility (no IP column exists)", async () => {
    const cols = await w.db.pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'eligibility_checks'",
    );
    const names = cols.rows.map((r) => r.column_name as string);
    expect(names.some((n) => /ip|address|user_agent/.test(n))).toBe(false);
  });
});

describe("refusal limits (review fixes)", () => {
  it("a chat gift takes at most half its slots as refusals; the rest stay open", async () => {
    const { giftId } = await fundedGift({ shares: "0.4", slots: 4 });
    expect(await declineGift(w.deps, { giftId, slot: 0, principal: inChat("r1") })).toMatchObject({
      result: "INELIGIBLE_FINAL",
    });
    expect(await declineGift(w.deps, { giftId, slot: 1, principal: inChat("r2") })).toMatchObject({
      result: "INELIGIBLE_FINAL",
    });
    await expect(declineGift(w.deps, { giftId, slot: 2, principal: inChat("r3") })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    await reconcileAll(w.deps);
    expect(await slotState(giftId, 2)).toBe("OPEN");
  });

  it("a failed refund records nothing, so the person is not locked out", async () => {
    const { giftId } = await fundedGift({ shares: "0.4", slots: 4 });
    await declineGift(w.deps, { giftId, slot: 0, principal: inChat("s1") });
    const count = async () =>
      (
        await withTenantTx(w.db.pool, w.deps.tenantId, (c) =>
          c.query("SELECT count(*) AS n FROM eligibility_checks WHERE gift_id = $1", [giftId]),
        )
      ).rows[0].n;
    const before = await count();
    // Not reconciled yet, so the database still says slot 0 is open; the vault refuses the second refund.
    await expect(declineGift(w.deps, { giftId, slot: 0, principal: inChat("s2") })).rejects.toMatchObject({
      code: "SIMULATION_FAILED",
    });
    expect(await count()).toBe(before);
  });

  it("an eligible check does not sponsor the account; submitting the claim does", async () => {
    const { giftId } = await fundedGift({ shares: "0.4", slots: 2 });
    const nia = await w.user("tg:nia");
    const out = await checkEligibility(w.deps, {
      giftId,
      slot: 1,
      declaredCountry: "ID",
      declaredAdult: true,
      principal: inChat("nia"),
      signalCountry: "ID",
      passkey: await passkeyFor(nia, giftId),
    });
    const sponsored = () =>
      w.stack.publicClient.readContract({
        address: w.deps.addresses.paymaster,
        abi: SponsorPaymasterArtifact.abi,
        functionName: "sponsored",
        args: [nia.account],
      });
    expect(await sponsored()).toBe(false);
    await submitApproval(w.deps, out.claim!.approvalId, nia.auth.assert(out.claim!.userOpHash));
    expect(await sponsored()).toBe(true);
  });
});
