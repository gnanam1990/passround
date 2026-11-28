// M01: the product constants, and the rule that TypeScript and Solidity agree on every numeric one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as C from "../src/constants.ts";

const SOL = readFileSync(join(import.meta.dirname, "..", "..", "..", "contracts", "src", "PassroundTypes.sol"), "utf8");

/** Reads `<type> internal constant NAME = <value>;` from PassroundTypes.sol (numbers, `1 hours`-style units, hex). */
function solidityConstant(name: string): bigint {
  const m = new RegExp(`internal constant ${name}\\s*=\\s*([^;]+);`).exec(SOL);
  if (!m) throw new Error(`${name} is not in PassroundTypes.sol`);
  const units: Record<string, bigint> = { seconds: 1n, minutes: 60n, hours: 3600n, days: 86_400n };
  const expr = m[1]!.trim().replaceAll("_", "");
  const unit = /^(\d+)\s+(seconds|minutes|hours|days)$/.exec(expr);
  if (unit) return BigInt(unit[1]!) * units[unit[2]!]!;
  const pow = /^(\d+)e(\d+)$/.exec(expr);
  if (pow) return BigInt(pow[1]!) * 10n ** BigInt(pow[2]!);
  return BigInt(expr);
}

const MIRRORED = [
  "BASE_MAINNET_CHAIN_ID",
  "BASE_SEPOLIA_CHAIN_ID",
  "STOCK_DECIMALS",
  "WAD",
  "MIN_SLOTS",
  "MAX_SLOTS",
  "MIN_WINDOW_SECONDS",
  "MAX_WINDOW_SECONDS",
  "TICKET_LIFETIME_SECONDS",
  "CAP_RAISE_DELAY_SECONDS",
  "SIGNER_CHANGE_DELAY_SECONDS",
  "MESSAGE_MAX_LENGTH",
] as const;

describe("product constants", () => {
  it("have the values the build pack sets", () => {
    expect(C.BASE_MAINNET_CHAIN_ID).toBe(8453n);
    expect(C.BASE_SEPOLIA_CHAIN_ID).toBe(84532n);
    expect(C.STOCK_DECIMALS).toBe(8n);
    expect(C.WAD).toBe(10n ** 18n);
    expect([C.MIN_SLOTS, C.MAX_SLOTS]).toEqual([1n, 50n]);
    expect(C.MIN_WINDOW_SECONDS).toBe(3_600n);
    expect(C.MAX_WINDOW_SECONDS).toBe(30n * 86_400n);
    expect(C.DEFAULT_EXPIRY_SECONDS).toBe(7n * 86_400n);
    expect(C.MESSAGE_MAX_LENGTH).toBe(140n);
    expect(C.TICKET_LIFETIME_SECONDS).toBe(600n);
    expect(C.CAP_RAISE_DELAY_SECONDS).toBe(2n * 86_400n);
    expect(C.SIGNER_CHANGE_DELAY_SECONDS).toBe(2n * 86_400n);
    expect(C.DEFAULT_EXCLUDED_COUNTRIES).toEqual(["US", "GB", "CU", "IR", "KP", "SY"]);
    expect(C.STOCKS_API_BASE).toBe("https://api.coinbase.com/v1/tokenized-stocks");
  });

  it("keep the default expiry inside the allowed window", () => {
    expect(C.DEFAULT_EXPIRY_SECONDS).toBeGreaterThanOrEqual(C.MIN_WINDOW_SECONDS);
    expect(C.DEFAULT_EXPIRY_SECONDS).toBeLessThanOrEqual(C.MAX_WINDOW_SECONDS);
  });

  it.each(MIRRORED)("%s is the same in PassroundTypes.sol", (name) => {
    expect(solidityConstant(name)).toBe(C[name]);
  });

  it("B20 addresses and policy scopes match the Base docs and PassroundTypes.sol", () => {
    expect(C.POLICY_REGISTRY).toBe("0x8453000000000000000000000000000000000002");
    expect(C.B20_FACTORY).toBe("0xB20f000000000000000000000000000000000000");
    expect(C.TRANSFER_EXECUTOR_POLICY).toBe("0x10be5173aff2a44e748bd9acd8b19fe34689581398a9db7ba2fb671e786ff7d8");
    for (const name of ["TRANSFER_SENDER_POLICY", "TRANSFER_RECEIVER_POLICY", "TRANSFER_EXECUTOR_POLICY"] as const)
      expect(`0x${solidityConstant(name).toString(16).padStart(64, "0")}`).toBe(C[name]);
  });
});
