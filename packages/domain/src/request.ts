// Strict validation of an untrusted channel payment request (FR-01, T-002, NFR-09).
// Unknown fields are rejected, nothing is guessed, and failures are explicit.
import { ALIAS_PREFIXES_RE, DomainError, type AliasPrefix } from "./codes.ts";
import { parseAmountMinor } from "./money.ts";

export interface PaymentRequestPayload {
  recipientAlias: string;
  amountMinor: string;
  asset: string;
  purpose: string;
  modePreference: "AUTO" | "DIRECT" | "CLAIM";
  expiresAt: string;
}

export interface ValidatedPaymentRequest {
  recipientAlias: string;
  aliasScope: AliasPrefix;
  amountMinor: bigint;
  asset: "USDC";
  purpose: string;
  modePreference: "AUTO" | "DIRECT" | "CLAIM";
  expiresAtUnix: bigint;
}

export type RequestIssueCode =
  | "MISSING"
  | "UNKNOWN_FIELD"
  | "WRONG_TYPE"
  | "UNSAFE_AMOUNT"
  | "UNSUPPORTED_ASSET"
  | "AMBIGUOUS_RECIPIENT"
  /** DR-0012: an `@name.arc` username nobody has claimed. */
  | "UNKNOWN_USERNAME"
  | "EXPIRED"
  | "EXPIRY_TOO_FAR"
  | "INVALID_FORMAT";

export interface RequestIssue {
  field: string;
  code: RequestIssueCode;
}

export type RequestValidation =
  | { ok: true; value: ValidatedPaymentRequest }
  | { ok: false; kind: "INCOMPLETE" | "UNSUPPORTED" | "INVALID"; issues: RequestIssue[] };

const FIELDS = ["recipientAlias", "amountMinor", "asset", "purpose", "modePreference", "expiresAt"] as const;
const ALIAS = new RegExp(`^(${ALIAS_PREFIXES_RE}):([A-Za-z0-9_.@:+-]{1,128})$`);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const MIN_EXPIRY_SECONDS = 60n;
export const MAX_EXPIRY_SECONDS = 7n * 24n * 3600n;

export function validatePaymentRequest(input: unknown, nowUnix: bigint): RequestValidation {
  const issues: RequestIssue[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, kind: "INVALID", issues: [{ field: "$", code: "WRONG_TYPE" }] };
  }
  const obj = input as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!(FIELDS as readonly string[]).includes(k)) issues.push({ field: k, code: "UNKNOWN_FIELD" });
  }
  for (const f of FIELDS) {
    if (obj[f] === undefined || obj[f] === null || obj[f] === "") issues.push({ field: f, code: "MISSING" });
  }
  if (issues.some((i) => i.code === "MISSING")) return { ok: false, kind: "INCOMPLETE", issues };
  if (issues.length) return { ok: false, kind: "INVALID", issues };

  const strings = FIELDS.filter((f) => typeof obj[f] !== "string");
  if (strings.length)
    return { ok: false, kind: "INVALID", issues: strings.map((f) => ({ field: f, code: "WRONG_TYPE" })) };
  const p = obj as unknown as PaymentRequestPayload;

  let amount = 0n;
  try {
    amount = parseAmountMinor(p.amountMinor);
  } catch {
    issues.push({ field: "amountMinor", code: "UNSAFE_AMOUNT" });
  }
  if (p.asset !== "USDC")
    return { ok: false, kind: "UNSUPPORTED", issues: [{ field: "asset", code: "UNSUPPORTED_ASSET" }] };

  const alias = ALIAS.exec(p.recipientAlias);
  if (!alias) issues.push({ field: "recipientAlias", code: "AMBIGUOUS_RECIPIENT" });

  if (!["AUTO", "DIRECT", "CLAIM"].includes(p.modePreference)) {
    issues.push({ field: "modePreference", code: "INVALID_FORMAT" });
  }
  if (p.purpose.length > 140 || [...p.purpose].some((ch) => ch.charCodeAt(0) < 0x20))
    issues.push({ field: "purpose", code: "INVALID_FORMAT" });

  let expiresAtUnix = 0n;
  if (!ISO_UTC.test(p.expiresAt) || Number.isNaN(Date.parse(p.expiresAt))) {
    issues.push({ field: "expiresAt", code: "INVALID_FORMAT" });
  } else {
    expiresAtUnix = BigInt(Date.parse(p.expiresAt) / 1000);
    if (expiresAtUnix < nowUnix + MIN_EXPIRY_SECONDS) issues.push({ field: "expiresAt", code: "EXPIRED" });
    else if (expiresAtUnix > nowUnix + MAX_EXPIRY_SECONDS) issues.push({ field: "expiresAt", code: "EXPIRY_TOO_FAR" });
  }
  if (issues.length) return { ok: false, kind: "INVALID", issues };
  return {
    ok: true,
    value: {
      recipientAlias: p.recipientAlias,
      aliasScope: alias![1] as AliasPrefix,
      amountMinor: amount,
      asset: "USDC",
      purpose: p.purpose,
      modePreference: p.modePreference,
      expiresAtUnix,
    },
  };
}

export function assertValid(v: RequestValidation): ValidatedPaymentRequest {
  if (!v.ok)
    throw new DomainError(v.kind === "INCOMPLETE" ? "INCOMPLETE_REQUEST" : "INVALID_REQUEST", v.kind, {
      issues: v.issues,
    });
  return v.value;
}
