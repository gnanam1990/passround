// M08 LINE gifts on anvil + Postgres with a recorded LINE API: /give in a group sends the approval privately; once
// funded the Flex card is posted once with a Claim postback; a postback from that group gets a personal claim link
// that opens in the phone's browser, one from another group does not; a user who has not added the bot is told to;
// notices are sent once; webhooks are signature-checked.
import { createHmac } from "node:crypto";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import {
  dbSenderDirectory,
  dispatchGiftNotices,
  getApproval,
  linkGiftAccount,
  reconcileAll,
  submitApproval,
  verifyClaimPrincipal,
} from "@passround/gifts";
import { BANNED_PHRASES } from "@passround/telegram";
import { registerChannelRoutes } from "../src/channel-routes.ts";
import { externalBrowser, LineGiftBot, type LineGiftApi, type LineMessage } from "../src/channels/line.ts";
import { buildGiftWorld, type GiftWorld, type User } from "../../../packages/gifts/test/world.ts";

const KEY = `0x${"6e".repeat(32)}` as Hex;
const GROUP = `C${"a".repeat(32)}`;
const OTHER = `C${"b".repeat(32)}`;
const ALICE = `U${"1".repeat(32)}`;
const BOB = `U${"2".repeat(32)}`;
const CAROL = `U${"3".repeat(32)}`; // has not added the bot as a friend

const pushes: { to: string; messages: LineMessage[] }[] = [];
const replies: { token: string; messages: LineMessage[] }[] = [];
let nextId = 500_000_000_000_000_000n;
const api: LineGiftApi = {
  async push(to, messages) {
    if (to === CAROL) return null;
    pushes.push({ to, messages });
    return String(nextId++);
  },
  async reply(token, messages) {
    replies.push({ token, messages });
    return true;
  },
};

let w: GiftWorld;
let alice: User;
let bot: LineGiftBot;
beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("seed-alice");
  await w.mint(alice.account, 20n * 10n ** 8n);
  w.deps.senders = dbSenderDirectory(w.deps);
  await linkGiftAccount(w.deps, "line", ALICE, alice.auth.publicKey);
  bot = new LineGiftBot({ gifts: w.deps, api, principalKey: KEY });
}, 120_000);
afterAll(async () => w?.stop());

let tokens = 0;
const source = (user: string, group: string | null) =>
  group ? { type: "group", groupId: group, userId: user } : { type: "user", userId: user };
const textEvent = (user: string, text: string, group: string | null = GROUP) => ({
  events: [
    { type: "message", replyToken: `r${tokens++}`, source: source(user, group), message: { type: "text", text } },
  ],
});
const postback = (user: string, data: string, group = GROUP) => ({
  events: [{ type: "postback", replyToken: `r${tokens++}`, source: source(user, group), postback: { data } }],
});
const json = (m: unknown) => JSON.stringify(m);
const uris = (m: LineMessage) => [...json(m).matchAll(/"uri":"([^"]+)"/g)].map((x) => x[1]!);
const lastTo = (to: string) => [...pushes].reverse().find((p) => p.to === to)!;
const lastReply = () => json(replies[replies.length - 1]!.messages);

describe("LINE /give and claim", () => {
  it("sends the approval privately, posts the card once, and gives a claim link only to that group's members", async () => {
    await bot.webhook(textEvent(ALICE, `/give 0.3 ${w.stock.symbol} to this group 3 slots "hi"`));
    expect(lastReply()).toContain("I sent you a private message");
    const approve = uris(lastTo(ALICE).messages[0]!)[0]!;
    expect(approve).toContain("openExternalBrowser=1");
    const approvalId = approve.split("/a/")[1]!.split("?")[0]!;
    const a = await getApproval(w.deps, approvalId);
    await submitApproval(w.deps, approvalId, alice.auth.assert(a.userOpHash as Hex));
    await reconcileAll(w.deps);
    await dispatchGiftNotices(w.deps, bot.handleNotice);
    await dispatchGiftNotices(w.deps, bot.handleNotice); // notices are sent once
    const cards = pushes.filter((p) => p.to === GROUP);
    expect(cards).toHaveLength(1);
    const card = json(cards[0]!.messages[0]);
    expect(card).toContain("“hi”");
    const code = /"data":"claim:([A-Za-z0-9_-]+)"/.exec(card)![1]!;

    await bot.webhook(postback(BOB, `claim:${code}`));
    const [open, setup] = uris(lastTo(BOB).messages[0]!);
    expect(open).toMatch(/\?openExternalBrowser=1#p=/);
    expect(verifyClaimPrincipal(KEY, a.giftId as Hex, open!.split("#p=")[1]!)).toEqual({
      channel: "line",
      platformUserId: BOB,
      chatRef: GROUP,
    });
    expect(setup).toContain("/link?openExternalBrowser=1#t=");

    await bot.webhook(postback(BOB, `claim:${code}`, OTHER));
    expect(json(lastTo(BOB).messages)).toContain("for the chat where it was posted");

    await bot.webhook(postback(CAROL, `claim:${code}`));
    expect(lastReply()).toContain("Add me as a friend");
    expect(lastReply()).not.toContain("#p=");
  }, 120_000);

  it("refuses group gifts outside a group, answers /setup only privately, and ignores ordinary chat", async () => {
    await bot.webhook(textEvent(ALICE, `/give 1 ${w.stock.symbol} to this group 2 slots`, null));
    expect(lastReply()).toContain("inside the group");
    await bot.webhook(textEvent(ALICE, "/setup"));
    expect(lastReply()).toContain("Message me privately");
    await bot.webhook(textEvent(BOB, "/setup", null));
    expect(uris(replies[replies.length - 1]!.messages[0]!)[0]).toContain("/link?openExternalBrowser=1#t=");
    const before = replies.length;
    await bot.webhook(textEvent(BOB, "hello everyone"));
    expect(replies.length).toBe(before);
  });

  it("handles a redelivered event once and drops old events", async () => {
    const before = replies.length;
    const once = { events: [{ ...textEvent(BOB, "/setup", null).events[0], webhookEventId: "01HEVENT" }] };
    await bot.webhook(once);
    await bot.webhook(once);
    const old = { events: [{ ...textEvent(BOB, "/setup", null).events[0], timestamp: Date.now() - 3_600_000 }] };
    await bot.webhook(old);
    expect(replies.length).toBe(before + 1);
  });

  it("puts the browser flag before the fragment and never uses a banned phrase", () => {
    expect(externalBrowser("https://x.test/g/abc#p=t")).toBe("https://x.test/g/abc?openExternalBrowser=1#p=t");
    const all = (json(pushes) + json(replies)).toLowerCase();
    for (const b of BANNED_PHRASES) expect(all).not.toContain(b.toLowerCase());
  });
});

describe("LINE webhook route", () => {
  it("accepts a correctly signed body and refuses a forged one", async () => {
    const secret = "line-test-channel-secret";
    const app = Fastify({ logger: false });
    registerChannelRoutes(app, { line: { channelSecret: secret, bot } });
    await app.ready();
    const body = JSON.stringify({ events: [] });
    const sig = createHmac("sha256", secret).update(body).digest("base64");
    const url = "/v1/channels/line/webhook";
    const signed = (s: string) => ({ "content-type": "application/json", "x-line-signature": s });
    expect((await app.inject({ method: "POST", url, payload: body, headers: signed(sig) })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url, payload: body, headers: signed("x") })).statusCode).toBe(401);
    await app.close();
  });
});
