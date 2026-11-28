// Gift settings (02-TDD.md 10). Gifts are on when GIFT_VAULT_ADDRESS is set. Secrets are read by reference or as
// hex and are never echoed in a problem message.
import { createHmac } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { DEFAULT_EXCLUDED_COUNTRIES } from "@passround/stocks";
import { isCountryCode } from "@passround/eligibility";

export interface GiftConfig {
  vault: Address;
  assets: { symbol: string; address: Address }[];
  startBlock: bigint;
  complianceKey: Hex;
  identitySalt: Hex;
  challengeKey: Hex;
  /** Signs the chat adapters' claim principals (derived from the identity salt). */
  principalKey: Hex;
  internalToken: string;
  excludedCountries: string[];
  allowUnknownSignal: boolean;
  countrySignal: "cloudflare" | "none";
  edgeSecret: string | null;
  publicBaseUrl: string;
}

export interface GiftConfigContext {
  remote: boolean;
  /** Resolves a key reference (env:NAME or file:/path) to a 32-byte hex key; throws on a bad reference. */
  resolveKeyRef(ref: string): Hex;
  /** Keys that must differ from the compliance signer (relayer, binding signer). */
  otherKeys: Hex[];
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

export function loadGiftConfig(env: NodeJS.ProcessEnv, ctx: GiftConfigContext, problems: string[]): GiftConfig | null {
  const vaultRaw = env.GIFT_VAULT_ADDRESS?.trim();
  if (!vaultRaw) return null;
  let vault: Address = "0x0000000000000000000000000000000000000000";
  try {
    vault = getAddress(vaultRaw);
  } catch {
    problems.push("GIFT_VAULT_ADDRESS is not an address");
  }

  const assets: { symbol: string; address: Address }[] = [];
  for (const part of (env.GIFT_ASSETS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [symbol, address] = part.split(":");
    try {
      if (!symbol || !/^[A-Za-z0-9.]{1,16}$/.test(symbol) || !address) throw new Error("bad");
      assets.push({ symbol, address: getAddress(address) });
    } catch {
      problems.push("GIFT_ASSETS must be SYMBOL:0xaddress pairs separated by commas");
    }
  }
  if (assets.length === 0) problems.push("GIFT_ASSETS needs at least one SYMBOL:0xaddress");

  const startRaw = env.GIFT_VAULT_START_BLOCK?.trim() || "0";
  if (!/^\d+$/.test(startRaw)) problems.push("GIFT_VAULT_START_BLOCK must be a block number");

  let complianceKey = "0x" as Hex;
  const ref = env.COMPLIANCE_SIGNER_KEY_REF?.trim();
  if (!ref) problems.push("COMPLIANCE_SIGNER_KEY_REF is required for gifts");
  else {
    try {
      complianceKey = ctx.resolveKeyRef(ref);
      if (ctx.otherKeys.some((k) => k.toLowerCase() === complianceKey.toLowerCase()))
        problems.push("the compliance signer must be its own key (not the relayer or binding signer)");
    } catch (e) {
      problems.push(`COMPLIANCE_SIGNER_KEY_REF: ${(e as Error).message}`);
    }
  }

  const salt = env.IDENTITY_SALT?.trim() ?? "";
  if (!HEX32.test(salt)) problems.push("IDENTITY_SALT must be 32 random bytes as 0x-prefixed hex");

  const internalToken = env.GIFT_INTERNAL_TOKEN?.trim() ?? "";
  if (internalToken.length < 32) problems.push("GIFT_INTERNAL_TOKEN must be at least 32 characters");

  const excludedCountries = (env.EXCLUDED_COUNTRIES?.trim() || DEFAULT_EXCLUDED_COUNTRIES.join(","))
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  if (excludedCountries.some((c) => !isCountryCode(c)))
    problems.push("EXCLUDED_COUNTRIES must be ISO 3166-1 alpha-2 codes separated by commas");

  const unknown = (env.ALLOW_UNKNOWN_SIGNAL ?? "false").trim();
  if (unknown !== "true" && unknown !== "false") problems.push("ALLOW_UNKNOWN_SIGNAL must be true or false");

  const signal = (env.COUNTRY_SIGNAL_SOURCE?.trim() || (ctx.remote ? "cloudflare" : "none")) as "cloudflare" | "none";
  if (signal !== "cloudflare" && signal !== "none") problems.push("COUNTRY_SIGNAL_SOURCE must be cloudflare or none");

  const edgeSecret = env.EDGE_SHARED_SECRET?.trim() || null;
  if (signal === "cloudflare" && (!edgeSecret || edgeSecret.length < 32))
    problems.push("EDGE_SHARED_SECRET (32+ characters) is required with COUNTRY_SIGNAL_SOURCE=cloudflare");

  const publicBaseUrl = (env.PUBLIC_BASE_URL?.trim() ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+/.test(publicBaseUrl)) problems.push("PUBLIC_BASE_URL must be the app's base URL");
  else if (ctx.remote && !publicBaseUrl.startsWith("https://")) problems.push("PUBLIC_BASE_URL must be https on Base");

  return {
    vault,
    assets,
    startBlock: /^\d+$/.test(startRaw) ? BigInt(startRaw) : 0n,
    complianceKey,
    identitySalt: salt as Hex,
    // The claim-challenge MAC key is derived from the identity salt, so there is one gift secret to manage.
    challengeKey: HEX32.test(salt)
      ? (`0x${createHmac("sha256", Buffer.from(salt.slice(2), "hex"))
          .update("claim-challenge")
          .digest("hex")}` as Hex)
      : ("0x" as Hex),
    principalKey: HEX32.test(salt)
      ? (`0x${createHmac("sha256", Buffer.from(salt.slice(2), "hex"))
          .update("claim-principal")
          .digest("hex")}` as Hex)
      : ("0x" as Hex),
    internalToken,
    excludedCountries,
    allowUnknownSignal: unknown === "true",
    countrySignal: signal,
    edgeSecret,
    publicBaseUrl,
  };
}
