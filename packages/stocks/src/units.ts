// Raw and UI units for B20 stock tokens (02-TDD.md section 4). Integers only: raw units have 8 decimals and the UI
// multiplier is a WAD. The vault stores and pays raw units; UI amounts are for display and input only.
import { MAX_SLOTS, MIN_SLOTS, STOCK_DECIMALS, WAD } from "./constants.ts";

export const UINT96_MAX = (1n << 96n) - 1n;

export type UnitsErrorCode =
  "NEGATIVE_AMOUNT" | "BAD_MULTIPLIER" | "SLOTS_OUT_OF_RANGE" | "PER_SLOT_ZERO" | "AMOUNT_TOO_LARGE" | "INVALID_SHARES";

export class UnitsError extends Error {
  constructor(
    readonly code: UnitsErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "UnitsError";
  }
}

function checkInputs(amount: bigint, multiplier: bigint): void {
  if (amount < 0n) throw new UnitsError("NEGATIVE_AMOUNT");
  if (multiplier <= 0n) throw new UnitsError("BAD_MULTIPLIER");
}

/** `floor(raw * m / 1e18)`: what a raw amount shows as at multiplier `m`. */
export function toUIAmount(raw: bigint, multiplier: bigint): bigint {
  checkInputs(raw, multiplier);
  return (raw * multiplier) / WAD;
}

/** `floor(ui * 1e18 / m)`: the raw amount for a UI amount at multiplier `m`. */
export function fromUIAmount(ui: bigint, multiplier: bigint): bigint {
  checkInputs(ui, multiplier);
  return (ui * WAD) / multiplier;
}

export interface Split {
  perSlot: bigint;
  pulled: bigint;
  remainder: bigint;
}

/** Equal slots: `perSlot = floor(total / slots)`; only `perSlot × slots` is pulled; the remainder stays with the sender. */
export function splitRaw(totalRaw: bigint, slots: number): Split {
  if (totalRaw < 0n) throw new UnitsError("NEGATIVE_AMOUNT");
  if (!Number.isInteger(slots) || BigInt(slots) < MIN_SLOTS || BigInt(slots) > MAX_SLOTS)
    throw new UnitsError("SLOTS_OUT_OF_RANGE", `slots must be ${MIN_SLOTS} to ${MAX_SLOTS}`);
  const n = BigInt(slots);
  const perSlot = totalRaw / n;
  if (perSlot === 0n) throw new UnitsError("PER_SLOT_ZERO", "each slot would get nothing");
  if (perSlot > UINT96_MAX) throw new UnitsError("AMOUNT_TOO_LARGE");
  const pulled = perSlot * n;
  return { perSlot, pulled, remainder: totalRaw - pulled };
}

/**
 * Parses a share count typed by a person ("0.1", "12.5") into integer units with `decimals` places.
 * Refuses signs, exponents, separators, empty input, zero and more places than `decimals`.
 */
export function parseShares(text: string, decimals: number = Number(STOCK_DECIMALS)): bigint {
  const t = String(text ?? "").trim();
  const m = /^(\d{1,20})(?:\.(\d+))?$/.exec(t);
  if (!m) throw new UnitsError("INVALID_SHARES", "use digits and at most one dot, like 0.1");
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new UnitsError("INVALID_SHARES", `at most ${decimals} decimal places`);
  const value = BigInt(`${m[1]}${frac.padEnd(decimals, "0")}`);
  if (value === 0n) throw new UnitsError("INVALID_SHARES", "the amount must be more than zero");
  return value;
}

/** Exact decimal text of an integer amount with `decimals` places, trailing zeros trimmed. */
export function formatUnits(amount: bigint, decimals: number): string {
  if (amount < 0n) throw new UnitsError("NEGATIVE_AMOUNT");
  const s = amount.toString(10).padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** The share count a raw amount shows as at multiplier `m` (UI units, 8 decimals), for display. */
export function formatShares(raw: bigint, multiplier: bigint, decimals: number = Number(STOCK_DECIMALS)): string {
  return formatUnits(toUIAmount(raw, multiplier), decimals);
}
