// M02: asset-aware money helpers (integers only).
import { describe, expect, it } from "vitest";
import { DomainError, formatAsset, formatUnits, parseUnits } from "../src/index.ts";

describe("formatUnits / parseUnits / formatAsset", () => {
  it("formats with the decimals it is given", () => {
    expect(formatUnits(25_000_000n, 8)).toBe("0.25");
    expect(formatUnits(100_000_000n, 8)).toBe("1");
    expect(formatUnits(1n, 8)).toBe("0.00000001");
    expect(formatUnits(0n, 8)).toBe("0");
    expect(formatUnits(5n, 0)).toBe("5");
  });
  it("parses exact amounts and refuses the rest", () => {
    expect(parseUnits("0.25", 8)).toBe(25_000_000n);
    expect(parseUnits(" 1 ", 8)).toBe(100_000_000n);
    for (const t of ["0", "-1", "1e3", "0.000000001", "", "1.", ".5", "abc"]) expect(parseUnits(t, 8)).toBeNull();
  });
  it("names the asset", () => {
    expect(formatAsset(15_000_000n, { symbol: "NVDAc", decimals: 8 })).toBe("0.15 NVDAc");
  });
  it("refuses negative money and impossible decimals", () => {
    expect(() => formatUnits(-1n, 8)).toThrow(DomainError);
    expect(() => formatUnits(1n, -1)).toThrow(DomainError);
    expect(() => parseUnits("1", 2.5)).toThrow(DomainError);
  });
});
