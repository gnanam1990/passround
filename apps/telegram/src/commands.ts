// Explicit Telegram command grammar (FR-13). Chat text can only produce a DRAFT; nothing here can
// authorize money. Amounts are parsed as exact decimal strings into integer minor units (NFR-01).
import { commandText, parseRecipient } from "@passround/domain";

export type Command =
  | {
      kind: "PAY";
      recipientAlias: string;
      amountMinor: string;
      purpose: string;
      mode: "AUTO" | "CLAIM";
      provenance: "EXPLICIT_COMMAND" | "MODEL_PREFILL";
    }
  | { kind: "REQUEST"; payerAlias: string; amountMinor: string; purpose: string }
  /** DR-0013: the raw `split …` text, parsed by @passround/domain parseRequestText. */
  | { kind: "SPLIT"; text: string }
  /** DR-0014: the wallet's last payments. */
  | { kind: "HISTORY" }
  | { kind: "STATUS"; intentPrefix: string | null }
  | { kind: "CANCEL"; intentPrefix: string }
  | { kind: "HELP" }
  | { kind: "START"; payload: string | null }
  | { kind: "CLAIMS" }
  | { kind: "WALLET" }
  /** DR-0029: refund links for this sender's payments that expired unclaimed. */
  | { kind: "REFUNDS" }
  | { kind: "INVALID"; reason: string }
  | { kind: "IGNORED" };

const USDC_DECIMALS = 6;

/** "5" -> "5000000", "0.25" -> "250000". Rejects more than 6 decimals, signs, exponents and zero. */
export function parseUsdcAmount(text: string): string | null {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) return null;
  const whole = m[1]!.replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").padEnd(USDC_DECIMALS, "0");
  const minor = `${whole}${frac}`.replace(/^0+/, "");
  return minor === "" ? null : minor;
}

/**
 * DR-0032: `@name`, `@name.arc` and `name@arc` are the Passround username (`tg:u:name`); `@name.tg`, `@name.dc` and
 * `@name.ig` are another app's username (`tg:@name`, `dc:@name`, `ig:@name`); `+919876543210` is a phone number,
 * kept as `+<digits>` until the adapter turns it into its keyed WhatsApp identity. `hint` explains a refusal.
 */
function alias(token: string): { alias: string } | { hint: string } | null {
  const r = parseRecipient(token);
  if (r?.kind === "USERNAME") return { alias: `tg:u:${r.handle}` };
  if (r?.kind === "TAG") return { alias: r.alias };
  if (r?.kind === "PHONE") return { alias: `+${r.digits}` };
  // DR-0051: an email address, kept as `email:<address>` until the adapter turns it into its keyed alias.
  if (r?.kind === "EMAIL") return { alias: `email:${r.address}` };
  if (r?.kind === "BAD") return { hint: r.hint };
  if (/^tg:(id:\d{1,15}|@[A-Za-z0-9_]{5,32})$/.test(token)) return { alias: token.toLowerCase() };
  return null;
}

/**
 * /pay @alias <amount> [USDC] [purpose…] [--claim]
 * /request @alias <amount> [USDC] [purpose…]
 * /status [intentPrefix]   /cancel <intentPrefix>   /help   /start [payload]   /claims   /wallet
 */
export function parseCommand(text: string | undefined, botUsername: string): Command {
  if (!text) return { kind: "IGNORED" };
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return parseNaturalLanguage(trimmed);
  const [head, ...rest] = trimmed.split(/\s+/);
  const [cmdRaw, mention] = head!.split("@");
  if (mention && mention.toLowerCase() !== botUsername.toLowerCase()) return { kind: "IGNORED" };
  const cmd = cmdRaw!.toLowerCase();
  if (cmd === "/help") return { kind: "HELP" };
  if (cmd === "/start") return { kind: "START", payload: rest[0] ?? null };
  if (cmd === "/claims") return { kind: "CLAIMS" };
  if (cmd === "/wallet") return { kind: "WALLET" };
  if (cmd === "/refund" || cmd === "/refunds") return { kind: "REFUNDS" };
  if (cmd === "/split") return { kind: "SPLIT", text: `split ${rest.join(" ")}` };
  if (cmd === "/history") return { kind: "HISTORY" };
  if (cmd === "/status") return { kind: "STATUS", intentPrefix: rest[0] ? normalizePrefix(rest[0]) : null };
  if (cmd === "/cancel") {
    const p = rest[0] ? normalizePrefix(rest[0]) : null;
    return p ? { kind: "CANCEL", intentPrefix: p } : { kind: "INVALID", reason: "Usage: /cancel <payment id>" };
  }
  if (cmd === "/pay" || cmd === "/request") {
    const claim = rest.includes("--claim");
    const args = rest.filter((a) => a !== "--claim");
    const ref = args[0] ? alias(args[0]) : null;
    if (!ref) return { kind: "INVALID", reason: "Name exactly one recipient, e.g. /pay @alice 5 USDC lunch" };
    if ("hint" in ref) return { kind: "INVALID", reason: `${ref.hint} Nothing was created.` };
    const who = ref.alias;
    if (cmd === "/request" && who.startsWith("+"))
      return { kind: "INVALID", reason: "Ask by username, not by phone number. Nothing was created." };
    const amount = args[1] ? parseUsdcAmount(args[1]) : null;
    if (!amount) return { kind: "INVALID", reason: "Give an exact amount with at most 6 decimals, e.g. 5 or 2.50" };
    let i = 2;
    if (args[i] && args[i]!.toUpperCase() !== "USDC" && /^[A-Za-z]{3,5}$/.test(args[i]!)) {
      return { kind: "INVALID", reason: "Only USDC is supported" };
    }
    if (args[i]?.toUpperCase() === "USDC") i += 1;
    const purpose = args.slice(i).join(" ").slice(0, 140) || "Payment";
    if (cmd === "/request") return { kind: "REQUEST", payerAlias: who, amountMinor: amount, purpose };
    return {
      kind: "PAY",
      recipientAlias: who,
      amountMinor: amount,
      purpose,
      mode: claim ? "CLAIM" : "AUTO",
      provenance: "EXPLICIT_COMMAND",
    };
  }
  return { kind: "INVALID", reason: "Unknown command. Send /help" };
}

function normalizePrefix(s: string): string | null {
  const v = s.toLowerCase().replace(/^0x/, "");
  return /^[0-9a-f]{6,64}$/.test(v) ? `0x${v}` : null;
}

/**
 * Natural language may PREFILL a draft (provenance MODEL_PREFILL); it can never authorize.
 * Deterministic pattern only; anything else is ignored rather than guessed.
 */
export function parseNaturalLanguage(raw: string): Command {
  // Security scan F2: capped and with whitespace collapsed before any pattern runs (see commandText).
  const text = commandText(raw);
  if (text === null) return { kind: "IGNORED" };
  // Plain words people type before they learn the slash commands (the adapter answers these in private chats only).
  if (/^(help|\?|hi|hello)$/i.test(text)) return { kind: "HELP" };
  if (/^(wallet|my wallet)$/i.test(text)) return { kind: "WALLET" };
  if (/^refunds?$/i.test(text)) return { kind: "REFUNDS" };
  const m =
    /^(?:please\s+)?(?:pay|send)\s+(@\S+|[A-Za-z0-9._]{3,20}(?:\.arc|@arc)|\+\d[\d-]{5,22})\s+(\d+(?:\.\d+)?)\s*(?:usdc)?(?:\s+(?:for\s+)?(.+))?$/i.exec(
      text,
    );
  if (!m) return { kind: "IGNORED" };
  const amount = parseUsdcAmount(m[2]!);
  if (!amount) return { kind: "IGNORED" };
  const who = alias(m[1]!);
  if (!who || "hint" in who) return { kind: "IGNORED" };
  return {
    kind: "PAY",
    recipientAlias: who.alias,
    amountMinor: amount,
    purpose: (m[3] ?? "Payment").slice(0, 140),
    mode: "AUTO",
    provenance: "MODEL_PREFILL",
  };
}

export const HELP_TEXT = [
  "<b>Passround</b> — verified USDC payments on Arc.",
  "/pay @name 5 USDC lunch — pay a Passround user (add --claim for escrow)",
  "/pay @name.tg 5 — pay a Telegram user (also .dc Discord, .ig Instagram); held until you release it",
  "/pay +919876543210 5 — pay a phone number (private chat only); held until you release it",
  "/request @name 5 USDC dinner — ask someone to pay you",
  "/status [id] — show canonical payment status",
  "/cancel id — cancel a draft (escrow cancellation needs the recipient's consent)",
  "/wallet — set up or view your passkey wallet (private chat)",
  "/claims — payments waiting for you to claim (private chat)",
  "/refund — refund links for your payments that expired unclaimed (private chat)",
  "Money moves only after you approve the exact payment with your passkey. Chat messages never authorize payments.",
].join("\n");
