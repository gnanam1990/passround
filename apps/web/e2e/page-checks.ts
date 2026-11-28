// Shared checks for the Passround pages (M07, M07b): axe (no serious violations), no sideways scroll at 360 px, no
// banned phrase, and the risk notice where a transaction can follow.
import { createRequire } from "node:module";
import { expect, type Page } from "@playwright/test";

const require = createRequire(import.meta.url);
const AXE = require.resolve("axe-core/axe.min.js");
export const RISK = "Tokenized stocks give economic exposure to a company's stock.";
const BANNED = [/free money/i, /\binvest\b/i, /\bprofit/i, /own shares/i, /dividends paid to you in cash/i];

export const hours = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();

type Axe = { axe: { run: () => Promise<{ violations: { id: string; impact: string }[] }> } };

export async function checkPage(page: Page, opts: { risk: boolean }) {
  await page.setViewportSize({ width: 360, height: 780 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.addScriptTag({ path: AXE });
  const serious = await page.evaluate(async () => {
    const r = await (window as unknown as Axe).axe.run();
    return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id);
  });
  expect(serious).toEqual([]);
  const text = await page.locator("body").innerText();
  for (const b of BANNED) expect(text).not.toMatch(b);
  if (opts.risk) expect(text).toContain(RISK);
}
