// M08 LINE gifts (behind GIFTS_LINE_ENABLED, never for Japan: S7). The webhook is verified with the channel secret
// (lifted from the source repo's LINE edge). Text commands: /give (in a group: "to this group N slots"; anywhere:
// "link"), /claim CODE and /setup in a one-to-one chat. Links go only to the user privately, and open in the phone's
// own browser (passkeys do not work in LINE's in-app browser). A group card is a Flex message with a Claim postback;
// a postback carries the group it came from, which is the membership proof. LINE cannot edit messages, so the card
// is posted once and slot changes are not re-posted.
import { createHmac, timingSafeEqual } from "node:crypto";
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
import { parseGive, type TokenBucket } from "@passround/telegram";
import { cardLines, CLAIM_ERRORS, CLAIM_TEXT, GIVE_ERRORS, noticeText, RISK_SHORT, SETUP_TEXT } from "./common.ts";

/** `x-line-signature: base64(HMAC-SHA256(channel secret, raw body))`. */
export function verifyLine(channelSecret: string, raw: Buffer, header: unknown): boolean {
  if (typeof header !== "string" || !header) return false;
  const want = Buffer.from(createHmac("sha256", channelSecret).update(raw).digest("base64"));
  const got = Buffer.from(header);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Adds LINE's `openExternalBrowser=1` to a link, before any fragment. */
export function externalBrowser(url: string): string {
  const hash = url.indexOf("#");
  const head = hash < 0 ? url : url.slice(0, hash);
  const frag = hash < 0 ? "" : url.slice(hash);
  if (/[?&]openExternalBrowser=1(&|$)/.test(head)) return url;
  return `${head}${head.includes("?") ? "&" : "?"}openExternalBrowser=1${frag}`;
}

export type LineMessage = Record<string, unknown>;

export interface LineGiftApi {
  /** Pushes messages to a user, group or room; returns the first sent message id or null. */
  push(to: string, messages: LineMessage[]): Promise<string | null>;
  reply(replyToken: string, messages: LineMessage[]): Promise<boolean>;
}

export interface LineGiftBotDeps {
  gifts: GiftDeps;
  api: LineGiftApi;
  principalKey: Hex;
  limiter?: TokenBucket;
  now?: () => Date;
}

const USER = /^U[0-9a-f]{32}$/;
const CHAT = /^[CR][0-9a-f]{32}$/;
const CODE = /^[A-Za-z0-9_-]{10,32}$/;
const text = (t: string): LineMessage => ({ type: "text", text: t.slice(0, 5000) });

/** A text with link buttons (Flex), every link opening in the phone's own browser. */
function withLinks(body: string, links: { label: string; url: string }[]): LineMessage {
  const buttons = links.map((l) => ({
    type: "button",
    style: "primary",
    action: { type: "uri", label: l.label.slice(0, 40), uri: externalBrowser(l.url) },
  }));
  return {
    type: "flex",
    altText: body.slice(0, 400),
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [{ type: "text", text: body, wrap: true }] },
      footer: { type: "box", layout: "vertical", spacing: "sm", contents: buttons },
    },
  };
}

interface LineEvent {
  type?: string;
  webhookEventId?: string;
  timestamp?: number;
  replyToken?: string;
  source?: { type?: string; userId?: string; groupId?: string; roomId?: string };
  message?: { type?: string; text?: string };
  postback?: { data?: string };
}

export class LineGiftBot {
  constructor(readonly deps: LineGiftBotDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** Handles one verified webhook body (the route checked the signature). */
  async webhook(body: unknown): Promise<void> {
    const events = (body as { events?: unknown })?.events;
    if (!Array.isArray(events)) return;
    for (const e of events.slice(0, 20) as LineEvent[]) if (this.fresh(e)) await this.event(e);
  }

  /**
   * LINE signs the body but not a time, so a captured body could be replayed: each event id is handled once (for 10
   * minutes) and events older than 5 minutes are dropped.
   */
  private readonly seen = new Map<string, number>();
  private fresh(e: LineEvent): boolean {
    const now = this.now().getTime();
    if (typeof e.timestamp === "number" && now - e.timestamp > 5 * 60_000) return false;
    const id = e.webhookEventId;
    if (typeof id !== "string" || !id) return true;
    for (const [k, at] of this.seen) if (now - at > 10 * 60_000) this.seen.delete(k);
    if (this.seen.has(id) || this.seen.size > 50_000) return false;
    this.seen.set(id, now);
    return true;
  }

  private async event(e: LineEvent): Promise<void> {
    const user = e.source?.userId;
    if (!user || !USER.test(user)) return;
    const chat = e.source?.groupId ?? e.source?.roomId ?? null;
    if (chat !== null && !CHAT.test(chat)) return;
    if (e.type === "postback") {
      const data = e.postback?.data ?? "";
      if (data.startsWith("claim:") && CODE.test(data.slice(6))) await this.claim(user, data.slice(6), chat, e);
      return;
    }
    if (e.type !== "message" || e.message?.type !== "text") return;
    const t = (e.message.text ?? "").trim();
    const cmd = /^\/(\w+)/.exec(t)?.[1]?.toLowerCase();
    if (cmd === "give") return this.give(user, chat, t, e);
    if (chat) {
      if (cmd === "setup" || cmd === "claim")
        await this.replyIn(e, "Message me privately for that: add me as a friend.");
      return; // other group messages are not for the bot
    }
    if (cmd === "setup") {
      const url = setupUrlFor(this.deps.gifts, "line", user);
      await this.replyIn(e, withLinks(SETUP_TEXT, [{ label: "Set up your passkey", url }]));
    } else if (cmd === "claim") {
      const code = t.split(/\s+/)[1] ?? "";
      if (CODE.test(code)) await this.claim(user, code, null, e);
      else await this.replyIn(e, "Send /claim and the gift code.");
    } else await this.replyIn(e, "Try /give, /claim CODE or /setup.");
  }

  private async replyIn(e: LineEvent, m: LineMessage | string): Promise<void> {
    if (e.replyToken) await this.deps.api.reply(e.replyToken, [typeof m === "string" ? text(m) : m]);
  }

  /** Sends a private message; in a group, says so when the user has not added the bot as a friend. */
  private async privately(user: string, m: LineMessage, e: LineEvent, inGroup: boolean): Promise<void> {
    if ((await this.deps.api.push(user, [m])) !== null) return;
    await this.replyIn(e, inGroup ? "Add me as a friend so I can message you privately." : "I could not message you.");
  }

  private async give(user: string, chat: string | null, t: string, e: LineEvent): Promise<void> {
    const parsed = parseGive(t, { now: this.now() });
    if (!parsed.ok) return this.replyIn(e, parsed.error);
    if (parsed.audience.kind === "person")
      return this.replyIn(e, "On LINE, give to the whole group or make a link gift.");
    if (parsed.audience.kind === "chat" && !chat) return this.replyIn(e, "Group gifts are made inside the group.");
    if (!this.allowed(`give:user:${user}`) || (chat && !this.allowed(`give:${chat}`)))
      return this.replyIn(e, "Too many gifts here at once. Please wait a minute.");
    try {
      const r = await createGiftDraft(this.deps.gifts, {
        channel: "line",
        senderIdentity: user,
        ...(chat ? { chatRef: chat } : {}),
        ticker: parsed.ticker,
        shares: parsed.shares,
        audience: parsed.audience,
        slots: parsed.slots,
        senderName: "A member",
        ...(parsed.message ? { message: parsed.message } : {}),
        ...(parsed.notBefore ? { notBefore: parsed.notBefore } : {}),
        ...(parsed.expiresInDays ? { expiresInDays: parsed.expiresInDays } : {}),
      });
      const p = r.preview;
      const lines = [
        `Review your gift: ${p.shares} ${p.symbol} in ${p.slots} slot(s) of ${p.sharesPerSlot}. Nothing moves until you approve.`,
      ];
      if (r.linkSecret) lines.push(`After you approve, share this link: ${externalBrowser(r.giftUrl)}`);
      const m = withLinks(lines.join("\n"), [{ label: "Approve with your passkey", url: r.approvalUrl }]);
      await this.privately(user, m, e, !!chat);
      if (chat) await this.replyIn(e, "I sent you a private message to approve the gift.");
    } catch (err) {
      if (!(err instanceof GiftError)) throw err;
      await this.replyIn(e, GIVE_ERRORS[err.code] ?? "That did not work. Please try again.");
    }
  }

  /** Per-user and per-chat buckets (a missing limiter allows everything, as in tests). */
  private allowed(key: string): boolean {
    return this.deps.limiter ? this.deps.limiter.take(key) : true;
  }

  private async claim(user: string, code: string, chat: string | null, e: LineEvent): Promise<void> {
    if (!this.allowed(`claim:${user}`)) return this.replyIn(e, "Too many taps. Please wait a minute.");
    const r = await claimLinkFor(this.deps.gifts, this.deps.principalKey, {
      channel: "line",
      userId: user,
      code,
      seenChatRef: chat,
    });
    if (!r.ok) return this.privately(user, text(CLAIM_ERRORS[r.reason] ?? "That did not work."), e, !!chat);
    const links = [{ label: "Open your gift", url: r.url }];
    if (r.setupUrl) links.push({ label: "First time? Set up passkey", url: r.setupUrl });
    await this.privately(user, withLinks(CLAIM_TEXT, links), e, !!chat);
  }

  /** The group card: plain texts (Flex renders no markup) and a Claim postback while slots are open. */
  card(g: ChatGift): LineMessage {
    const c = cardLines(g, this.now());
    const body: Record<string, unknown>[] = [{ type: "text", text: c.title, weight: "bold", wrap: true }];
    if (c.message) body.push({ type: "text", text: `“${c.message}”`, wrap: true });
    body.push({ type: "text", text: c.status, wrap: true }, { type: "text", text: RISK_SHORT, size: "xs", wrap: true });
    const claim = { type: "postback", label: "Claim a slot", data: `claim:${g.giftCode}` };
    const footer = c.open
      ? { footer: { type: "box", layout: "vertical", contents: [{ type: "button", style: "primary", action: claim }] } }
      : {};
    return {
      type: "flex",
      altText: c.title.slice(0, 400),
      contents: { type: "bubble", body: { type: "box", layout: "vertical", contents: body }, ...footer },
    };
  }

  handleNotice = async (n: GiftNotice): Promise<void> => {
    const g = await giftById(this.deps.gifts, n.giftId);
    if (!g || g.channel !== "LINE") return; // another channel's gift
    if (n.kind === "FUNDED" && g.audienceKind === "chat" && g.chatRef) {
      if ((await giftCardRefs(this.deps.gifts, g.giftId)).length === 0) {
        const id = await this.deps.api.push(g.chatRef, [this.card(g)]);
        if (id === null) throw new Error("could not post the gift card");
        await saveGiftCardRef(this.deps.gifts, g.giftId, g.chatRef, id);
      }
    }
    const t = n.kind === "CLAIMED" ? null : noticeText(n.kind, g, Number(n.payload.slot ?? 0));
    if (t && g.senderRef && USER.test(g.senderRef)) {
      if ((await this.deps.api.push(g.senderRef, [text(t)])) === null) throw new Error("could not message the sender");
    }
  };
}

/** The LINE Messaging API for the gift bot (channel access token auth). */
export function lineRestApi(accessToken: string, apiBase = "https://api.line.me"): LineGiftApi {
  const headers = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
  const post = async (path: string, body: unknown): Promise<Record<string, unknown> | null> => {
    try {
      const r = await fetch(`${apiBase}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      return r.ok ? ((await r.json().catch(() => ({}))) as Record<string, unknown>) : null;
    } catch {
      return null; // never echo the token or the raw error
    }
  };
  return {
    async push(to, messages) {
      const j = await post("/v2/bot/message/push", { to, messages });
      if (j === null) return null;
      const sent = (j.sentMessages as { id?: string }[] | undefined)?.[0]?.id;
      return typeof sent === "string" && /^\d{1,19}$/.test(sent) ? sent : "0";
    },
    async reply(replyToken, messages) {
      return (await post("/v2/bot/message/reply", { replyToken, messages })) !== null;
    },
  };
}
