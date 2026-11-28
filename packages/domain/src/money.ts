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

/** The asset a deployment moves: its symbol and decimals (stock tokens have 8). */
export interface AssetUnits {
  symbol: string;
  decimals: number;
}

function checkDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36)
    throw new DomainError("INVALID_REQUEST", "decimals must be a whole number from 0 to 36");
}

/** Exact decimal text of an integer amount with `decimals` places (no floating point; trailing zeros trimmed). */
export function formatUnits(amount: bigint, decimals: number): string {
  checkDecimals(decimals);
  if (amount < 0n) throw new DomainError("INVALID_REQUEST", "negative money is not representable");
  const s = amount.toString(10).padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** "12.5" with the asset's decimals -> integer units; refuses signs, exponents, zero and extra places. */
export function parseUnits(text: string, decimals: number): bigint | null {
  checkDecimals(decimals);
  const m = /^(\d{1,20})(?:\.(\d+))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  const units = BigInt(`${m[1]}${frac.padEnd(decimals, "0")}`);
  return units > 0n ? units : null;
}

/** "0.25 NVDAc": an amount with the asset's symbol, for display. */
export function formatAsset(amount: bigint, asset: AssetUnits): string {
  return `${formatUnits(amount, asset.decimals)} ${asset.symbol}`;
}
