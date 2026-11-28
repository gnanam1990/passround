// Telegram gifts (M06). A plain bot with URL buttons (D-14: no Mini App). /give drafts a gift and sends the sender a
// private approval link; once the gift is funded the bot posts a card in the chat it was made in, with a Claim button
// that opens a private chat with the bot. There the bot checks the person (Telegram user id, and group membership for
// group gifts) and replies with a personal, short-lived claim link. Notices to the sender come from the gift outbox.
import { parseAbi, type Address, type Hex } from "viem";
import {
  createGiftDraft,
  dbSenderDirectory,
  giftById,
  giftCards,
  giftForChat,
  GiftError,
  linkToken,
  openGiftsOfSender,
  saveGiftCard,
  signClaimPrincipal,
  type ChatGift,
  type GiftDeps,
  type GiftNotice,
} from "@passround/gifts";
import { formatUnits, toUIAmount } from "@passround/stocks";
import type { BotApiClient, InlineButton } from "./botapi.ts";
import { GIFT_HELP_TEXT, parseGive, renderCard, renderNotice, type NoticeView } from "./gift-text.ts";
import type { TgMessage } from "./adapter.ts";
import type { TokenBucket } from "./ratelimit.ts";

/** The Bot API calls the gift bot needs. */
export interface GiftBotApi {
  send(chatId: string, html: string, buttons?: InlineButton[][]): Promise<number | null>;
  edit(chatId: string, messageId: number, html: string, buttons?: InlineButton[][]): Promise<boolean>;
  /** getChatMember status ("member", "administrator", "creator", "restricted", "left", "kicked"), or null. */
  memberStatus(chatId: string, userId: number): Promise<string | null>;
}

export type GiftMessage = TgMessage & {
  reply_to_message?: TgMessage;
  entities?: { type: string; offset: number; length: number; user?: { id: number } }[];
};

export interface GiftBotDeps {
  gifts: GiftDeps;
  api: GiftBotApi;
  botUsername: string;
  /** Signs claim principals (derived from the identity salt). */
  principalKey: Hex;
  /** /give per chat (abuse control). */
  limiter?: TokenBucket;
  now?: () => Date;
}

const MEMBER = new Set(["creator", "administrator", "member", "restricted"]);
const CLAIM_LINK_TTL_S = 15 * 60;
const BALANCE = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const WAD = 10n ** 18n;

const ERRORS: Partial<Record<string, string>> = {
  UNKNOWN_TICKER: "I don't know that stock. Try one listed at /help.",
  UNKNOWN_SENDER: "Set up your Passround account first: send me /setup in a private chat, then try again.",
  AMOUNT_TOO_SMALL: "That amount is too small to split into that many slots.",
  CAP_EXCEEDED: "That gift is above today's limits. Try a smaller amount.",
  ASSET_DISABLED: "This stock can't be gifted right now.",
  FUNDING_PAUSED: "New gifts are paused for a moment. Please try again later.",
  BAD_WINDOW: "Check the opening time and expiry.",
};

export class GiftBot {
  constructor(readonly deps: GiftBotDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private startLink(payload: string): string {
    return `https://t.me/${this.deps.botUsername}?start=${payload}`;
  }

  /** Handles gift commands; returns false for anything else (the lifted adapter keeps it). */
  async handleMessage(m: GiftMessage): Promise<boolean> {
    const text = m.text?.trim() ?? "";
    const cmd = /^\/(\w+)(@\w+)?/.exec(text)?.[1]?.toLowerCase();
    if (!cmd || !m.from || m.from.is_bot) return false;
    switch (cmd) {
      case "give":
        await this.give(m);
        return true;
      case "gifts":
        await this.myGifts(m);
        return true;
      case "holdings":
        await this.holdings(m);
        return true;
      case "setup":
        await this.setup(m);
        return true;
      case "help":
        await this.deps.api.send(String(m.chat.id), GIFT_HELP_TEXT);
        return true;
      case "start": {
        const payload = text.split(/\s+/)[1] ?? "";
        if (!/^g_[A-Za-z0-9_-]{10,32}$/.test(payload)) return false;
        await this.claimLink(m, payload.slice(2));
        return true;
      }
      default:
        return false;
    }
  }

  /** M07b: a personal, 15-minute link to create a passkey and link it to this Telegram user. */
  private async setup(m: GiftMessage): Promise<void> {
    if (m.chat.type !== "private") {
      await this.deps.api.send(String(m.chat.id), "Send me /setup in a private chat to set up your passkey.");
      return;
    }
    const me = String(m.from!.id);
    const url = `${this.deps.gifts.publicBaseUrl}/link#t=${linkToken(this.deps.gifts, "telegram", me)}`;
    await this.deps.api.send(me, "Set up your Passround passkey. The link works for you only, for 15 minutes.", [
      [{ text: "Set up your passkey", url }],
    ]);
  }

  private async give(m: GiftMessage): Promise<void> {
    const chat = String(m.chat.id);
    const group = m.chat.type === "group" || m.chat.type === "supergroup";
    if (this.deps.limiter && !this.deps.limiter.take(`give:${chat}`)) {
      await this.deps.api.send(chat, "Too many gifts here at once. Please wait a minute.");
      return;
    }
    const mention = m.entities?.find((e) => e.type === "text_mention" && e.user)?.user?.id;
    const replyTo = m.reply_to_message?.from;
    const parsed = parseGive(m.text ?? "", {
      now: this.now(),
      ...(replyTo && !replyTo.is_bot ? { replyToUserId: replyTo.id } : {}),
      ...(mention !== undefined ? { mentionUserId: mention } : {}),
    });
    if (!parsed.ok) {
      await this.deps.api.send(chat, parsed.error);
      return;
    }
    if (parsed.audience.kind === "chat" && !group) {
      await this.deps.api.send(
        chat,
        "Group gifts are made inside the group. Add me to the group and send /give there.",
      );
      return;
    }
    const sender = String(m.from!.id);
    try {
      const r = await createGiftDraft(this.deps.gifts, {
        channel: "telegram",
        senderIdentity: sender,
        ...(group ? { chatRef: chat } : {}),
        ticker: parsed.ticker,
        shares: parsed.shares,
        audience: parsed.audience,
        slots: parsed.slots,
        senderName: m.from!.first_name ?? "A member",
        ...(parsed.message ? { message: parsed.message } : {}),
        ...(parsed.notBefore ? { notBefore: parsed.notBefore } : {}),
        ...(parsed.expiresInDays ? { expiresInDays: parsed.expiresInDays } : {}),
      });
      const p = r.preview;
      const lines = [
        `Review your gift: ${p.shares} ${p.symbol} in ${p.slots} slot(s) of ${p.sharesPerSlot}.`,
        "Approve it with your passkey. Nothing moves until you do.",
      ];
      if (r.linkSecret) lines.push(`After it is live, share this link: ${r.giftUrl}`);
      const dm = await this.deps.api.send(sender, lines.join("\n"), [
        [{ text: "Review and approve", url: r.approvalUrl }],
      ]);
      if (dm === null)
        await this.deps.api.send(chat, "Start a private chat with me first, then send /give again.", [
          [{ text: "Open chat", url: this.startLink("hi") }],
        ]);
      else if (group) await this.deps.api.send(chat, "I sent you a private message to approve the gift.");
    } catch (e) {
      const code = e instanceof GiftError ? e.code : "";
      await this.deps.api.send(chat, ERRORS[code] ?? "That did not work. Please try again.");
      if (!(e instanceof GiftError)) throw e;
    }
  }

  private async claimLink(m: GiftMessage, code: string): Promise<void> {
    if (m.chat.type !== "private") return;
    const me = String(m.from!.id);
    const g = await giftForChat(this.deps.gifts, code);
    if (!g || g.openSlots.length === 0) {
      await this.deps.api.send(me, "This gift has no open slots.");
      return;
    }
    if (g.audienceKind === "chat") {
      const status = g.chatRef ? await this.deps.api.memberStatus(g.chatRef, m.from!.id) : null;
      if (!status || !MEMBER.has(status)) {
        await this.deps.api.send(me, "This gift is for members of the group where it was posted.");
        return;
      }
    }
    const token = signClaimPrincipal(
      this.deps.principalKey,
      g.giftId,
      { channel: "telegram", platformUserId: me, ...(g.chatRef ? { chatRef: g.chatRef } : {}) },
      CLAIM_LINK_TTL_S,
    );
    const url = `${this.deps.gifts.publicBaseUrl}/g/${g.giftCode}#p=${token}`;
    const buttons: InlineButton[][] = [[{ text: "Open your gift", url }]];
    // A first-time receiver needs a passkey before the claim page can finish.
    if (!(await this.deps.gifts.senders.accountFor("telegram", me))) {
      const setup = `${this.deps.gifts.publicBaseUrl}/link#t=${linkToken(this.deps.gifts, "telegram", me)}`;
      buttons.push([{ text: "First time? Set up your passkey", url: setup }]);
    }
    await this.deps.api.send(me, "Here is your gift. The link works for you only, for 15 minutes.", buttons);
  }

  private async myGifts(m: GiftMessage): Promise<void> {
    const gifts = await openGiftsOfSender(this.deps.gifts, String(m.from!.id));
    if (!gifts.length) {
      await this.deps.api.send(String(m.chat.id), "You have no open gifts.");
      return;
    }
    const lines: string[] = [];
    for (const g of gifts)
      lines.push(`${g.symbol}: ${g.openSlots.length} of ${g.slots} slots open (${await this.perSlot(g)} each)`);
    await this.deps.api.send(
      String(m.chat.id),
      lines.join("\n"),
      gifts.map((g) => [{ text: `Manage ${g.symbol} gift`, url: `${this.deps.gifts.publicBaseUrl}/g/${g.giftCode}` }]),
    );
  }

  private async holdings(m: GiftMessage): Promise<void> {
    const acct = await dbSenderDirectory(this.deps.gifts).accountFor("telegram", String(m.from!.id));
    if (!acct) {
      await this.deps.api.send(String(m.chat.id), "Set up your Passround account to see your holdings.");
      return;
    }
    const lines: string[] = [];
    for (const a of this.deps.gifts.assets.all()) {
      const raw = (await this.deps.gifts.publicClient.readContract({
        address: a.address,
        abi: BALANCE,
        functionName: "balanceOf",
        args: [acct.account as Address],
      })) as bigint;
      if (raw > 0n) lines.push(`${a.symbol}: ${formatUnits(toUIAmount(raw, await a.multiplier()), 8)}`);
    }
    await this.deps.api.send(String(m.chat.id), lines.length ? lines.join("\n") : "You hold no stocks yet.");
  }

  private async multiplierOf(symbol: string): Promise<bigint> {
    const asset = this.deps.gifts.assets.bySymbol(symbol);
    return asset ? asset.multiplier() : WAD;
  }

  private async perSlot(g: ChatGift): Promise<string> {
    return formatUnits(toUIAmount(g.amountPerSlotRaw, await this.multiplierOf(g.symbol)), 8);
  }

  private async card(g: ChatGift): Promise<{ text: string; buttons: InlineButton[][] }> {
    const m = await this.multiplierOf(g.symbol);
    const text = renderCard({
      senderName: g.senderName ?? "A member",
      symbol: g.symbol,
      shares: formatUnits(toUIAmount(g.amountPerSlotRaw * BigInt(g.slots), m), 8),
      sharesPerSlot: formatUnits(toUIAmount(g.amountPerSlotRaw, m), 8),
      slots: g.slots,
      openSlots: g.openSlots.length,
      notBefore: g.notBefore,
      expiresAt: g.expiresAt,
      now: this.now(),
      message: g.message,
    });
    const buttons = g.openSlots.length ? [[{ text: "Claim a slot", url: this.startLink(`g_${g.giftCode}`) }]] : [];
    return { text, buttons };
  }

  /** Delivers one gift notice (the gift outbox calls this; a throw makes it retry later). */
  handleNotice = async (n: GiftNotice): Promise<void> => {
    const g = await giftById(this.deps.gifts, n.giftId);
    if (!g || g.channel !== "TELEGRAM") return; // another channel's gift
    const per = await this.perSlot(g);
    const slot = Number(n.payload.slot ?? 0);
    if (n.kind === "FUNDED") {
      if (g.audienceKind === "chat" && g.chatRef && (await giftCards(this.deps.gifts, g.giftId)).length === 0) {
        const c = await this.card(g);
        const id = await this.deps.api.send(g.chatRef, c.text, c.buttons);
        if (id === null) throw new Error("could not post the gift card");
        await saveGiftCard(this.deps.gifts, g.giftId, g.chatRef, id);
      }
      if (g.senderRef) {
        const lines = [renderNotice({ kind: "FUNDED", symbol: g.symbol, sharesPerSlot: per })];
        if (g.audienceKind === "person")
          lines.push(`Send them this link to open it: ${this.startLink(`g_${g.giftCode}`)}`);
        await this.mustSend(g.senderRef, lines.join("\n"));
      }
      return;
    }
    if (
      n.kind === "CLAIMED" ||
      n.kind === "REFUNDED_EXPIRED" ||
      n.kind === "REFUNDED_INELIGIBLE" ||
      n.kind === "CANCELLED"
    ) {
      for (const card of await giftCards(this.deps.gifts, g.giftId)) {
        const c = await this.card(g);
        await this.deps.api.edit(card.chatRef, card.messageId, c.text, c.buttons);
      }
      if (n.kind !== "CLAIMED" && g.senderRef)
        await this.mustSend(g.senderRef, renderNotice({ kind: n.kind, slot, symbol: g.symbol, sharesPerSlot: per }));
      return;
    }
    if (n.kind === "CORPORATE_ACTION" && g.senderRef) {
      const view: NoticeView = {
        kind: "CORPORATE_ACTION",
        symbol: g.symbol,
        sharesPerSlot: per,
        link: `${this.deps.gifts.publicBaseUrl}/g/${g.giftCode}`,
      };
      await this.mustSend(g.senderRef, renderNotice(view));
    }
  };

  private async mustSend(chat: string, html: string): Promise<void> {
    if ((await this.deps.api.send(chat, html)) === null) throw new Error("telegram did not accept the message");
  }
}

/** The gift bot's Bot API calls over the lifted client (HTML messages, URL buttons, membership checks). */
export function botApiGiftApi(client: BotApiClient): GiftBotApi {
  return {
    async send(chatId, html, buttons) {
      const r = await client.sendMessage(chatId, html, buttons ? { replyMarkup: { inline_keyboard: buttons } } : {});
      return r.ok ? r.messageId : null;
    },
    async edit(chatId, messageId, html, buttons) {
      const r = await client.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: buttons ?? [] },
      });
      return r.ok;
    },
    memberStatus: (chatId, userId) => client.getChatMemberStatus(chatId, userId),
  };
}
