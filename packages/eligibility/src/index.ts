// Passround eligibility (02-TDD.md section 6). Pure and deterministic: the same inputs always give the same answer.
// Rules are evaluated in a fixed order; final answers ("not eligible, refund now") come before retryable ones.
import { encodeAbiParameters, isHex, keccak256, toBytes, type Address, type Hex } from "viem";

export type EligibilityResult = "ELIGIBLE" | "RETRY" | "INELIGIBLE_FINAL";
export type FinalReason = "DECLINED" | "DECLARED_EXCLUDED_COUNTRY" | "UNDER_18";
export type RetryReason = "SIGNAL_EXCLUDED_COUNTRY" | "SIGNAL_UNKNOWN" | "TOKEN_POLICY_BLOCKS_ADDRESS" | "TOKEN_PAUSED";
export type EligibilityReason = "OK" | FinalReason | RetryReason;

export interface EligibilityInput {
  /** The receiver chose "Send it back". */
  declined: boolean;
  declaredCountry: string;
  declaredAdult: boolean;
  /** Country from the edge (Cloudflare CF-IPCountry); null when missing or unusable. */
  signalCountry: string | null;
  /** The token's transfer policy for the receiver's account; null when the token sets no policy. */
  policyAuthorized: boolean | null;
  /** The token's TRANSFER feature is paused. */
  paused: boolean;
}

export interface EligibilityConfig {
  excluded: readonly string[];
  allowUnknownSignal: boolean;
}

export interface Verdict {
  result: EligibilityResult;
  reason: EligibilityReason;
}

export type EligibilityErrorCode =
  "INVALID_COUNTRY_CODE" | "INVALID_CONFIG" | "INVALID_IDENTITY" | "NOT_A_FINAL_REASON";

export class EligibilityError extends Error {
  constructor(
    readonly code: EligibilityErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "EligibilityError";
  }
}

/** ISO 3166-1 alpha-2 officially assigned codes (249). */
const ISO_3166_ALPHA2 = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
    "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO " +
    "FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE " +
    "JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO " +
    "MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW " +
    "PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM " +
    "TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
  ).split(" "),
);
export const COUNTRY_CODE_COUNT = ISO_3166_ALPHA2.size;

export function isCountryCode(code: string): boolean {
  return ISO_3166_ALPHA2.has(
    String(code ?? "")
      .trim()
      .toUpperCase(),
  );
}

function countryOrThrow(code: string): string {
  const c = String(code ?? "")
    .trim()
    .toUpperCase();
  if (!ISO_3166_ALPHA2.has(c))
    throw new EligibilityError("INVALID_COUNTRY_CODE", `"${String(code)}" is not a country code`);
  return c;
}

/** A country signal from the edge, or null. Cloudflare sends XX for "no country" and T1 for Tor: both are unknown. */
export function normalizeSignalCountry(raw: string | null | undefined): string | null {
  const c = String(raw ?? "")
    .trim()
    .toUpperCase();
  return ISO_3166_ALPHA2.has(c) ? c : null;
}

/** Applies the eligibility rules in the fixed order of 02-TDD.md 6.2. */
export function evaluate(input: EligibilityInput, config: EligibilityConfig): Verdict {
  const excluded = new Set(
    config.excluded.map((c) => {
      if (!isCountryCode(c)) throw new EligibilityError("INVALID_CONFIG", `excluded list has "${c}"`);
      return c.toUpperCase();
    }),
  );
  const declared = countryOrThrow(input.declaredCountry);
  const signal = normalizeSignalCountry(input.signalCountry);

  if (input.declined) return { result: "INELIGIBLE_FINAL", reason: "DECLINED" };
  if (excluded.has(declared)) return { result: "INELIGIBLE_FINAL", reason: "DECLARED_EXCLUDED_COUNTRY" };
  if (input.declaredAdult !== true) return { result: "INELIGIBLE_FINAL", reason: "UNDER_18" };
  if (signal !== null && excluded.has(signal)) return { result: "RETRY", reason: "SIGNAL_EXCLUDED_COUNTRY" };
  if (signal === null && !config.allowUnknownSignal) return { result: "RETRY", reason: "SIGNAL_UNKNOWN" };
  if (input.policyAuthorized === false) return { result: "RETRY", reason: "TOKEN_POLICY_BLOCKS_ADDRESS" };
  if (input.paused) return { result: "RETRY", reason: "TOKEN_PAUSED" };
  return { result: "ELIGIBLE", reason: "OK" };
}

/** `keccak256(abi.encode(bytes4 channel, string platformUserId, bytes32 salt))`. The salt is a server secret. */
export function identityCommitment(channelCode: Hex, platformUserId: string, salt: Hex): Hex {
  if (!isHex(channelCode) || channelCode.length !== 10)
    throw new EligibilityError("INVALID_IDENTITY", "channel code must be bytes4");
  if (!platformUserId) throw new EligibilityError("INVALID_IDENTITY", "platform user id is empty");
  if (!isHex(salt) || salt.length !== 66) throw new EligibilityError("INVALID_IDENTITY", "salt must be 32 bytes");
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes4" }, { type: "string" }, { type: "bytes32" }],
      [channelCode, platformUserId, salt],
    ),
  );
}

const FINAL_REASONS: readonly FinalReason[] = ["DECLINED", "DECLARED_EXCLUDED_COUNTRY", "UNDER_18"];

/** The verdict's `reason` field: keccak256 of a final reason's name. Retryable reasons never refund. */
export function reasonHash(reason: FinalReason): Hex {
  if (!FINAL_REASONS.includes(reason)) throw new EligibilityError("NOT_A_FINAL_REASON", String(reason));
  return keccak256(toBytes(reason));
}

export interface VaultDomain {
  chainId: bigint;
  verifyingContract: Address;
}

export interface ClaimTicket {
  giftId: Hex;
  slot: number;
  recipient: Address;
  identity: Hex;
  validUntil: bigint;
  nonce: Hex;
}

export interface IneligibleVerdict {
  giftId: Hex;
  slot: number;
  identity: Hex;
  reason: Hex;
  issuedAt: bigint;
}

export const TICKET_TYPES = {
  ClaimTicket: [
    { name: "giftId", type: "bytes32" },
    { name: "slot", type: "uint16" },
    { name: "recipient", type: "address" },
    { name: "identity", type: "bytes32" },
    { name: "validUntil", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export const VERDICT_TYPES = {
  IneligibleVerdict: [
    { name: "giftId", type: "bytes32" },
    { name: "slot", type: "uint16" },
    { name: "identity", type: "bytes32" },
    { name: "reason", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

function domainOf(d: VaultDomain) {
  return { name: "Passround", version: "1", chainId: d.chainId, verifyingContract: d.verifyingContract } as const;
}

export function claimTicketTypedData(domain: VaultDomain, ticket: ClaimTicket) {
  return { domain: domainOf(domain), types: TICKET_TYPES, primaryType: "ClaimTicket" as const, message: ticket };
}

export function verdictTypedData(domain: VaultDomain, verdict: IneligibleVerdict) {
  return {
    domain: domainOf(domain),
    types: VERDICT_TYPES,
    primaryType: "IneligibleVerdict" as const,
    message: verdict,
  };
}
