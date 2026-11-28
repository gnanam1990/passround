// Gift texts for Telegram (M06; 04-UIUX-SPEC.md 5): the /give parser, the group gift card and the sender's notices.
// Everything a user typed (names, messages) is HTML-escaped; the bot sends with parse_mode HTML.
import { escapeHtml } from "./render.ts";

/** Phrases the bot must never use (04-UIUX-SPEC.md 5). */
export const BANNED_PHRASES = [
  "free money",
  "invest",
  "profit",
  "own shares",
  "dividends paid to you in cash",
] as const;

export const GIFT_HELP_TEXT = [
  "<b>Passround</b> — give a slice of a tokenized stock on Base.",
  "",
  "/give 1 NVDA to this group 5 slots — a group gift, first come first served",
  "/give 0.1 NVDA — reply to someone's message to gift them",
  "/give 0.5 TSLA link — a gift anyone with the link can open",
  'Add "a message", opens 2026-12-03 18:00 (UTC) or expires 7d.',
  "/setup — set up your passkey · /gifts — your open gifts · /holdings — what you hold",
  "",
  "Not available in the US. Tokenized stocks are not shares: no voting, and no dividends paid to the holder directly.",
].join("\n");

export type GiveAudience = { kind: "chat" } | { kind: "link" } | { kind: "person"; platformUserId: string };

export type GiveParse =
  | {
      ok: true;
      shares: string;
      ticker: string;
      audience: GiveAudience;
      slots: number;
      message?: string;
      notBefore?: string;
      expiresInDays?: number;
    }
  | { ok: false; error: string };

export interface GiveContext {
  now: Date;
  /** The user the /give message replies to, if any. */
  replyToUserId?: number;
  /** A text mention (a user picked from the member list), if any. */
  mentionUserId?: number;
}

const SHARES = /^(0|[1-9]\d{0,9})(\.\d{1,8})?$/;
const TICKER = /^[A-Za-z0-9.]{1,12}$/;

const fail = (error: string): GiveParse => ({ ok: false, error });

/** Parses `/give <shares> <TICKER> [to this group N slots | link] ["message"] [opens YYYY-MM-DD HH:MM] [expires Nd]`. */
export function parseGive(text: string, ctx: GiveContext): GiveParse {
  let rest = text
    .trim()
    .replace(/^\/give(@\w+)?/i, "")
    .trim();
  let message: string | undefined;
  const quoted = /"([^"]*)"/.exec(rest);
  if (quoted) {
    message = quoted[1]!.trim();
    rest = (rest.slice(0, quoted.index) + rest.slice(quoted.index + quoted[0].length)).trim();
    if ([...message].length > 140) return fail("The message can be at most 140 characters.");
  }
  let notBefore: string | undefined;
  const opens = /\bopens\s+(\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}:\d{2}))?/i.exec(rest);
  if (opens) {
    const t = new Date(`${opens[1]}T${(opens[2] ?? "00:00").padStart(5, "0")}:00Z`);
    if (Number.isNaN(t.getTime())) return fail("I could not read the opening time. Use opens 2026-12-03 18:00 (UTC).");
    if (t.getTime() < ctx.now.getTime() - 60_000) return fail("The opening time is in the past.");
    notBefore = t.toISOString();
    rest = rest.replace(opens[0], " ").trim();
  }
  let expiresInDays: number | undefined;
  const exp = /\bexpires\s+(\d{1,3})d\b/i.exec(rest);
  if (exp) {
    expiresInDays = Number(exp[1]);
    if (expiresInDays < 1 || expiresInDays > 30) return fail("A gift expires 1 to 30 days after it opens.");
    rest = rest.replace(exp[0], " ").trim();
  }
  const words = rest.split(/\s+/).filter(Boolean);
  const [shares, ticker, ...tail] = words;
  if (!shares || !SHARES.test(shares) || /^0(\.0*)?$/.test(shares))
    return fail("Tell me how much, like /give 0.1 NVDA (up to 8 decimals).");
  if (!ticker || !TICKER.test(ticker)) return fail("Tell me which stock, like NVDA or TSLA.");
  const tailText = tail.join(" ").toLowerCase();

  let audience: GiveAudience;
  let slots = 1;
  const group = /^to this group(?:\s+(\d+)\s+slots?)?$/.exec(tailText);
  if (group) {
    audience = { kind: "chat" };
    slots = group[1] ? Number(group[1]) : 1;
    if (slots < 1 || slots > 50) return fail("A group gift has 1 to 50 slots.");
  } else if (tailText === "link") {
    audience = { kind: "link" };
  } else if (ctx.mentionUserId !== undefined) {
    audience = { kind: "person", platformUserId: String(ctx.mentionUserId) };
  } else if (ctx.replyToUserId !== undefined && tailText === "") {
    audience = { kind: "person", platformUserId: String(ctx.replyToUserId) };
  } else if (/^@\w+/.test(tailText)) {
    return fail("I cannot see who @names are. Reply to their message with /give, or pick them from the member list.");
  } else {
    return fail("Tell me who: reply to someone's message, or add 'to this group 5 slots', or 'link'.");
  }
  const out: GiveParse = { ok: true, shares, ticker: ticker.toUpperCase(), audience, slots };
  if (message) out.message = message;
  if (notBefore) out.notBefore = notBefore;
  if (expiresInDays !== undefined) out.expiresInDays = expiresInDays;
  return out;
}

export interface CardView {
  senderName: string;
  symbol: string;
  shares: string;
  sharesPerSlot: string;
  slots: number;
  openSlots: number;
  notBefore: Date;
  expiresAt: Date;
  now: Date;
  message: string | null;
}

const when = (d: Date) =>
  d.toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";

/** The group gift card (edited in place as slots close). */
export function renderCard(v: CardView): string {
  const from = Math.max(v.now.getTime(), v.notBefore.getTime());
  const days = Math.max(1, Math.round((v.expiresAt.getTime() - from) / 86_400_000));
  const lines = [
    `🎁 ${escapeHtml(v.senderName)} is gifting ${v.shares} ${escapeHtml(v.symbol)} (tokenized) to this group: ` +
      `${v.slots} slots of ${v.sharesPerSlot}.`,
  ];
  if (v.notBefore.getTime() > v.now.getTime()) lines.push(`Opens ${when(v.notBefore)}. Expires in ${days} days.`);
  else lines.push(`Expires in ${days} days.`);
  if (v.message) lines.push(`“${escapeHtml(v.message)}”`);
  lines.push(
    v.openSlots > 0 ? `${v.openSlots} of ${v.slots} slots left.` : "All slots are taken or returned. Thank you!",
  );
  return lines.join("\n");
}

export type NoticeView =
  | { kind: "FUNDED"; symbol: string; sharesPerSlot: string }
  | {
      kind: "CLAIMED" | "REFUNDED_EXPIRED" | "REFUNDED_INELIGIBLE" | "CANCELLED";
      slot: number;
      symbol: string;
      sharesPerSlot: string;
    }
  | { kind: "CORPORATE_ACTION"; symbol: string; sharesPerSlot: string; link: string };

/** A notice for the sender (DM) or, for CLAIMED, the group. */
export function renderNotice(n: NoticeView): string {
  const sym = escapeHtml(n.symbol);
  switch (n.kind) {
    case "FUNDED":
      return `Your gift is live: ${n.sharesPerSlot} ${sym} per slot.`;
    case "CLAIMED":
      return `Slot ${n.slot + 1} was claimed (${n.sharesPerSlot} ${sym}).`;
    case "REFUNDED_INELIGIBLE":
      return `Slot ${n.slot + 1} came back to you: the receiver was not eligible.`;
    case "REFUNDED_EXPIRED":
      return `Slot ${n.slot + 1} came back to you: the gift expired.`;
    case "CANCELLED":
      return `Slot ${n.slot + 1} came back to you: you cancelled it.`;
    case "CORPORATE_ACTION":
      return `${sym} changed its share ratio. Your open gift now shows ${n.sharesPerSlot} ${sym} per slot. Details: ${escapeHtml(n.link)}`;
  }
}
