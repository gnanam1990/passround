// Integer minor-unit money (NFR-01). Values are bigint; strings are canonical decimal integers.
import { DomainError } from "./codes.ts";

export const UINT96_MAX = (1n << 96n) - 1n;

/** Parses a canonical decimal minor-unit string. Rejects floats, signs, exponents, leading zeros and > uint96. */
export function parseAmountMinor(value: unknown): bigint {
  if (typeof value !== "string") {
    throw new DomainError("INVALID_REQUEST", "amountMinor must be a decimal string of integer minor units", {
      field: "amountMinor",
    });
  }
  if (!/^[1-9][0-9]{0,28}$/.test(value)) {
    throw new DomainError(
      "INVALID_REQUEST",
      "amountMinor must be a positive integer without sign, decimals or leading zeros",
      {
        field: "amountMinor",
      },
    );
  }
  const amount = BigInt(value);
  if (amount > UINT96_MAX) {
    throw new DomainError("INVALID_REQUEST", "amountMinor exceeds the uint96 contract range", { field: "amountMinor" });
  }
  return amount;
}

export function formatAmountMinor(amount: bigint): string {
  if (amount < 0n) throw new DomainError("INVALID_REQUEST", "negative money is not representable");
  return amount.toString(10);
}

/** USDC has 6 decimals; renders an exact human string without floating point. */
export function formatUnits(amount: bigint, decimals = 6): string {
  const s = amount.toString(10).padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
