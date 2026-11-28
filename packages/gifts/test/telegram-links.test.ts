// M06 gift-side pieces for chat adapters: signed claim principals (bound to one gift, short-lived), the account
// directory (a chat user linked to their passkey account), drafts that remember the sender's chat reference, and the
// lookup the bot uses to post cards and claim links.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import {
  createGiftDraft,
  dbSenderDirectory,
  giftForChat,
  linkGiftAccount,
  reconcileAll,
  signClaimPrincipal,
  submitApproval,
  verifyClaimPrincipal,
} from "../src/index.ts";
import { buildGiftWorld, type GiftWorld, type User } from "./world.ts";

let w: GiftWorld;
let alice: User;
const KEY = `0x${"5a".repeat(32)}` as Hex;
const GIFT = `0x${"11".repeat(32)}` as Hex;

beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("tg:alice");
  await w.mint(alice.account, 5n * 10n ** 8n);
}, 120_000);
afterAll(async () => w?.stop());

describe("claim principal tokens", () => {
  const p = { channel: "telegram" as const, platformUserId: "42", chatRef: "-100777" };

  it("round-trips for the gift it was made for", () => {
    const t = signClaimPrincipal(KEY, GIFT, p, 600);
    expect(verifyClaimPrincipal(KEY, GIFT, t)).toEqual(p);
  });

  it("is refused for another gift, after expiry, with another key, or when altered", () => {
    const t = signClaimPrincipal(KEY, GIFT, p, 600);
    expect(verifyClaimPrincipal(KEY, `0x${"22".repeat(32)}`, t)).toBeNull();
    expect(verifyClaimPrincipal(`0x${"5b".repeat(32)}`, GIFT, t)).toBeNull();
    expect(verifyClaimPrincipal(KEY, GIFT, signClaimPrincipal(KEY, GIFT, p, -1))).toBeNull();
    const [body, mac] = t.split(".");
    const decoded = JSON.parse(Buffer.from(body!, "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...decoded, u: "43" })).toString("base64url");
    expect(verifyClaimPrincipal(KEY, GIFT, `${forged}.${mac}`)).toBeNull();
    expect(verifyClaimPrincipal(KEY, GIFT, "garbage")).toBeNull();
  });

  it("carries a link secret for link gifts", () => {
    const secret = `0x${"77".repeat(32)}` as Hex;
    const t = signClaimPrincipal(KEY, GIFT, { channel: "web", platformUserId: "anon-1", linkSecret: secret }, 60);
    expect(verifyClaimPrincipal(KEY, GIFT, t)?.linkSecret).toBe(secret);
  });
});

describe("account directory", () => {
  it("links a chat user to their passkey account and resolves them for drafts", async () => {
    const dir = dbSenderDirectory(w.deps);
    expect(await dir.accountFor("telegram", "9001")).toBeNull();
    const bob = await w.user("tg:bob-key");
    const linked = await linkGiftAccount(w.deps, "telegram", "9001", bob.auth.publicKey);
    expect(linked.toLowerCase()).toBe(bob.account.toLowerCase());
    const found = await dir.accountFor("telegram", "9001");
    expect(found?.account.toLowerCase()).toBe(bob.account.toLowerCase());
    expect(found?.key.qx).toBe(bob.auth.publicKey.qx);
    // Linking again with a new passkey replaces the account (a lost phone).
    const bob2 = await w.user("tg:bob-new-phone");
    await linkGiftAccount(w.deps, "telegram", "9001", bob2.auth.publicKey);
    expect((await dir.accountFor("telegram", "9001"))?.account.toLowerCase()).toBe(bob2.account.toLowerCase());
  });
});

describe("drafts and chat lookups", () => {
  it("remembers the sender's chat reference and exposes chat details to the adapter only", async () => {
    const r = await createGiftDraft(w.deps, {
      channel: "telegram",
      senderIdentity: "tg:alice",
      chatRef: "-100777",
      ticker: "DEV",
      shares: "0.4",
      audience: { kind: "chat" },
      slots: 2,
    });
    expect(await giftForChat(w.deps, r.giftCode)).toBeNull(); // not funded yet
    await submitApproval(w.deps, r.approvalId, alice.auth.assert(r.userOpHash));
    await reconcileAll(w.deps);
    const g = await giftForChat(w.deps, r.giftCode);
    expect(g).toMatchObject({
      giftId: r.giftId,
      giftCode: r.giftCode,
      senderRef: "tg:alice",
      chatRef: "-100777",
      audienceKind: "chat",
      channel: "TELEGRAM",
      symbol: "DEV",
      slots: 2,
      openSlots: [0, 1],
    });
    expect(await giftForChat(w.deps, "bad")).toBeNull();
  });
});
