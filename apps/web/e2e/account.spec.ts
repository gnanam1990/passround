// M07b: passkey setup from the bot's link, sign-in, holdings with QR, the give sheet with a live preview, the
// sender's gifts with per-slot states, and claiming a link gift after signing in. Desktop and phone, mocked API.
import { expect, test, type Page, type Route } from "@playwright/test";
import { fakePasskey, mockApi } from "./mock-api.ts";
import { checkPage, hours } from "./page-checks.ts";

const ACCOUNT = "0x2222222222222222222222222222222222222222";
const ok = (data: unknown) => ({ ok: true, data, error: null });
const err = (status: number, code: string, message: string) => [
  status,
  { ok: false, data: null, error: { code, message } },
];
const unauthorized = async (route: Route) => {
  await route.fulfill({
    status: 401,
    contentType: "application/json",
    body: JSON.stringify({ ok: false, data: null, error: { code: "UNAUTHORIZED", message: "sign in" } }),
  });
  return undefined;
};
const HOLDINGS = ok({
  account: ACCOUNT,
  stocks: [
    { symbol: "NVDAc", address: "0x3333333333333333333333333333333333333333", balanceRaw: "250000000" },
    { symbol: "TSLAc", address: "0x4444444444444444444444444444444444444444", balanceRaw: "0" },
  ],
});
const GIFTS = ok({
  gifts: [
    {
      giftCode: "AbCdEfGhIjKl",
      giftId: `0x${"ab".repeat(32)}`,
      symbol: "NVDAc",
      amountPerSlotRaw: "50000000",
      slots: [
        { slot: 0, state: "CLAIMED" },
        { slot: 1, state: "OPEN" },
        { slot: 2, state: "REFUNDED" },
      ],
      notBefore: hours(-2),
      expiresAt: hours(48),
      message: null,
      audienceKind: "chat",
      status: "FUNDED",
    },
  ],
});
const SIGN_IN = {
  "POST /v1/web/signin/start": ok({ token: "sign-tok", challenge: `0x${"44".repeat(32)}`, rpId: "localhost" }),
  "POST /v1/web/signin": ok({ account: ACCOUNT }),
};

async function signedIn(page: Page, extra: Record<string, unknown> = {}) {
  await fakePasskey(page);
  return mockApi(page, { ...SIGN_IN, "GET /v1/web/holdings": HOLDINGS, "GET /v1/web/gifts": GIFTS, ...extra });
}

test.describe("account pages", () => {
  test("setup link: creates a passkey, sends the registration, and removes the token from the address bar", async ({
    page,
  }) => {
    await fakePasskey(page);
    const api = await mockApi(page, {
      "POST /v1/web/link/challenge": ok({
        challenge: `0x${"55".repeat(32)}`,
        proofChallenge: `0x${"56".repeat(32)}`,
        rpId: "localhost",
      }),
      "POST /v1/web/link": ok({ account: ACCOUNT }),
    });
    await page.goto("/app/link#t=link-token");
    await expect(page.getByRole("heading", { name: /set up your passkey/i })).toBeVisible();
    expect(page.url()).not.toContain("link-token");
    await checkPage(page, { risk: false });
    await page.getByRole("button", { name: /create your passkey/i }).click();
    await expect(page.getByText(/your passkey is ready/i)).toBeVisible();
    await expect(page.getByRole("link", { name: /see your holdings/i })).toBeVisible();
    const sent = api.calls.find((c) => c.path === "/v1/web/link")?.body as {
      token: string;
      registration: Record<string, unknown>;
      proof: Record<string, unknown>;
    };
    expect(sent.token).toBe("link-token");
    // The new passkey also signed the proof challenge (possession of the key).
    expect(Object.keys(sent.proof).sort()).toEqual(["authenticatorData", "clientDataJSON", "signature"]);
    expect(Object.keys(sent.registration).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "credentialId",
      "publicKey",
      "publicKeyAlgorithm",
    ]);
  });

  test("setup link: an expired link or an already linked account says what to do", async ({ page }) => {
    await fakePasskey(page);
    await mockApi(page, { "POST /v1/web/link/challenge": err(401, "BAD_LINK", "expired") });
    await page.goto("/app/link#t=old");
    await expect(page.getByText(/send \/setup to the bot again/i)).toBeVisible();
    await page.unrouteAll();
    await page.goto("about:blank"); // a fresh load, not a same-page hash change
    await mockApi(page, {
      "POST /v1/web/link/challenge": ok({
        challenge: `0x${"55".repeat(32)}`,
        proofChallenge: `0x${"56".repeat(32)}`,
        rpId: "localhost",
      }),
      "POST /v1/web/link": err(409, "ALREADY_LINKED", "already"),
    });
    await page.goto("/app/link#t=again");
    await page.getByRole("button", { name: /create your passkey/i }).click();
    await expect(page.getByText(/already has a passkey/i)).toBeVisible();
  });

  test("holdings: sign in with a passkey, then shares, address with copy and QR", async ({ page }) => {
    await fakePasskey(page);
    let isIn = false;
    const api = await mockApi(page, {
      ...SIGN_IN,
      "POST /v1/web/signin": () => {
        isIn = true;
        return ok({ account: ACCOUNT });
      },
      "GET /v1/web/holdings": (route: Route) => (isIn ? HOLDINGS : unauthorized(route)),
      "GET /v1/web/gifts": GIFTS,
    });
    await page.goto("/app/me");
    await expect(page.getByRole("button", { name: /sign in with your passkey/i })).toBeVisible();
    await checkPage(page, { risk: false });
    await page.getByRole("button", { name: /sign in with your passkey/i }).click();
    await expect(page.getByText("2.5 NVDAc")).toBeVisible();
    await expect(page.getByText(ACCOUNT)).toBeVisible();
    await expect(page.getByRole("button", { name: /copy address/i })).toBeVisible();
    await expect(page.getByRole("img", { name: /qr code of your account address/i })).toBeVisible();
    await checkPage(page, { risk: true });
    const sent = api.calls.find((c) => c.path === "/v1/web/signin")?.body as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["assertion", "credentialId", "token"]);
  });

  test("holdings: an empty account explains how to add a stock", async ({ page }) => {
    await signedIn(page, {
      "GET /v1/web/holdings": ok({ account: ACCOUNT, stocks: [] }),
      "GET /v1/web/gifts": ok({ gifts: [] }),
    });
    await page.goto("/app/me");
    await expect(page.getByText(/move a base tokenized stock here from a wallet you control/i)).toBeVisible();
  });

  test("give sheet: live preview with the split and remainder, then a link gift to approve", async ({ page }) => {
    const api = await signedIn(page, {
      "POST /v1/web/gifts": [
        201,
        ok({
          giftId: `0x${"ab".repeat(32)}`,
          giftCode: "ZyXwVuTsRqPo",
          approvalId: "appr_abcdefghijkl",
          approvalUrl: "https://app.passround.test/a/appr_abcdefghijkl",
          giftUrl: "https://app.passround.test/g/ZyXwVuTsRqPo#s=abc",
          userOpHash: `0x${"66".repeat(32)}`,
          linkSecret: `0x${"77".repeat(32)}`,
        }),
      ],
    });
    await page.goto("/app/me");
    await page.getByRole("button", { name: /give nvdac/i }).click();
    const sheet = page.getByRole("dialog", { name: /give nvdac/i });
    await sheet.getByLabel(/^shares/i).fill("1");
    await sheet.getByLabel(/^slots/i).fill("3");
    await sheet.getByLabel(/^message/i).fill("for the team");
    await expect(sheet.getByText(/3 slots of 0\.33333333 NVDAc/)).toBeVisible();
    await expect(sheet.getByText(/0\.00000001 NVDAc stays with you/)).toBeVisible();
    await expect(sheet.getByText("12/140")).toBeVisible();
    await checkPage(page, { risk: true });
    await sheet.getByRole("button", { name: /create the gift link/i }).click();
    await expect(page.getByRole("link", { name: /approve with your passkey/i })).toHaveAttribute(
      "href",
      "/a/appr_abcdefghijkl",
    );
    await expect(page.getByText("https://app.passround.test/g/ZyXwVuTsRqPo#s=abc")).toBeVisible();
    expect(api.calls.find((c) => c.path === "/v1/web/gifts" && c.method === "POST")?.body).toEqual({
      ticker: "NVDAc",
      shares: "1",
      slots: 3,
      message: "for the team",
      expiresInDays: 7,
    });
  });

  test("give sheet: more than you hold is refused before sending; a server cap is shown", async ({ page }) => {
    await signedIn(page, { "POST /v1/web/gifts": err(400, "CAP_EXCEEDED", "the most one gift can hold is 5 NVDAc") });
    await page.goto("/app/me");
    await page.getByRole("button", { name: /give nvdac/i }).click();
    const sheet = page.getByRole("dialog", { name: /give nvdac/i });
    await sheet.getByLabel(/^shares/i).fill("9");
    await expect(sheet.getByText(/you hold 2\.5 NVDAc/i)).toBeVisible();
    await expect(sheet.getByRole("button", { name: /create the gift link/i })).toBeDisabled();
    await sheet.getByLabel(/^shares/i).fill("2");
    await sheet.getByRole("button", { name: /create the gift link/i }).click();
    await expect(sheet.getByText(/the most one gift can hold is 5 NVDAc/)).toBeVisible();
  });

  test("your gifts: per-slot states for each gift (the sender's admin view)", async ({ page }) => {
    await signedIn(page);
    await page.goto("/app/me");
    const list = page.getByRole("region", { name: /your gifts/i });
    await expect(list.getByText(/slot 1: claimed/i)).toBeVisible();
    await expect(list.getByText(/slot 2: open/i)).toBeVisible();
    await expect(list.getByText(/slot 3: returned to you/i)).toBeVisible();
    await expect(list.getByRole("link", { name: /open the nvdac gift/i })).toHaveAttribute("href", "/g/AbCdEfGhIjKl");
  });

  test("link gift: the secret goes in a header; a signed-out claimer signs in on the page", async ({ page }) => {
    await fakePasskey(page);
    const gift = {
      giftId: `0x${"ab".repeat(32)}`,
      symbol: "NVDAc",
      amountPerSlotRaw: "20000000",
      slots: [{ slot: 0, state: "OPEN" }],
      notBefore: hours(-1),
      expiresAt: hours(24),
      message: null,
      audienceKind: "link",
      status: "FUNDED",
    };
    let isIn = false;
    const api = await mockApi(page, {
      ...SIGN_IN,
      "POST /v1/web/signin": () => {
        isIn = true;
        return ok({ account: ACCOUNT });
      },
      "GET /v1/gifts/AbCdEfGhIjKl": ok(gift),
      [`POST /v1/claims/${gift.giftId}/start`]: ok({ token: "t", challenge: `0x${"33".repeat(32)}` }),
      [`POST /v1/claims/${gift.giftId}/eligibility`]: (route: Route) =>
        isIn
          ? ok({ eligibility: { result: "RETRY", reason: "SIGNAL_UNKNOWN" }, claim: null, refundTx: null })
          : unauthorized(route),
    });
    await page.goto(`/app/g/AbCdEfGhIjKl#s=${"77".repeat(32)}`);
    await expect(page.getByRole("button", { name: /claim with your passkey/i })).toBeVisible();
    expect(page.url()).not.toContain("#s=");
    await page.getByLabel(/country/i).selectOption("ID");
    await page.getByLabel(/i am 18 or older/i).check();
    await page.getByRole("button", { name: /claim with your passkey/i }).click();
    await page.getByRole("button", { name: /sign in to claim/i }).click();
    await expect(page.getByText(/we could not confirm your country/i)).toBeVisible();
    const elig = api.calls.filter((c) => c.path.endsWith("/eligibility"));
    expect(elig.length).toBe(2);
    expect(elig[1]?.headers["passround-link"]).toBe("77".repeat(32));
  });
});
