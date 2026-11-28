// M08: plain-text wording shared by the Discord and LINE gift adapters (04-UIUX-SPEC 5 microcopy; no markup, so
// each adapter escapes for its own platform). Texts never contain a banned phrase (tested).
import type { ChatGift } from "@passround/gifts";
import { formatUnits } from "@passround/stocks";

const shares = (raw: bigint) => formatUnits(raw, 8);

export const GIVE_ERRORS: Partial<Record<string, string>> = {
  UNKNOWN_TICKER: "I don't know that stock. Try one listed on the Passround site.",
  UNKNOWN_SENDER: "Set up your Passround passkey first with /setup, then try again.",
  AMOUNT_TOO_SMALL: "That amount is too small to split into that many slots.",
  CAP_EXCEEDED: "That is more than one gift can hold right now.",
  ASSET_DISABLED: "This stock can't be gifted right now.",
  FUNDING_PAUSED: "New gifts are paused for a moment. Please try again later.",
  BAD_WINDOW: "Check the opening time and expiry.",
};

export const CLAIM_ERRORS: Record<string, string> = {
  NO_SUCH_GIFT: "I could not find that gift.",
  NO_OPEN_SLOTS: "This gift has no open slots.",
  NOT_IN_CHAT: "This gift is for the chat where it was posted. Tap Claim there.",
  OTHER_CHANNEL: "This gift was made in another app. Open it there.",
};

export const CLAIM_TEXT = "Here is your gift. The link works for you only, for 15 minutes.";
export const SETUP_TEXT = "Set up your Passround passkey. The link works for you only, for 15 minutes.";
export const RISK_SHORT = "Not available in the US. Tokenized stocks are not shares: no voting rights.";

/** Shares of a gift (all slots or one), from raw 8-decimal units. */
export const totalShares = (g: ChatGift) => shares(g.amountPerSlotRaw * BigInt(g.slots));
export const slotShares = (g: ChatGift) => shares(g.amountPerSlotRaw);

export interface CardLines {
  title: string;
  message: string | null;
  status: string;
  open: boolean;
}

/**
 * Sender-typed text shown under the bot's name: one line, and links defanged, so a card can neither fake extra
 * lines nor carry a clickable phishing link.
 */
export function safeLine(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(https?):\/\//gi, "$1[:]//")
    .replace(/\bwww\./gi, "www[.]");
}

/** The card as plain lines; the adapter escapes and lays them out. */
export function cardLines(g: ChatGift, now: Date): CardLines {
  const name = safeLine(g.senderName ?? "A member");
  const ended = g.status === "CLOSED" || g.expiresAt.getTime() <= now.getTime();
  const left = g.openSlots.length;
  let status: string;
  if (ended) status = "This gift has ended. Anything not claimed went back to the sender.";
  else if (g.notBefore.getTime() > now.getTime()) status = `Opens ${g.notBefore.toISOString().slice(0, 16)} UTC.`;
  else if (left === 0) status = "All slots are taken or returned.";
  else status = `${left} of ${g.slots} slots open, ${slotShares(g)} ${g.symbol} each.`;
  return {
    title: `${name} sent a gift: ${totalShares(g)} ${g.symbol} (tokenized) in ${g.slots} slot${g.slots === 1 ? "" : "s"}`,
    message: g.message ? safeLine(g.message) : null,
    status,
    open: !ended && left > 0 && g.notBefore.getTime() <= now.getTime(),
  };
}

/** The sender's private notices, as plain text. */
export function noticeText(kind: string, g: ChatGift, slot: number): string | null {
  switch (kind) {
    case "FUNDED":
      return g.audienceKind === "chat"
        ? `Your gift of ${totalShares(g)} ${g.symbol} is live in the chat.`
        : `Your gift of ${totalShares(g)} ${g.symbol} is live. They open it with /claim ${g.giftCode}.`;
    case "REFUNDED_EXPIRED":
      return `Slot ${slot + 1} of your ${g.symbol} gift expired, so ${slotShares(g)} ${g.symbol} came back to you.`;
    case "REFUNDED_INELIGIBLE":
      return `Slot ${slot + 1} of your ${g.symbol} gift could not be opened by the receiver, so it came back to you.`;
    case "CANCELLED":
      return `Your ${g.symbol} gift was cancelled. The open slots came back to you.`;
    case "CORPORATE_ACTION":
      return `${g.symbol} had a corporate action. Your gift still holds the same tokens.`;
    default:
      return null;
  }
}
