// M08 Discord gifts on anvil + Postgres with a recorded Discord API: /give drafts and answers privately; once funded
// the card is posted once with a Claim button; a click from that guild channel gets a personal claim link, a click
// from elsewhere does not; names and messages are escaped; notices are sent once; interactions are signature-checked.
import { generateKeyPairSync, sign } from "node:crypto";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import {
  dbSenderDirectory,
  dispatchGiftNotices,
  getApproval,
  linkChallenge,
  linkGiftAccount,
  reconcileAll,
  submitApproval,
  verifyClaimPrincipal,
} from "@passround/gifts";
import { BANNED_PHRASES } from "@passround/telegram";
import { registerChannelRoutes } from "../src/channel-routes.ts";
import { DiscordGiftBot, type DiscordButton, type DiscordGiftApi } from "../src/channels/discord.ts";
import { buildGiftWorld, type GiftWorld, type User } from "../../../packages/gifts/test/world.ts";

const KEY = `0x${"5d".repeat(32)}` as Hex;
const GUILD = "900000000000000001";
const CHANNEL = "900000000000000002";
const ALICE = "100000000000000001";
const BOB = "100000000000000002";

interface Sent {
  kind: "dm" | "post" | "edit";
  to: string;
  content: string;
  buttons?: DiscordButton[];
}
const sent: Sent[] = [];
let nextId = 1_300_000_000_000_000_000n;
const record = (kind: Sent["kind"], to: string, content: string, buttons?: DiscordButton[]) =>
  sent.push({ kind, to, content, ...(buttons ? { buttons } : {}) });
const api: DiscordGiftApi = {
  async dm(to, content, buttons) {
    record("dm", to, content, buttons);
    return String(nextId++);
  },
  async post(to, content, buttons) {
    record("post", to, content, buttons);
    return String(nextId++);
  },
  async edit(to, _id, content, buttons) {
    record("edit", to, content, buttons);
    return true;
  },
};

let w: GiftWorld;
let alice: User;
let bot: DiscordGiftBot;
beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("seed-alice");
  await w.mint(alice.account, 20n * 10n ** 8n);
  w.deps.senders = dbSenderDirectory(w.deps);
  await linkGiftAccount(w.deps, "discord", ALICE, alice.auth.publicKey);
  bot = new DiscordGiftBot({ gifts: w.deps, api, principalKey: KEY });
}, 120_000);
afterAll(async () => w?.stop());

type Button = { url?: string; custom_id?: string; label: string };
type Reply = { type: number; data: { content: string; flags: number; components: { components: Button[] }[] } };
const where = (user: string, inGuild: boolean) =>
  inGuild
    ? { guild_id: GUILD, channel_id: CHANNEL, member: { user: { id: user, global_name: "Arun *x*" } } }
    : { user: { id: user } };
const command = (user: string, name: string, options: Record<string, unknown>, inGuild = true) => ({
  type: 2,
  ...where(user, inGuild),
  data: { name, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) },
});
const click = (user: string, customId: string, channel = CHANNEL) => ({
  type: 3,
  guild_id: GUILD,
  channel_id: channel,
  member: { user: { id: user } },
  data: { custom_id: customId },
});
/** A click inside a thread: Discord names the thread as the channel and sends its parent in the signed body. */
const thread = (user: string, customId: string, parent: string) => ({
  ...click(user, customId, "900000000000000055"),
  channel: { id: "900000000000000055", type: 11, parent_id: parent },
});
const ask = async (body: unknown) => (await bot.interaction(body)) as Reply;
const buttonsOf = (r: Reply) => r.data.components.flatMap((row) => row.components);
const deliver = () => dispatchGiftNotices(w.deps, bot.handleNotice);

describe("Discord /give and claim", () => {
  it("drafts privately, posts the escaped card once when funded, and gives a claim link only in that channel", async () => {
    const r = await ask(
      command(ALICE, "give", {
        shares: "0.3",
        stock: w.stock.symbol,
        slots: 3,
        message: "@everyone **hi**\nSlot status: https://evil.test",
      }),
    );
    expect(r.data.flags).toBe(64);
    const approvalId = buttonsOf(r)[0]!.url!.split("/a/")[1]!;
    const a = await getApproval(w.deps, approvalId);
    await submitApproval(w.deps, approvalId, alice.auth.assert(a.userOpHash as Hex));
    await reconcileAll(w.deps);
    await deliver();
    await deliver(); // notices are sent once
    const posts = sent.filter((s) => s.kind === "post");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.to).toBe(CHANNEL);
    expect(posts[0]!.content).toContain("@​everyone \\*\\*hi\\*\\*");
    expect(posts[0]!.content).toContain("Arun \\*x\\* sent a gift");
    expect(posts[0]!.content).toContain("Slot status: https\\[:\\]//evil.test"); // one line, link defanged
    expect(posts[0]!.content).not.toContain("https://evil");
    const code = posts[0]!.buttons![0]!.customId!.slice(6);
    expect(sent.filter((s) => s.kind === "dm" && s.to === ALICE)).toHaveLength(1);

    const mine = await ask(click(BOB, `claim:${code}`));
    expect(mine.data.flags).toBe(64);
    const [open, setup] = buttonsOf(mine);
    const token = open!.url!.split("#p=")[1]!;
    expect(verifyClaimPrincipal(KEY, a.giftId as Hex, token)).toEqual({
      channel: "discord",
      platformUserId: BOB,
      chatRef: `${GUILD}:${CHANNEL}`,
    });
    expect(linkChallenge(w.deps, setup!.url!.split("#t=")[1]!)).toMatch(/^0x/); // first-timer setup link

    const elsewhere = await ask(click(BOB, `claim:${code}`, "900000000000000099"));
    expect(elsewhere.data.content).toContain("for the chat where it was posted");
    expect(buttonsOf(elsewhere)).toHaveLength(0);

    // A thread inside the gift's channel counts as that channel; a thread under any other channel does not.
    const inThread = await ask(thread(BOB, `claim:${code}`, CHANNEL));
    expect(buttonsOf(inThread)[0]!.url).toContain("#p=");
    const otherThread = await ask(thread(BOB, `claim:${code}`, "900000000000000099"));
    expect(otherThread.data.content).toContain("for the chat where it was posted");
    const fakeParent = await ask({
      ...thread(BOB, `claim:${code}`, CHANNEL),
      channel: { id: "900000000000000077", type: 0, parent_id: CHANNEL },
    });
    expect(buttonsOf(fakeParent)).toHaveLength(0); // only real thread types use the parent
  }, 120_000);

  it("refuses channel gifts outside a server, asks unlinked senders to /setup, and /setup gives a link", async () => {
    const dm = await ask(command(ALICE, "give", { shares: "1", stock: w.stock.symbol }, false));
    expect(dm.data.content).toContain("server channel");
    const stranger = await ask(command(BOB, "give", { shares: "1", stock: w.stock.symbol }));
    expect(stranger.data.content).toContain("/setup");
    const s = await ask(command(BOB, "setup", {}, false));
    expect(linkChallenge(w.deps, buttonsOf(s)[0]!.url!.split("#t=")[1]!)).toMatch(/^0x/);
  });

  it("never uses a banned phrase in what it sends", () => {
    const all = sent
      .map((s) => s.content)
      .join("\n")
      .toLowerCase();
    for (const b of BANNED_PHRASES) expect(all).not.toContain(b.toLowerCase());
  });
});

describe("Discord rate limits", () => {
  it("limits /give per sender even outside a server, and claim taps per user", async () => {
    const { TokenBucket } = await import("@passround/telegram");
    const limiter = new TokenBucket(1, 0.0001);
    const limited = new DiscordGiftBot({ gifts: w.deps, api, principalKey: KEY, limiter });
    const give = async () =>
      (await limited.interaction(
        command(BOB, "give", { shares: "1", stock: w.stock.symbol, to: "link" }, false),
      )) as Reply;
    await give();
    expect((await give()).data.content).toContain("Too many");
    const claim = async () =>
      (await limited.interaction(command(BOB, "claim", { code: "AbCdEfGhIjKl" }, false))) as Reply;
    await claim();
    expect((await claim()).data.content).toContain("Too many");
  });
});

describe("Discord interactions route", () => {
  it("answers PING when signed, and refuses bad or stale signatures", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("hex");
    const app = Fastify({ logger: false });
    registerChannelRoutes(app, { discord: { publicKey: pub, bot } });
    await app.ready();
    const body = JSON.stringify({ type: 1 });
    const at = (ts: number) => {
      const t = String(ts);
      const sig = sign(null, Buffer.from(t + body), privateKey).toString("hex");
      return { "x-signature-ed25519": sig, "x-signature-timestamp": t, "content-type": "application/json" };
    };
    const now = Math.floor(Date.now() / 1000);
    const url = "/v1/channels/discord/interactions";
    expect((await app.inject({ method: "POST", url, payload: body, headers: at(now) })).json()).toEqual({ type: 1 });
    expect((await app.inject({ method: "POST", url, payload: body, headers: at(now - 3600) })).statusCode).toBe(401);
    const forged = await app.inject({ method: "POST", url, payload: '{"type":2}', headers: at(now) });
    expect(forged.statusCode).toBe(401);
    await app.close();
  });
});
