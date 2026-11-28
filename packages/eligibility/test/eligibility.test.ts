// M02: eligibility rules (02-TDD.md 6.2), country validation, identity commitments and the EIP-712 typed data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hashTypedData, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import {
  claimTicketTypedData,
  EligibilityError,
  evaluate,
  identityCommitment,
  isCountryCode,
  normalizeSignalCountry,
  reasonHash,
  verdictTypedData,
  type EligibilityInput,
} from "../src/index.ts";

const SCHEMAS = join(import.meta.dirname, "..", "..", "..", "docs", "build-pack", "08-reference", "schemas");
const vectors = JSON.parse(readFileSync(join(SCHEMAS, "eligibility-vectors.json"), "utf8"));
const typed = JSON.parse(readFileSync(join(SCHEMAS, "typed-data-vectors.json"), "utf8"));
const config = {
  excluded: vectors.config.excluded as string[],
  allowUnknownSignal: vectors.config.allowUnknownSignal as boolean,
};

type Row = EligibilityInput & { id: number; result?: string; reason?: string; error?: string };

describe("evaluate: every row of eligibility-vectors.json", () => {
  for (const row of vectors.cases as Row[]) {
    it(`case ${row.id}`, () => {
      if (row.error) {
        expect(() => evaluate(row, config)).toThrow(row.error);
        return;
      }
      expect(evaluate(row, config)).toEqual({ result: row.result, reason: row.reason });
    });
  }
});

describe("evaluate: rule order and inputs", () => {
  const ok: EligibilityInput = {
    declined: false,
    declaredCountry: "ID",
    declaredAdult: true,
    signalCountry: "ID",
    policyAuthorized: true,
    paused: false,
  };
  it("a receiver who declines is refunded as DECLINED even from an excluded country", () => {
    expect(evaluate({ ...ok, declined: true, declaredCountry: "US", declaredAdult: false }, config)).toEqual({
      result: "INELIGIBLE_FINAL",
      reason: "DECLINED",
    });
  });
  it("final answers beat retryable ones (declared country before the signal)", () => {
    expect(evaluate({ ...ok, declaredCountry: "US", signalCountry: null, paused: true }, config).reason).toBe(
      "DECLARED_EXCLUDED_COUNTRY",
    );
  });
  it("an unknown signal is allowed only when the config says so", () => {
    expect(evaluate({ ...ok, signalCountry: null }, { ...config, allowUnknownSignal: true })).toEqual({
      result: "ELIGIBLE",
      reason: "OK",
    });
  });
  it("Cloudflare's XX (no country) and T1 (Tor) signals count as unknown", () => {
    expect(normalizeSignalCountry("XX")).toBeNull();
    expect(normalizeSignalCountry("T1")).toBeNull();
    expect(normalizeSignalCountry(" id ")).toBe("ID");
    expect(normalizeSignalCountry(undefined)).toBeNull();
    expect(evaluate({ ...ok, signalCountry: "T1" }, config).reason).toBe("SIGNAL_UNKNOWN");
  });
  it("refuses a declared country that is not an ISO 3166-1 alpha-2 code", () => {
    for (const c of ["XX", "USA", "1A", "", "U"])
      expect(() => evaluate({ ...ok, declaredCountry: c }, config)).toThrow(EligibilityError);
    expect(isCountryCode("id")).toBe(true);
    expect(isCountryCode("ZZ")).toBe(false);
  });
  it("refuses a config whose excluded list is not valid codes", () => {
    expect(() => evaluate(ok, { ...config, excluded: ["US", "XX"] })).toThrow(EligibilityError);
  });
});

describe("identityCommitment", () => {
  const salt = keccak256(toHex("server salt"));
  it("is deterministic and binds the channel, the user and the salt", () => {
    const a = identityCommitment("0x54473031", "12345", salt);
    expect(identityCommitment("0x54473031", "12345", salt)).toBe(a);
    expect(identityCommitment("0x44433031", "12345", salt)).not.toBe(a);
    expect(identityCommitment("0x54473031", "12346", salt)).not.toBe(a);
    expect(identityCommitment("0x54473031", "12345", keccak256(toHex("other")))).not.toBe(a);
  });
  it("refuses an empty user id and a salt that is not 32 bytes", () => {
    expect(() => identityCommitment("0x54473031", "", salt)).toThrow(EligibilityError);
    expect(() => identityCommitment("0x54473031", "1", "0x1234")).toThrow(EligibilityError);
  });
});

describe("typed data matches the forge-generated vectors", () => {
  const domain = { chainId: BigInt(typed.chainId), verifyingContract: typed.verifyingContract };
  it("ClaimTicket digest", () => {
    const td = claimTicketTypedData(domain, {
      giftId: typed.ticketGiftId,
      slot: typed.ticketSlot,
      recipient: typed.ticketRecipient,
      identity: typed.ticketIdentity,
      validUntil: BigInt(typed.ticketValidUntil),
      nonce: typed.ticketNonce,
    });
    expect(hashTypedData(td)).toBe(typed.ticketDigest);
  });
  it("IneligibleVerdict digest, with the reason hashed from its name", () => {
    expect(reasonHash("DECLARED_EXCLUDED_COUNTRY")).toBe(typed.verdictReason);
    const td = verdictTypedData(domain, {
      giftId: typed.verdictGiftId,
      slot: typed.verdictSlot,
      identity: typed.verdictIdentity,
      reason: reasonHash("DECLARED_EXCLUDED_COUNTRY"),
      issuedAt: BigInt(typed.verdictIssuedAt),
    });
    expect(hashTypedData(td)).toBe(typed.verdictDigest);
  });
  it("only final reasons can be put in a verdict", () => {
    expect(() => reasonHash("SIGNAL_UNKNOWN" as never)).toThrow(EligibilityError);
  });
});

describe("country list", () => {
  it("has all 249 ISO 3166-1 alpha-2 assigned codes", async () => {
    const { COUNTRY_CODE_COUNT } = await import("../src/index.ts");
    expect(COUNTRY_CODE_COUNT).toBe(249);
  });
});
