// M02: raw/UI unit maths, equal splits and the share-string parser. Vectors: docs/build-pack/08-reference/schemas.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatShares, fromUIAmount, parseShares, splitRaw, toUIAmount, UnitsError } from "../src/index.ts";

const SCHEMAS = join(import.meta.dirname, "..", "..", "..", "docs", "build-pack", "08-reference", "schemas");
const units = JSON.parse(readFileSync(join(SCHEMAS, "ui-units-vectors.json"), "utf8"));
const splits = JSON.parse(readFileSync(join(SCHEMAS, "split-vectors.json"), "utf8"));

describe("toUIAmount / fromUIAmount", () => {
  it.each(units.toUI as { raw: string; m: string; ui: string }[])("toUI($raw, $m) = $ui", ({ raw, m, ui }) => {
    expect(toUIAmount(BigInt(raw), BigInt(m))).toBe(BigInt(ui));
  });
  it.each(units.fromUI as { raw: string; m: string; ui: string }[])("fromUI($ui, $m) = $raw", ({ raw, m, ui }) => {
    expect(fromUIAmount(BigInt(ui), BigInt(m))).toBe(BigInt(raw));
  });
  it("refuses a zero or negative multiplier and negative amounts", () => {
    expect(() => toUIAmount(1n, 0n)).toThrow(UnitsError);
    expect(() => fromUIAmount(1n, 0n)).toThrow(UnitsError);
    expect(() => toUIAmount(-1n, 10n ** 18n)).toThrow(UnitsError);
    expect(() => fromUIAmount(-1n, 10n ** 18n)).toThrow(UnitsError);
  });
});

describe("splitRaw", () => {
  for (const c of splits.cases as {
    totalRaw: string;
    slots: number;
    perSlot?: string;
    pulled?: string;
    remainder?: string;
    error?: string;
  }[]) {
    it(`${c.totalRaw} over ${c.slots} slots`, () => {
      if (c.error) {
        expect(() => splitRaw(BigInt(c.totalRaw), c.slots)).toThrow(c.error);
        return;
      }
      expect(splitRaw(BigInt(c.totalRaw), c.slots)).toEqual({
        perSlot: BigInt(c.perSlot!),
        pulled: BigInt(c.pulled!),
        remainder: BigInt(c.remainder!),
      });
    });
  }
  it("refuses a slot count that is not a whole number", () => {
    expect(() => splitRaw(100n, 2.5)).toThrow("SLOTS_OUT_OF_RANGE");
  });
  it("refuses a per-slot amount above uint96", () => {
    expect(() => splitRaw(1n << 97n, 1)).toThrow("AMOUNT_TOO_LARGE");
  });
});

describe("parseShares", () => {
  it.each([
    ["0.1", 10_000_000n],
    ["1", 100_000_000n],
    ["0.00000001", 1n],
    ["12.5", 1_250_000_000n],
    [" 2 ", 200_000_000n],
  ])("%s -> %s", (text, raw) => {
    expect(parseShares(text)).toBe(raw);
  });
  it.each([
    "1e3",
    "-1",
    "0.000000001",
    "",
    "0",
    "0.00000000",
    "1.",
    ".5",
    "1,5",
    "abc",
    "1 2",
    "+1",
    "Infinity",
    "0x10",
  ])("refuses %j", (text) => {
    expect(() => parseShares(text)).toThrow(UnitsError);
  });
  it("uses the decimals it is given", () => {
    expect(parseShares("1.5", 6)).toBe(1_500_000n);
    expect(() => parseShares("1.1234567", 6)).toThrow(UnitsError);
  });
});

describe("formatShares", () => {
  it.each([
    [10_000_000n, 10n ** 18n, "0.1"],
    [100_000_000n, 8n * 10n ** 18n, "8"],
    [10_000_000n, 1_558_800_000_000_000_000n, "0.15588"],
    [1n, 10n ** 18n, "0.00000001"],
    [0n, 10n ** 18n, "0"],
    [123_456_789_000n, 10n ** 18n, "1234.56789"],
  ])("formatShares(%s, %s) = %s", (raw, m, text) => {
    expect(formatShares(raw, m)).toBe(text);
  });
  it("round-trips with parseShares at multiplier 1", () => {
    for (const t of ["0.1", "1", "0.00000001", "1234.56789"]) expect(formatShares(parseShares(t), 10n ** 18n)).toBe(t);
  });
});
