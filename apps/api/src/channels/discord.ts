// M08 Discord gifts (behind GIFTS_DISCORD_ENABLED). Interactions are verified with the application's Ed25519 key
// (lifted from the source repo's Discord edge). Slash commands: /give, /claim, /setup. Replies with links are
// ephemeral, so only the user who asked sees them. A group card is posted once when funded, with a Claim button;
// a button click is a signed interaction from that guild channel, which is the membership proof for chat gifts.
import { createPublicKey, verify as edVerify } from "node:crypto";
import type { Hex } from "viem";
import {
  claimLinkFor,
  createGiftDraft,
  giftById,
  giftCardRefs,
  GiftError,
  saveGiftCardRef,
  setupUrlFor,
  type ChatGift,
  type GiftDeps,
  type GiftNotice,
} from "@passround/gifts";
import type { TokenBucket } from "@passround/telegram";
import { cardLines, CLAIM_ERRORS, CLAIM_TEXT, GIVE_ERRORS, noticeText, RISK_SHORT, SETUP_TEXT } from "./common.ts";

/** Ed25519 over `timestamp + raw body` with the application's public key; a stale timestamp is refused. */
export function verifyDiscord(
  publicKeyHex: string,
  raw: Buffer,
  sig: unknown,
  ts: unknown,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (typeof sig !== "string" || typeof ts !== "string" || !/^[0-9a-f]{128}$/i.test(sig) || !/^\d{10}$/.test(ts))
    return false;
  if (Math.abs(nowSec - Number(ts)) > 300) return false;
  try {
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    return edVerify(null, Buffer.concat([Buffer.from(ts, "utf8"), raw]), key, Buffer.from(sig, "hex"));
  } catch {
    return false;
  }
}

export interface DiscordButton {
  label: string;
  url?: string;
  customId?: string;
}

export interface DiscordGiftApi {
  /** A direct message to a user; returns the message id or null. */
  dm(userId: string, content: string, buttons?: DiscordButton[]): Promise<string | null>;
  post(channelId: string, content: string, buttons?: DiscordButton[]): Promise<string | null>;
  edit(channelId: string, messageId: string, content: string, buttons?: DiscordButton[]): Promise<boolean>;
}

export interface DiscordGiftBotDeps {
  gifts: GiftDeps;
  api: DiscordGiftApi;
  principalKey: Hex;
  limiter?: TokenBucket;
  now?: () => Date;
}

const USER_ID = /^\d{5,25}$/;
const CODE = /^[A-Za-z0-9_-]{10,32}$/;
const EPHEMERAL = 64;
const THREAD_TYPES = new Set([10, 11, 12]); // announcement, public and private threads

/** For a click inside a thread, "<guild>:<parent channel>" from the signed body; null anywhere else. */
function threadParentRef(b: Interaction): string | null {
  const ch = b.channel;
  if (!b.guild_id || !ch || ch.id !== b.channel_id || !THREAD_TYPES.has(ch.type ?? -1)) return null;
  return ch.parent_id && USER_ID.test(ch.parent_id) ? `${b.guild_id}:${ch.parent_id}` : null;
}

const CARD_KINDS = new Set(["CLAIMED", "REFUNDED_EXPIRED", "REFUNDED_INELIGIBLE", "CANCELLED"]);

/** Escapes Discord markdown and stops mentions (allowed_mentions is also empty on every message). */
export function escapeDiscord(text: string): string {
  return text.replace(/[\\*_~`|>#[\]()-]/g, (c) => `\\${c}`).replace(/@/g, "@​");
}

function components(buttons: DiscordButton[] | undefined) {
  if (!buttons?.length) return [];
  const row = buttons.map((b) =>
    b.url
      ? { type: 2, style: 5, label: b.label, url: b.url }
      : { type: 2, style: 1, label: b.label, custom_id: b.customId },
  );
  return [{ type: 1, components: row }];
}

export function discordMessage(content: string, buttons?: DiscordButton[]) {
  return { content, allowed_mentions: { parse: [] }, components: components(buttons) };
}

const ephemeral = (content: string, buttons?: DiscordButton[]) => ({
  type: 4,
  data: { ...discordMessage(content, buttons), flags: EPHEMERAL },
});

interface DiscordUser {
  id?: string;
  username?: string;
  global_name?: string;
}
interface Interaction {
  type?: number;
  guild_id?: string;
  channel_id?: string;
  /** The channel the interaction came from; for a thread, its type and parent channel (part of the signed body). */
  channel?: { id?: string; type?: number; parent_id?: string };
  member?: { user?: DiscordUser };
  user?: DiscordUser;
  data?: { name?: string; custom_id?: string; options?: { name?: string; value?: unknown }[] };
}

export class DiscordGiftBot {
  constructor(readonly deps: DiscordGiftBotDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** Answers one verified interaction (the route checked the signature). */
  async interaction(body: unknown): Promise<object> {
    const b = (body ?? {}) as Interaction;
    if (b.type === 1) return { type: 1 };
    const u = b.member?.user ?? b.user;
    if (!u?.id || !USER_ID.test(u.id)) return ephemeral("I could not tell who you are.");
    const chatRef = b.guild_id && b.channel_id ? `${b.guild_id}:${b.channel_id}` : null;
    if (b.type === 3) {
      const id = b.data?.custom_id ?? "";
      if (!id.startsWith("claim:") || !CODE.test(id.slice(6))) return ephemeral("That button is not mine.");
      return this.claim(u.id, id.slice(6), chatRef, threadParentRef(b));
    }
    if (b.type !== 2) return ephemeral("I did not understand that.");
    const opt = (n: string) => b.data?.options?.find((o) => o.name === n)?.value;
    switch (b.data?.name) {
      case "setup": {
        const url = setupUrlFor(this.deps.gifts, "discord", u.id);
        return ephemeral(SETUP_TEXT, [{ label: "Set up your passkey", url }]);
      }
      case "claim": {
        const code = String(opt("code") ?? "").trim();
        if (!CODE.test(code)) return ephemeral("That gift code does not look right.");
        return this.claim(u.id, code, chatRef, threadParentRef(b));
      }
      case "give":
        return this.give(u.id, (u.global_name ?? u.username ?? "A member").slice(0, 64), chatRef, opt);
      default:
        return ephemeral("Try /give, /claim or /setup.");
    }
  }

  private audienceOf(opt: (n: string) => unknown) {
    const person = opt("person");
    if (typeof person === "string" && USER_ID.test(person)) return { kind: "person" as const, platformUserId: person };
    return String(opt("to") ?? "channel") === "link" ? { kind: "link" as const } : { kind: "chat" as const };
  }

  private async give(userId: string, name: string, chatRef: string | null, opt: (n: string) => unknown) {
    const audience = this.audienceOf(opt);
    if (audience.kind === "chat" && !chatRef) return ephemeral("Channel gifts are made in a server channel.");
    if (!this.allowed(`give:user:${userId}`) || (chatRef && !this.allowed(`give:${chatRef}`)))
      return ephemeral("Too many gifts here at once. Please wait a minute.");
    const slots = Number(opt("slots") ?? 1);
    const days = opt("expires_days");
    const message = opt("message");
    try {
      const r = await createGiftDraft(this.deps.gifts, {
        channel: "discord",
        senderIdentity: userId,
        ...(chatRef ? { chatRef } : {}),
        ticker: String(opt("stock") ?? "").trim(),
        shares: String(opt("shares") ?? "").trim(),
        audience,
        slots: Number.isInteger(slots) ? slots : 1,
        senderName: name,
        ...(typeof message === "string" && message.trim() ? { message: message.trim().slice(0, 140) } : {}),
        ...(Number.isInteger(days) ? { expiresInDays: days as number } : {}),
      });
      const p = r.preview;
      const lines = [
        `Review your gift: ${p.shares} ${p.symbol} in ${p.slots} slot(s) of ${p.sharesPerSlot}. Nothing moves until you approve.`,
      ];
      if (r.linkSecret) lines.push(`After you approve, share this link: ${r.giftUrl}`);
      return ephemeral(lines.join("\n"), [{ label: "Approve with your passkey", url: r.approvalUrl }]);
    } catch (e) {
      if (!(e instanceof GiftError)) throw e;
      return ephemeral(GIVE_ERRORS[e.code] ?? "That did not work. Please try again.");
    }
  }

  /** Per-user and per-chat buckets (a missing limiter allows everything, as in tests). */
  private allowed(key: string): boolean {
    return this.deps.limiter ? this.deps.limiter.take(key) : true;
  }

  private async claim(userId: string, code: string, chatRef: string | null, parentRef: string | null): Promise<object> {
    if (!this.allowed(`claim:${userId}`)) return ephemeral("Too many taps. Please wait a minute.");
    const link = (seen: string | null) =>
      claimLinkFor(this.deps.gifts, this.deps.principalKey, { channel: "discord", userId, code, seenChatRef: seen });
    let r = await link(chatRef);
    // A thread inside the gift's channel counts as that channel; any other place is still refused.
    if (!r.ok && r.reason === "NOT_IN_CHAT" && parentRef) r = await link(parentRef);
    if (!r.ok) return ephemeral(CLAIM_ERRORS[r.reason] ?? "That did not work.");
    const buttons: DiscordButton[] = [{ label: "Open your gift", url: r.url }];
    if (r.setupUrl) buttons.push({ label: "First time? Set up your passkey", url: r.setupUrl });
    return ephemeral(CLAIM_TEXT, buttons);
  }

  /** The group card: escaped title and message, slot status and a Claim button while slots are open. */
  card(g: ChatGift): { content: string; buttons: DiscordButton[] } {
    const c = cardLines(g, this.now());
    const lines = [`**${escapeDiscord(c.title)}**`];
    if (c.message) lines.push(`> ${escapeDiscord(c.message)}`);
    lines.push(escapeDiscord(c.status), `-# ${escapeDiscord(RISK_SHORT)}`);
    return {
      content: lines.join("\n"),
      buttons: c.open ? [{ label: "Claim a slot", customId: `claim:${g.giftCode}` }] : [],
    };
  }

  private async postCardOnce(g: ChatGift): Promise<void> {
    if (!g.chatRef || (await giftCardRefs(this.deps.gifts, g.giftId)).length > 0) return;
    const c = this.card(g);
    const id = await this.deps.api.post(g.chatRef.split(":")[1]!, c.content, c.buttons);
    if (id === null) throw new Error("could not post the gift card");
    await saveGiftCardRef(this.deps.gifts, g.giftId, g.chatRef, id);
  }

  handleNotice = async (n: GiftNotice): Promise<void> => {
    const g = await giftById(this.deps.gifts, n.giftId);
    if (!g || g.channel !== "DISCORD") return; // another channel's gift
    if (n.kind === "FUNDED" && g.audienceKind === "chat") await this.postCardOnce(g);
    if (CARD_KINDS.has(n.kind))
      for (const card of await giftCardRefs(this.deps.gifts, g.giftId)) {
        const c = this.card(g);
        await this.deps.api.edit(card.chatRef.split(":")[1]!, card.ref, c.content, c.buttons);
      }
    const text = n.kind === "CLAIMED" ? null : noticeText(n.kind, g, Number(n.payload.slot ?? 0));
    if (text && g.senderRef && USER_ID.test(g.senderRef)) {
      const id = await this.deps.api.dm(g.senderRef, escapeDiscord(text));
      if (id === null) throw new Error("could not message the sender");
    }
  };
}

/** The Discord REST API for the gift bot (bot token auth; DMs open a DM channel first). */
export function discordRestApi(botToken: string, apiBase = "https://discord.com/api/v10"): DiscordGiftApi {
  const headers = { authorization: `Bot ${botToken}`, "content-type": "application/json" };
  const req = async (method: string, path: string, body: unknown): Promise<Record<string, unknown> | null> => {
    try {
      const r = await fetch(`${apiBase}${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
    } catch {
      return null; // never echo the token or the raw error
    }
  };
  const idOf = (j: Record<string, unknown> | null) => (typeof j?.id === "string" ? j.id : null);
  const message = (channelId: string, content: string, buttons?: DiscordButton[]) =>
    req("POST", `/channels/${channelId}/messages`, discordMessage(content, buttons)).then(idOf);
  return {
    async dm(userId, content, buttons) {
      const ch = idOf(await req("POST", "/users/@me/channels", { recipient_id: userId }));
      return ch ? message(ch, content, buttons) : null;
    },
    post: message,
    async edit(channelId, messageId, content, buttons) {
      const path = `/channels/${channelId}/messages/${messageId}`;
      return (await req("PATCH", path, discordMessage(content, buttons))) !== null;
    },
  };
}
