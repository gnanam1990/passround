// Telegram rendering: HTML-escaped canonical projections. Every financial statement shown is a
// projection of canonical intent state (INV-09); group chats get minimal, token-free messages.
import { formatAsset, type AssetUnits } from "@passround/domain";

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export const STATE_TEXT: Record<string, { label: string; detail: string }> = {
  DRAFT: { label: "Draft", detail: "Not approved. No money has moved." },
  APPROVAL_REQUIRED: { label: "Waiting for your approval", detail: "Approve the exact payment with your passkey." },
  AUTHORIZED: { label: "Approved", detail: "Approved, not yet submitted. No money has moved." },
  SUBMITTING: { label: "Submitting", detail: "Sending to Arc. Not settled yet." },
  SUBMITTED: { label: "Submitted", detail: "On its way. Not confirmed yet." },
  CONFIRMED: { label: "Paid", detail: "Confirmed on Arc." },
  CLAIMABLE: {
    label: "Ready to claim",
    detail: "Funds are held safely until the recipient claims or the payment expires.",
  },
  CLAIMED: { label: "Claimed", detail: "The recipient claimed the funds on Arc." },
  RESERVED: {
    label: "Held for the recipient",
    detail:
      "Held until the sender releases it to the recipient's wallet, or until it expires and returns to the sender.",
  },
  RELEASABLE: {
    label: "Recipient connected",
    detail: "The sender confirms the recipient's wallet with a passkey to release the payment.",
  },
  REFUNDABLE: { label: "Refund available", detail: "Expired unclaimed. Only the sender can refund." },
  REFUNDED: { label: "Refunded", detail: "Returned to the sender on Arc." },
  CANCELLED: { label: "Cancelled", detail: "Cancelled with the recipient's consent; returned to the sender." },
  REVERTED: { label: "Not completed", detail: "The transaction reverted. No money moved." },
  REJECTED: { label: "Rejected", detail: "Not approved or no longer valid. No money moved." },
  FAILED: { label: "Failed", detail: "Not sent. No money moved." },
  EXPIRED: { label: "Expired", detail: "Approval expired before sending. No money moved." },
  UNKNOWN: { label: "Checking", detail: "Outcome not yet known. We are checking Arc. Do not pay again." },
};

export interface StatusProjection {
  intentId: string;
  state: string;
  mode: string;
  amountMinor: string;
  asset: string;
  expiresAt: string;
}

/**
 * Mini App URL. `adapter` tells the page which bot account signed the user's initData, so the API can
 * route the request to its tenant; without it every Mini App call is a non-disclosing 404.
 */
export function miniAppUrl(origin: string, path: string, adapterAccountId: string, fragment?: string): string {
  return `${origin}${path}?adapter=${encodeURIComponent(adapterAccountId)}${fragment ? `#${fragment}` : ""}`;
}

export function shortId(intentId: string): string {
  return intentId.slice(2, 10);
}

export function renderStatus(p: StatusProjection, opts: { group: boolean; asset: AssetUnits }): string {
  const s = STATE_TEXT[p.state] ?? { label: "Unsupported state", detail: "This status is not supported here." };
  const amount = escapeHtml(formatAsset(BigInt(p.amountMinor), opts.asset));
  if (opts.group) {
    return `Passround payment <code>${shortId(p.intentId)}</code>: <b>${escapeHtml(s.label)}</b>`;
  }
  return [
    `<b>${escapeHtml(s.label)}</b> — ${amount} (${p.mode === "CLAIM" ? "claim escrow" : p.mode === "RESERVE" ? "held until released" : "direct"})`,
    escapeHtml(s.detail),
    `Payment <code>${shortId(p.intentId)}</code>`,
  ].join("\n");
}

export interface DraftCard {
  intentId: string;
  recipientDisplay: string;
  mappingStatus: string;
  amountMinor: string;
  network: string;
  expiresAt: string;
  risk: string;
  mode: "DIRECT" | "CLAIM";
  asset: AssetUnits;
}

export function renderDraftCard(d: DraftCard, opts: { group: boolean }): string {
  if (opts.group) return `Payment draft <code>${shortId(d.intentId)}</code> created. The sender approves privately.`;
  return [
    "<b>Review payment</b>",
    `To: ${escapeHtml(d.recipientDisplay)} (${escapeHtml(d.mappingStatus)})`,
    `Amount: ${escapeHtml(formatAsset(BigInt(d.amountMinor), d.asset))}`,
    `Type: ${d.mode === "CLAIM" ? "Claim escrow (refundable after expiry)" : "Direct payment"}`,
    `Network: ${escapeHtml(d.network)}`,
    `Expires: ${escapeHtml(d.expiresAt)}`,
    "Network fee: shown on the approval screen before you sign",
    `Risk: ${escapeHtml(d.risk)}`,
    "Nothing moves until you approve the exact payment with your passkey.",
  ].join("\n");
}
