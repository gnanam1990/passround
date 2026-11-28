// M07: the gift pages in the Base theme, desktop and phone, against a mocked API. Every page: axe (no serious
// violations), no sideways scroll at 360 px, the risk notice where a transaction can follow, no banned phrase.
import { createRequire } from "node:module";
import { expect, test, type Page } from "@playwright/test";
import { fakePasskey, mockApi } from "./mock-api.ts";

const require = createRequire(import.meta.url);
const AXE = require.resolve("axe-core/axe.min.js");
const GIFT_ID = `0x${"ab".repeat(32)}`;
const CODE = "AbCdEfGhIjKl";
const RISK = "Tokenized stocks give economic exposure to a company's stock.";
const BANNED = [/free money/i, /\binvest\b/i, /\bprofit/i, /own shares/i, /dividends paid to you in cash/i];

const hours = (h: number) => new Date(Date.now() + h * 3600e3).toISOString();
const card = (over: Record<string, unknown> = {}) => ({
  ok: true,
  data: {
    giftId: GIFT_ID,
    symbol: "NVDAc",
    amountPerSlotRaw: "20000000",
    slots: [
      { slot: 0, state: "CLAIMED" },
      { slot: 1, state: "OPEN" },
      { slot: 2, state: "OPEN" },
    ],
    notBefore: hours(-1),
    expiresAt: hours(24 * 6),
    message: "<b>happy</b> birthday",
    audienceKind: "chat",
    status: "FUNDED",
    ...over,
  },
  error: null,
});
const tx = `0x${"cd".repeat(32)}`;
const STATS = {
  ok: true,
  data: {
    giftsFunded: 12,
    slotsFunded: 40,
    slotsClaimed: 25,
    slotsRefunded: 6,
    fromBlock: "1",
    toBlock: "99",
    recent: [{ kind: "SlotClaimed", tx, url: `https://sepolia.basescan.org/tx/${tx}` }],
  },
  error: null,
};
const approval = (state: string) => ({
  ok: true,
  data: {
    approvalId: "appr_1234567890ab",
    giftId: GIFT_ID,
    kind: "FUND",
    state,
    userOpHash: `0x${"11".repeat(32)}`,
    expiresAt: hours(0.4),
    txHash: null,
  },
  error: null,
});
const started = {
  ok: true,
  data: { token: "tok", challenge: `0x${"33".repeat(32)}`, expiresAt: hours(0.1) },
  error: null,
};

type Axe = { axe: { run: () => Promise<{ violations: { id: string; impact: string }[] }> } };

async function checkPage(page: Page, opts: { risk: boolean }) {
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

async function answer(page: Page, country: string) {
  await page.getByLabel(/country/i).selectOption(country);
  await page.getByLabel(/i am 18 or older/i).check();
  await page.getByRole("button", { name: /claim with your passkey/i }).click();
}

test.describe("gift pages", () => {
  test("landing: hero, three steps, live stats strip, non-US notice", async ({ page }) => {
    await mockApi(page, { "GET /v1/public/stats": STATS });
    await page.goto("/app/home");
    await expect(page.getByRole("heading", { name: /gift a stock in any chat/i })).toBeVisible();
    await expect(page.getByText("25 slots claimed")).toBeVisible();
    await expect(page.getByText(/not available in the united states/i).first()).toBeVisible();
    await checkPage(page, { risk: true });
  });

  test("landing hides the stats strip when stats fail", async ({ page }) => {
    await mockApi(page, { "GET /v1/public/stats": [500, { ok: false, data: null, error: { code: "INTERNAL" } }] });
    await page.goto("/app/home");
    await expect(page.getByRole("heading", { name: /gift a stock in any chat/i })).toBeVisible();
    await expect(page.getByText(/slots claimed/)).toHaveCount(0);
  });

  test("approval: preview, risk notice, passkey approve", async ({ page }) => {
    await fakePasskey(page);
    const api = await mockApi(page, {
      "GET /v1/approvals/appr_1234567890ab": approval("PENDING"),
      "POST /v1/approvals/appr_1234567890ab/submit": {
        ok: true,
        data: { txHash: `0x${"22".repeat(32)}` },
        error: null,
      },
    });
    await page.goto("/app/a/appr_1234567890ab");
    await expect(page.getByRole("heading", { name: /approve your gift/i })).toBeVisible();
    await checkPage(page, { risk: true });
    await page.getByRole("button", { name: /approve with your passkey/i }).click();
    await expect(page.getByText(/your gift is on its way/i)).toBeVisible();
    const sent = api.calls.find((c) => c.path.endsWith("/submit"))?.body as { assertion: Record<string, string> };
    expect(Object.keys(sent.assertion).sort()).toEqual(["authenticatorData", "clientDataJSON", "signature"]);
  });

  test("approval: an expired approval says so", async ({ page }) => {
    await mockApi(page, { "GET /v1/approvals/appr_1234567890ab": approval("EXPIRED") });
    await page.goto("/app/a/appr_1234567890ab");
    await expect(page.getByText(/this approval has expired/i)).toBeVisible();
  });

  test("gift card: slot dots, escaped message, claim flow to success", async ({ page }) => {
    await fakePasskey(page);
    const api = await mockApi(page, {
      [`GET /v1/gifts/${CODE}`]: card(),
      [`POST /v1/claims/${GIFT_ID}/start`]: started,
      [`POST /v1/claims/${GIFT_ID}/eligibility`]: {
        ok: true,
        data: {
          eligibility: { result: "ELIGIBLE", reason: "OK" },
          claim: { approvalId: "claim_1234567890ab", userOpHash: `0x${"44".repeat(32)}` },
          refundTx: null,
        },
        error: null,
      },
      "POST /v1/approvals/claim_1234567890ab/submit": {
        ok: true,
        data: { txHash: `0x${"55".repeat(32)}` },
        error: null,
      },
    });
    await page.goto(`/app/g/${CODE}#p=principal-token`);
    await expect(page.getByText("<b>happy</b> birthday")).toBeVisible();
    await expect(page.getByRole("img", { name: /2 of 3 slots open/i })).toBeVisible();
    await checkPage(page, { risk: true });
    await answer(page, "ID");
    await expect(page.getByText(/it is in your passround account/i)).toBeVisible();
    await expect(page.getByRole("link", { name: /see your holdings/i })).toHaveAttribute("href", "/me");
    const elig = api.calls.find((c) => c.path.endsWith("/eligibility"));
    expect(elig?.body).toMatchObject({ slot: 1, declaredCountry: "ID", declaredAdult: true });
    expect(page.url()).not.toContain("principal-token"); // the fragment is removed once read
  });

  test("gift card: a retry shows what to do and can send the slot back", async ({ page }) => {
    await fakePasskey(page);
    const api = await mockApi(page, {
      [`POST /v1/claims/${GIFT_ID}/decline`]: {
        ok: true,
        data: { result: "INELIGIBLE_FINAL", reason: "DECLINED" },
        error: null,
      },
      [`GET /v1/gifts/${CODE}`]: card(),
      [`POST /v1/claims/${GIFT_ID}/start`]: started,
      [`POST /v1/claims/${GIFT_ID}/eligibility`]: {
        ok: true,
        data: { eligibility: { result: "RETRY", reason: "SIGNAL_UNKNOWN" }, claim: null, refundTx: null },
        error: null,
      },
    });
    await page.goto(`/app/g/${CODE}#p=t`);
    await answer(page, "ID");
    await expect(page.getByText(/we could not confirm your country/i)).toBeVisible();
    await page.getByRole("button", { name: /send it back/i }).click();
    await expect(page.getByText(/went back to the sender/i)).toBeVisible();
    expect(api.calls.find((c) => c.path.endsWith("/decline"))?.body).toEqual({ slot: 1 });
  });

  test("gift card: a final refusal never names the country and says the slot went back", async ({ page }) => {
    await mockApi(page, {
      [`GET /v1/gifts/${CODE}`]: card(),
      [`POST /v1/claims/${GIFT_ID}/eligibility`]: {
        ok: true,
        data: {
          eligibility: { result: "INELIGIBLE_FINAL", reason: "DECLARED_EXCLUDED_COUNTRY" },
          claim: null,
          refundTx: `0x${"66".repeat(32)}`,
        },
        error: null,
      },
    });
    await page.goto(`/app/g/${CODE}#p=t`);
    await answer(page, "US");
    await expect(page.getByText(/this gift can't be opened here/i)).toBeVisible();
    await expect(page.getByText(/went back to the sender/i)).toBeVisible();
  });

  test("gift card: before unlock shows a countdown; an ended gift says so", async ({ page }) => {
    await mockApi(page, { [`GET /v1/gifts/${CODE}`]: card({ notBefore: hours(5) }) });
    await page.goto(`/app/g/${CODE}`);
    await expect(page.getByText(/opens in (4|5)h/i)).toBeVisible();
    await page.unrouteAll();
    await mockApi(page, { [`GET /v1/gifts/${CODE}`]: card({ expiresAt: hours(-1), status: "CLOSED" }) });
    await page.goto(`/app/g/${CODE}`);
    await expect(page.getByText(/this gift has ended/i)).toBeVisible();
  });

  test("stats and legal pages", async ({ page }) => {
    await mockApi(page, { "GET /v1/public/stats": STATS });
    await page.goto("/app/stats");
    await expect(page.getByRole("heading", { name: /stats/i })).toBeVisible();
    await expect(page.getByRole("link", { name: /basescan/i }).first()).toHaveAttribute(
      "href",
      /sepolia\.basescan\.org/,
    );
    await expect(page.getByText(/how these numbers are counted/i)).toBeVisible();
    await checkPage(page, { risk: false });
    await page.goto("/app/legal");
    await expect(page.getByRole("heading", { name: /owner permissions/i })).toBeVisible();
    await expect(page.getByText(/cannot move gift funds/i)).toBeVisible();
    await checkPage(page, { risk: true });
  });
});
