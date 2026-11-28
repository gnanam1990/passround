// M08: what every chat adapter shares. A personal claim link for a verified platform user (the adapter proves where
// the user was seen: a signed Discord interaction or LINE webhook carries the guild channel or group), card message
// references that do not fit a JS number (Discord ids), and one notice sender for several channels.
import type { Hex } from "viem";
import { withTenantTx } from "@passround/domain";
import { giftForChat, type ChatGift } from "./accounts.ts";
import { signClaimPrincipal } from "./principal.ts";
import type { GiftChannel, GiftDeps } from "./types.ts";
import { linkToken } from "./web.ts";
import type { GiftNotice } from "./workers.ts";

export const CLAIM_LINK_TTL_S = 15 * 60;

export type ClaimLink =
  | { ok: true; gift: ChatGift; url: string; setupUrl: string | null }
  | { ok: false; reason: "NO_SUCH_GIFT" | "NO_OPEN_SLOTS" | "NOT_IN_CHAT" | "OTHER_CHANNEL" };

/**
 * A personal claim link for `userId` on `channel`. For a chat gift, `seenChatRef` must be the chat the gift was made
 * in: the adapter takes it from the platform's signed event, so being there is the membership proof.
 */
export async function claimLinkFor(
  d: GiftDeps,
  principalKey: Hex,
  input: { channel: GiftChannel; userId: string; code: string; seenChatRef: string | null },
): Promise<ClaimLink> {
  const g = await giftForChat(d, input.code);
  if (!g) return { ok: false, reason: "NO_SUCH_GIFT" };
  if (g.channel !== input.channel.toUpperCase()) return { ok: false, reason: "OTHER_CHANNEL" };
  if (g.openSlots.length === 0) return { ok: false, reason: "NO_OPEN_SLOTS" };
  if (g.audienceKind === "chat" && (!g.chatRef || g.chatRef !== input.seenChatRef))
    return { ok: false, reason: "NOT_IN_CHAT" };
  const token = signClaimPrincipal(
    principalKey,
    g.giftId,
    { channel: input.channel, platformUserId: input.userId, ...(g.chatRef ? { chatRef: g.chatRef } : {}) },
    CLAIM_LINK_TTL_S,
  );
  const linked = await d.senders.accountFor(input.channel, input.userId);
  return {
    ok: true,
    gift: g,
    url: `${d.publicBaseUrl}/g/${g.giftCode}#p=${token}`,
    setupUrl: linked ? null : setupUrlFor(d, input.channel, input.userId),
  };
}

/** The personal passkey setup link (M07b) for a chat user. */
export function setupUrlFor(d: GiftDeps, channel: GiftChannel, userId: string): string {
  return `${d.publicBaseUrl}/link#t=${linkToken(d, channel, userId)}`;
}

/** Saves a posted card by its message reference as text (Discord snowflakes do not fit a JS number). */
export async function saveGiftCardRef(d: GiftDeps, giftId: Hex, chatRef: string, ref: string): Promise<void> {
  if (!/^\d{1,19}$/.test(ref)) throw new Error("a card message reference must be a decimal id");
  await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `INSERT INTO gift_cards (tenant_id, gift_id, chat_ref, message_id) VALUES ($1,$2,$3,$4::bigint)
       ON CONFLICT (tenant_id, gift_id, chat_ref) DO UPDATE SET message_id = EXCLUDED.message_id`,
      [d.tenantId, giftId, chatRef, ref],
    ),
  );
}

export async function giftCardRefs(d: GiftDeps, giftId: Hex): Promise<{ chatRef: string; ref: string }[]> {
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ chat_ref: string; ref: string }>(
      `SELECT chat_ref, message_id::text AS ref FROM gift_cards WHERE tenant_id = $1 AND gift_id = $2`,
      [d.tenantId, giftId],
    ),
  );
  return r.rows.map((x) => ({ chatRef: x.chat_ref, ref: x.ref }));
}

/** One notice sender for every enabled channel; each handler ignores gifts of other channels. */
export function combineNoticeSenders(
  ...senders: ((n: GiftNotice) => Promise<void>)[]
): (n: GiftNotice) => Promise<void> {
  return async (n) => {
    for (const send of senders) await send(n);
  };
}
