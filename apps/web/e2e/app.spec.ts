// DR-0038: the web app in a real browser (Chromium, desktop and phone sizes) against a mocked API.
// What the server decides is tested by the API suite; these check what people see and what the page sends.
import { expect, test, type Page } from "@playwright/test";
import { ME, mockApi, useLanguage } from "./mock-api.ts";

const APP = "/app/";
/**
 * No sideways scrolling. A phone zooms a too-wide page out, so `innerWidth` grows with `scrollWidth` and their
 * difference stays 0: compare with the viewport the test set instead.
 */
async function expectNoSidewaysScroll(page: Page) {
  const width = page.viewportSize()!.width;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

/** The visible button with this name (the side rail on desktop, the tab bar on a phone). */
const visibleButton = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();

// M00 keeps only the flows of the lifted shell that remain (sign-in face, language, Home, crash screen).
// M07 replaces the app and adds the gift, claim and eligibility flows from 03-TEST-PLAN.md.
test.describe("signed out", () => {
  test("the welcome page offers passkey sign-in and lists no official accounts", async ({ page }) => {
    await mockApi(page, { "GET /v1/me": [401, { code: "UNAUTHENTICATED", message: "Sign in" }] });
    await page.goto(APP);
    await expect(page.getByRole("button", { name: /Sign in with passkey|Create with passkey/ }).first()).toBeVisible();
    await expect(page.getByText("@PassroundBot")).toHaveCount(0);
  });

  test("it follows the saved language", async ({ page }) => {
    await useLanguage(page, "ta");
    await mockApi(page, { "GET /v1/me": [401, { code: "UNAUTHENTICATED", message: "Sign in" }] });
    await page.goto(APP);
    await expect(page.getByRole("button", { name: /பாஸ்கீயால்/ }).first()).toBeVisible();
  });
});

test.describe("signed in", () => {
  test("home shows the stats and activity, with no sideways scrolling", async ({ page }) => {
    await mockApi(page);
    await page.goto(APP);
    await expect(page.getByText("@ravi.tg").first()).toBeVisible();
    await expect(page.getByText("@priya.arc").first()).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("Receive shows the account address with the stock-only warning", async ({ page }) => {
    await mockApi(page);
    await page.goto(APP);
    await visibleButton(page, "Receive").click();
    await expect(page.getByText("Send only Base tokenized stocks from a wallet you control.")).toBeVisible();
    await expect(page.getByText(ME.account)).toBeVisible();
  });

  test("Sign out is reachable on every screen size", async ({ page }) => {
    const api = await mockApi(page, { "POST /v1/me/logout": {} });
    await page.goto(APP);
    await visibleButton(page, "Sign out").click();
    await expect.poll(() => api.calls.some((c) => c.method === "POST" && c.path === "/v1/me/logout")).toBe(true);
  });

  test("a page that crashes shows a way out instead of a blank screen", async ({ page }) => {
    // A broken answer (no chats list) makes the page fail while drawing.
    await mockApi(page, { "GET /v1/me": { ...ME, chats: null } });
    await page.goto(APP);
    await expect(page.getByRole("heading", { name: "Something went wrong on this page" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
});
