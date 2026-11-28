// Frozen V1 codes (TDD.md section 4, CONTRACT-SPEC.md). Display strings are projections only.
import type { Hex } from "viem";

export const SCHEMA_VERSION = 1 as const;

export const CHANNEL_CODES = {
  TELEGRAM: "0x54473031", // ASCII "TG01"
  IMESSAGE: "0x494d3031", // ASCII "IM01"
  // DR-0009
  WHATSAPP: "0x57413031", // ASCII "WA01"
  DISCORD: "0x44433031", // ASCII "DC01"
  SLACK: "0x534c3031", // ASCII "SL01"
  SMS: "0x534d3031", // ASCII "SM01"
  // DR-0011
  MESSENGER: "0x46423031", // ASCII "FB01"
  INSTAGRAM: "0x49473031", // ASCII "IG01"
  // DR-0018
  REDDIT: "0x52443031", // ASCII "RD01"
  X: "0x58433031", // ASCII "XC01"
  // DR-0024: payments started on the /me web dashboard
  WEB: "0x57423031", // ASCII "WB01"
  // DR-0053: more webhook chat apps
  GOOGLE_CHAT: "0x47433031", // ASCII "GC01"
  TEAMS: "0x4d543031", // ASCII "MT01"
  LINE: "0x4c4e3031", // ASCII "LN01"
  VIBER: "0x56423031", // ASCII "VB01"
  WECHAT: "0x57433031", // ASCII "WC01"
  RCS: "0x52433031", // ASCII "RC01"
  // DR-0054: XMTP through the owner's bridge
  XMTP: "0x584d3031", // ASCII "XM01"
} as const satisfies Record<string, Hex>;

export type Channel = keyof typeof CHANNEL_CODES;
export type ChannelCode = (typeof CHANNEL_CODES)[Channel];
export const CHANNELS = Object.keys(CHANNEL_CODES) as Channel[];

/** Platform-scoped alias prefix of each channel (`tg:@name`, `wa:id:...`). */
export const ALIAS_PREFIX = {
  TELEGRAM: "tg",
  IMESSAGE: "im",
  WHATSAPP: "wa",
  DISCORD: "dc",
  SLACK: "sl",
  SMS: "sm",
  MESSENGER: "fb",
  INSTAGRAM: "ig",
  REDDIT: "rd",
  X: "xc",
  WEB: "wb",
  GOOGLE_CHAT: "gc",
  TEAMS: "mt",
  LINE: "ln",
  VIBER: "vb",
  WECHAT: "wc",
  RCS: "rc",
  XMTP: "xm",
} as const satisfies Record<Channel, string>;
export type AliasPrefix = (typeof ALIAS_PREFIX)[Channel];
/** Every alias prefix as a regular-expression alternation (`tg|im|…`), for patterns that accept any channel. */
export const ALIAS_PREFIXES_RE = Object.values(ALIAS_PREFIX).join("|");

export function isChannel(x: unknown): x is Channel {
  return typeof x === "string" && Object.hasOwn(CHANNEL_CODES, x);
}

/**
 * Channel codes the V1 ClaimVault accepts (PassroundTypes.isSupportedChannel). This is the default whenever a
 * deployment does not say otherwise. Any other channel may only build TRANSFER operations (mode 3, DR-0007),
 * which never reach the vault (DR-0009).
 */
export const VAULT_CHANNEL_CODES: readonly string[] = [CHANNEL_CODES.TELEGRAM, CHANNEL_CODES.IMESSAGE];

/**
 * Channel codes ClaimVaultV2 accepts (PassroundTypes.isSupportedChannelV2, DR-0010). A frozen list, not "every
 * channel": Messenger and Instagram (DR-0011) are newer than V2 and are refused by it.
 */
export const VAULT_V2_CHANNEL_CODES: readonly string[] = [
  CHANNEL_CODES.TELEGRAM,
  CHANNEL_CODES.IMESSAGE,
  CHANNEL_CODES.WHATSAPP,
  CHANNEL_CODES.DISCORD,
  CHANNEL_CODES.SLACK,
  CHANNEL_CODES.SMS,
];

/** Which channel codes the configured vault accepts. Omitted means the V1 set. */
export interface VaultChannelOptions {
  vaultChannelCodes?: readonly string[];
}

/** RESERVE (2): funds held for a recipient identity with no wallet yet; only the sender releases (DR-0003). */
// TRANSFER (DR-0007): a plain USDC transfer to a raw address the sender typed; no vault, no binding.
export const MODES = { DIRECT: 0, CLAIM: 1, RESERVE: 2, TRANSFER: 3 } as const;
export type Mode = keyof typeof MODES;
export type ModeCode = (typeof MODES)[Mode];

export function channelCodeOf(channel: string): ChannelCode {
  if (isChannel(channel)) return CHANNEL_CODES[channel];
  throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", `unsupported channel ${JSON.stringify(channel)}`);
}

export function channelOfCode(code: string): Channel {
  const lower = code.toLowerCase();
  const ch = CHANNELS.find((c) => CHANNEL_CODES[c] === lower);
  if (ch) return ch;
  throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", `unknown channel code ${code}`);
}

export function modeCode(mode: unknown): ModeCode {
  if (mode === 0 || mode === 1 || mode === 2 || mode === 3) return mode;
  throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", `unsupported mode code ${String(mode)}`);
}

export type ErrorCode =
  | "DUPLICATE_EVENT"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_SNAPSHOT_STALE"
  | "POLICY_DENIED"
  | "MAPPING_UNVERIFIED"
  | "AMBIGUOUS_EXTERNAL_STATE"
  | "CHAIN_EVIDENCE_MISMATCH"
  | "REFUND_NOT_ELIGIBLE"
  | "UNSUPPORTED_CHANNEL_ACTION"
  | "INCOMPLETE_REQUEST"
  | "INVALID_REQUEST"
  | "ILLEGAL_TRANSITION"
  | "VERSION_CONFLICT"
  | "NOT_FOUND";

export class DomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DomainError";
  }
}
