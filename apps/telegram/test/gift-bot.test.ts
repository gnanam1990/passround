// M06 (03-TEST-PLAN.md, M06 tests): /give through the bot, the group card with a Claim button, the membership check
// for group gifts, one claim per Telegram user per gift, cards edited in place, and notices sent once.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { increaseTime } from "@passround/chain";
import {
  checkEligibility,
  dbSenderDirectory,
  declineGift,
  dispatchGiftNotices,
  getApproval,
  linkGiftAccount,
  reconcileAll,
  refundExpiredGifts,
  startClaim,
  submitApproval,
  verifyClaimPrincipal,
  type GiftNotice,
} from "@passround/gifts";
import { linkChallenge } from "@passround/gifts";
import { GiftBot, type GiftBotApi, type GiftMessage } from "../src/gift-bot.ts";
import { TokenBucket } from "../src/ratelimit.ts";
import { buildGiftWorld, type GiftWorld, type User } from "../../../packages/gifts/test/world.ts";

const GROUP = -100123;
const ALICE = 1001;
const BOB = 1002;
const STRANGER = 1003;
const KEY = `0x${"7c".repeat(32)}` as Hex;

interface Sent {
  chat: string;
  html: string;
  buttons?: { text: string; url?: string }[][];
  id: number;
}

let w: GiftWorld;
let alice: User;
let bot: GiftBot;
const sent: Sent[] = [];
const edits: Sent[] = [];
let nextId = 1;
const members = new Map<number, string>([
  [ALICE, "member"],
  [BOB, "member"],
  [STRANGER, "left"],
]);

const api: GiftBotApi = {
  async send(chat, html, buttons) {
    const s: Sent = { chat, html, id: nextId++, ...(buttons ? { buttons } : {}) };
    sent.push(s);
    return s.id;
  },
  async edit(chat, messageId, html, buttons) {
    edits.push({ chat, html, id: messageId, ...(buttons ? { buttons } : {}) });
    return true;
  },
  async memberStatus(chat, userId) {
    return chat === String(GROUP) ? (members.get(userId) ?? null) : null;
  },
};

const msg = (from: number, text: string, chatId = GROUP): GiftMessage => ({
  message_id: nextId++,
  date: Math.floor(Date.now() / 1000),
  chat: { id: chatId, type: chatId < 0 ? "supergroup" : "private" },
  from: { id: from, first_name: from === ALICE ? "Arun" : "Dewi" },
  text,
});

const last = (chat: number | string) => [...sent].reverse().find((s) => s.chat === String(chat));
const deliver = () => dispatchGiftNotices(w.deps, (n: GiftNotice) => bot.handleNotice(n));

beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("seed-alice");
  await w.mint(alice.account, 20n * 10n ** 8n);
  w.deps.senders = dbSenderDirectory(w.deps); // as in the runtime: chat users linked in gift_accounts
  bot = new GiftBot({
    gifts: w.deps,
    api,
    botUsername: "PassroundTestBot",
    principalKey: KEY,
    limiter: new TokenBucket(3, 0.01),
  });
}, 120_000);
afterAll(async () => w?.stop());

describe("/give in a group", () => {
  it("asks an unlinked sender to set up their account", async () => {
    await bot.handleMessage(msg(9999, "/give 1 DEV to this group 3 slots"));
    expect(last(GROUP)!.html).toContain("Set up your Passround account");
  });

  it("drafts, DMs the approval, posts the card once when funded, and gives only members a claim link", async () => {
    await linkGiftAccount(w.deps, "telegram", String(ALICE), alice.auth.publicKey);
    expect(await bot.handleMessage(msg(ALICE, '/give 0.3 DEV to this group 3 slots "for the team"'))).toBe(true);
    const dm = last(ALICE)!;
    expect(dm.html).toContain("Review your gift: 0.3 DEV in 3 slot(s) of 0.1.");
    const approvalUrl = dm.buttons![0]![0]!.url!;
    expect(approvalUrl).toMatch(/\/a\/[A-Za-z0-9_-]+$/);
    expect(last(GROUP)!.html).toContain("I sent you a private message");

    // Approve with the sender's passkey (the web approval page does this in M07).
    const approvalId = approvalUrl.split("/a/")[1]!;
    const a = await getApproval(w.deps, approvalId);
    await submitApproval(w.deps, approvalId, alice.auth.assert(a.userOpHash));
    await reconcileAll(w.deps);
    await deliver();
    const card = last(GROUP)!;
    expect(card.html).toContain("Arun is gifting 0.3 DEV (tokenized) to this group: 3 slots of 0.1.");
    expect(card.html).toContain("“for the team”");
    expect(card.buttons![0]![0]!.url).toMatch(/^https:\/\/t\.me\/PassroundTestBot\?start=g_/);
    expect(last(ALICE)!.html).toContain("Your gift is live");
    const sentBefore = sent.length;
    await deliver(); // notices go out once
    expect(sent.length).toBe(sentBefore);

    // A group member gets a personal claim link; someone who left the group does not.
    const start = card.buttons![0]![0]!.url!.split("start=")[1]!;
    await bot.handleMessage(msg(BOB, `/start ${start}`, BOB));
    const link = last(BOB)!.buttons![0]![0]!.url!;
    const token = link.split("#p=")[1]!;
    const giftId = a.giftId;
    const principal = verifyClaimPrincipal(KEY, giftId, token);
    expect(principal).toEqual({ channel: "telegram", platformUserId: String(BOB), chatRef: String(GROUP) });
    await bot.handleMessage(msg(STRANGER, `/start ${start}`, STRANGER));
    expect(last(STRANGER)!.html).toContain("for members of the group");

    // Bob claims slot 0 with that principal; the card is edited in place.
    const bobUser = await w.user("seed-bob");
    const s = await startClaim(w.deps, giftId);
    const out = await checkEligibility(w.deps, {
      giftId,
      slot: 0,
      declaredCountry: "ID",
      declaredAdult: true,
      principal: principal!,
      signalCountry: "ID",
      passkey: { key: bobUser.auth.publicKey, token: s.token, assertion: bobUser.auth.assert(s.challenge) },
    });
    await submitApproval(w.deps, out.claim!.approvalId, bobUser.auth.assert(out.claim!.userOpHash));
    await reconcileAll(w.deps);
    await deliver();
    expect(edits.at(-1)!.html).toContain("2 of 3 slots left");
    expect(edits.at(-1)!.id).toBe(card.id);

    // One claim per Telegram user per gift.
    await expect(
      checkEligibility(w.deps, {
        giftId,
        slot: 1,
        declaredCountry: "ID",
        declaredAdult: true,
        principal: principal!,
        signalCountry: "ID",
      }),
    ).rejects.toMatchObject({ code: "ALREADY_TAKEN" });

    // A refusal and an expiry come back to the sender by DM; the group never sees why.
    await declineGift(w.deps, { giftId, slot: 1, principal: { ...principal!, platformUserId: "2001" } });
    await reconcileAll(w.deps);
    await deliver();
    expect(last(ALICE)!.html).toBe("Slot 2 came back to you: the receiver was not eligible.");
    expect(edits.at(-1)!.html).toContain("1 of 3 slots left");
    expect(edits.at(-1)!.html).not.toMatch(/eligible|country/i);

    await increaseTime(w.stack, 8 * 86_400);
    await refundExpiredGifts(w.deps);
    await reconcileAll(w.deps);
    await deliver();
    expect(last(ALICE)!.html).toBe("Slot 3 came back to you: the gift expired.");
    expect(edits.at(-1)!.html).toContain("All slots are taken or returned");
    expect(edits.at(-1)!.buttons).toEqual([]);
  }, 120_000);

  it("refuses a group gift made in a private chat, and limits /give per group", async () => {
    await bot.handleMessage(msg(ALICE, "/give 1 DEV to this group 2 slots", ALICE));
    expect(last(ALICE)!.html).toContain("Group gifts are made inside the group");
    for (let i = 0; i < 4; i++) await bot.handleMessage(msg(ALICE, "/give abc", -100999));
    expect(last(-100999)!.html).toContain("Too many gifts here at once");
  });

  it("leaves other commands to the lifted adapter", async () => {
    expect(await bot.handleMessage(msg(ALICE, "/start", ALICE))).toBe(false);
    expect(await bot.handleMessage(msg(ALICE, "hello"))).toBe(false);
    expect(await bot.handleMessage(msg(ALICE, "/help"))).toBe(true);
  });
});

describe("/setup: link a Telegram user to a passkey (M07b)", () => {
  it("DMs a personal setup link in a private chat and points group users to the private chat", async () => {
    await bot.handleMessage(msg(4321, "/setup", 4321));
    const url = last(4321)!.buttons![0]![0]!.url!;
    expect(url.startsWith(`${w.deps.publicBaseUrl}/link#t=`)).toBe(true);
    expect(linkChallenge(w.deps, url.split("#t=")[1]!)).toMatch(/^0x[0-9a-f]{64}$/);
    await bot.handleMessage(msg(4321, "/setup"));
    expect(last(GROUP)!.html).toContain("private chat");
    await bot.handleMessage(msg(9999, "/give 1 DEV to this group 3 slots"));
    expect(last(GROUP)!.html).toContain("/setup");
  });
});
