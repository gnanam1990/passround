// DR-0013: payment requests and group splits as chat text. None of this creates or authorizes a payment: a
// request only produces a pay link (or the exact chat text) for the payer to send from their own chat, where the
// normal path applies (one DRAFT, then the payer's own passkey). Amounts are integer minor units throughout.
import { displayUsername } from "./usernames.ts";
import { parseRecipient } from "./recipients.ts";

/** DR-0032: `@name`, `@name.arc` and `name@arc` all name the Passround username. */
function usernameRef(token: string): string | null {
  const r = parseRecipient(token);
  return r?.kind === "USERNAME" ? r.handle : null;
}

/** "5" -> 5000000n, "0.25" -> 250000n; at most 6 decimals, no sign, no exponent, not zero. */
export function parseUsdcText(text: string): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const minor = BigInt(`${m[1]}${(m[2] ?? "").padEnd(6, "0")}`);
  return minor > 0n ? minor : null;
}

const MAX_SPLIT_PEOPLE = 10;

/** "2500000" -> "2.5" (USDC, 6 decimals), exact. */
export function decimalUsdc(minor: bigint | string): string {
  const s = BigInt(minor).toString().padStart(7, "0");
  const whole = s.slice(0, -6).replace(/^0+(?=\d)/, "");
  const frac = s.slice(-6).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** A purpose note safe to put in a link and a chat message: printable, single line, at most 60 characters. */
export function cleanNote(note: string | null | undefined): string {
  let out = "";
  for (const ch of String(note ?? "")) {
    const code = ch.codePointAt(0)!;
    // Control characters and characters that could break HTML, quoting or code formatting become spaces.
    out += code < 0x20 || code === 0x7f || '<>"`'.includes(ch) ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The exact chat text that pays this username. */
export function payText(handle: string, amountMinor?: bigint | null, note?: string): string {
  const parts = ["pay", displayUsername(handle)];
  if (amountMinor && amountMinor > 0n) parts.push(decimalUsdc(amountMinor));
  const n = cleanNote(note);
  if (amountMinor && amountMinor > 0n && n) parts.push(n);
  return parts.join(" ");
}

/** The public pay page of a username, optionally with an amount and a note: `/@name?a=10&n=dinner`. */
export function payPageUrl(origin: string, handle: string, amountMinor?: bigint | null, note?: string): string {
  const q = new URLSearchParams();
  if (amountMinor && amountMinor > 0n) q.set("a", decimalUsdc(amountMinor));
  const n = cleanNote(note);
  if (amountMinor && n) q.set("n", n);
  const qs = q.toString();
  return `${origin}/@${handle}${qs ? `?${qs}` : ""}`;
}

/** Splits a total exactly into `ways` shares in minor units; the first shares carry the remainder. */
export function splitAmount(totalMinor: bigint, ways: number): bigint[] {
  if (!Number.isInteger(ways) || ways < 2) throw new Error("a split needs at least two people");
  const n = BigInt(ways);
  const base = totalMinor / n;
  const rest = totalMinor % n;
  return Array.from({ length: ways }, (_, i) => base + (BigInt(i) < rest ? 1n : 0n));
}

export type RequestCommand =
  | { kind: "REQUEST"; from: string; amountMinor: bigint; note: string }
  | { kind: "SPLIT"; people: string[]; totalMinor: bigint; note: string }
  | { kind: "INVALID"; reason: string };

/**
 * `request @friend.arc 10 [USDC] [note]` and `split 30 [USDC] [note] @a.arc @b.arc …` (usernames only, at most
 * 10 people). Returns null for any other text so the caller's own grammar applies.
 */
/** The longest chat command any grammar here reads; longer text is not a command. */
export const MAX_COMMAND_CHARS = 500;

/**
 * Security scan 2026-11-26 F2/F16-F18: the command grammars have adjacent whitespace quantifiers, which backtrack in
 * cubic time on a long run of spaces followed by a line break. Every parser first caps the length and collapses each
 * whitespace run (newlines included) to one space, so no input can make a pattern backtrack. Null = not a command.
 */
export function commandText(text: string): string | null {
  if (text.length > MAX_COMMAND_CHARS) return null;
  return text.replace(/\s+/g, " ").trim();
}

export function parseRequestText(text: string): RequestCommand | null {
  const clean = commandText(text);
  if (clean === null) return null;
  const t = clean
    .trim()
    // DR-0042: "passround request …" and the old "passround request …" both work, as in parseChannelText.
    .replace(/^\/?(?:passround|passround)\b[\s:,]*/i, "")
    .replace(/^\//, "")
    .trim();
  const req = /^request\s+(\S+)\s+(\d+(?:\.\d+)?)\s*(?:usdc)?(?:\s+(?:for\s+)?(.+))?$/i.exec(t);
  if (req) {
    const from = usernameRef(req[1]!);
    if (!from)
      return { kind: "INVALID", reason: "Request from a Passround username, like: request @friend.arc 10 dinner" };
    const amount = parseUsdcText(req[2]!);
    if (!amount) return { kind: "INVALID", reason: "Give an exact amount with at most 6 decimals, like 10 or 2.50" };
    return { kind: "REQUEST", from, amountMinor: amount, note: cleanNote(req[3]) };
  }
  const split = /^split\s+(\d+(?:\.\d+)?)\s*(?:usdc)?\s+(.+)$/i.exec(t);
  if (split) {
    const amount = parseUsdcText(split[1]!);
    if (!amount) return { kind: "INVALID", reason: "Give an exact amount with at most 6 decimals, like 30 or 12.50" };
    const people: string[] = [];
    const words: string[] = [];
    for (const w of split[2]!.split(/\s+/)) {
      const h = usernameRef(w);
      if (h) {
        if (!people.includes(h)) people.push(h);
      } else words.push(w);
    }
    if (!people.length) return { kind: "INVALID", reason: "Name who shares it, like: split 30 lunch @a.arc @b.arc" };
    if (people.length > MAX_SPLIT_PEOPLE)
      return { kind: "INVALID", reason: `Split with at most ${MAX_SPLIT_PEOPLE} people` };
    return { kind: "SPLIT", people, totalMinor: amount, note: cleanNote(words.join(" ")) };
  }
  if (/^(request|split)\b/i.test(t))
    return {
      kind: "INVALID",
      reason: "Try: request @friend.arc 10 dinner, or split 30 lunch @a.arc @b.arc",
    };
  return null;
}

/**
 * The chat reply for a request or a split, or a reason it cannot be made. `me` is the requester's own username
 * (null if they have none yet); `exists` says whether a username is claimed.
 */
export async function renderRequest(
  cmd: Exclude<RequestCommand, { kind: "INVALID" }>,
  ctx: { origin: string; me: string | null; exists: (handle: string) => Promise<boolean>; walletLink: () => string },
): Promise<string> {
  if (!ctx.me) return `Claim your Passround username first, so people can pay you: ${ctx.walletLink()}`;
  if (cmd.kind === "REQUEST") {
    if (cmd.from === ctx.me) return "You can't request money from yourself.";
    if (!(await ctx.exists(cmd.from))) return `No Passround user ${displayUsername(cmd.from)} yet. Nothing sent.`;
    const amt = `${decimalUsdc(cmd.amountMinor)} USDC`;
    return [
      `Request ready: ${displayUsername(cmd.from)} pays you ${amt}${cmd.note ? ` (${cmd.note})` : ""}.`,
      `Send them this link: ${payPageUrl(ctx.origin, ctx.me, cmd.amountMinor, cmd.note)}`,
      `Or they can send Passround: ${payText(ctx.me, cmd.amountMinor, cmd.note)}`,
    ].join("\n");
  }
  const people = cmd.people.filter((p) => p !== ctx.me);
  if (!people.length) return "Name at least one other person to split with.";
  for (const p of people)
    if (!(await ctx.exists(p))) return `No Passround user ${displayUsername(p)} yet. Nothing sent.`;
  const shares = splitAmount(cmd.totalMinor, people.length + 1);
  const lines = [
    `${decimalUsdc(cmd.totalMinor)} USDC${cmd.note ? ` ${cmd.note}` : ""} split ${people.length + 1} ways (you + ${people.length}).`,
    ...people.map(
      (p, i) =>
        `${displayUsername(p)} pays ${decimalUsdc(shares[i + 1]!)} USDC: ${payPageUrl(ctx.origin, ctx.me!, shares[i + 1]!, cmd.note)}`,
    ),
    `Your share: ${decimalUsdc(shares[0]!)} USDC.`,
  ];
  return lines.join("\n");
}
