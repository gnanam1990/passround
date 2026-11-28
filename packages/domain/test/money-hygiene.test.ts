// M02 Definition of Done as tests: no floating point in the stock and eligibility packages, and no USDC or
// 6-decimal assumptions left in the domain's money code.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const srcFiles = (pkg: string) =>
  readdirSync(join(ROOT, "packages", pkg, "src"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({
      name: `packages/${pkg}/src/${f}`,
      text: readFileSync(join(ROOT, "packages", pkg, "src", f), "utf8"),
    }));

/** Source with comments and string literals blanked, so only code is checked. */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
}

describe("no floating point in packages/stocks and packages/eligibility", () => {
  const files = [...srcFiles("stocks"), ...srcFiles("eligibility")];
  it("has source files to check", () => expect(files.length).toBeGreaterThan(2));
  it.each(files.map((f) => [f.name, f.text]))("%s", (_name, text) => {
    const code = codeOnly(text);
    expect(code).not.toMatch(/\bparseFloat\b|\.toFixed\(|\bMath\.(round|floor|ceil|pow|trunc)\b|\bNumber\.EPSILON\b/);
    expect(code).not.toMatch(/(?<![\w.])\d+\.\d+(?![\w.])/); // a floating-point literal such as 1.5
  });
  it("the checker itself catches a float", () => {
    expect(codeOnly("const x = 1.5; // 2.5")).toMatch(/(?<![\w.])\d+\.\d+(?![\w.])/);
    expect(codeOnly('const s = "1.5";')).not.toMatch(/(?<![\w.])\d+\.\d+(?![\w.])/);
  });
});

describe("domain money code is asset-aware", () => {
  const money = readFileSync(join(ROOT, "packages", "domain", "src", "money.ts"), "utf8");
  it("mentions no USDC and assumes no 6 decimals", () => {
    expect(money).not.toMatch(/usdc/i);
    expect(codeOnly(money)).not.toMatch(/\bdecimals\s*=\s*6\b|padStart\(7|slice\(-6\)|\b1_?000_?000n\b/);
  });
  it("no domain source exports a USDC-specific helper", () => {
    for (const f of srcFiles("domain")) expect(f.text, f.name).not.toMatch(/export function \w*usdc\w*/i);
  });
});
