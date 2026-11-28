// DR-0038: a fake Passround API for browser tests. Each test starts from DEFAULTS and overrides what it needs; every
// request the page makes is recorded so a test can check what was sent. Unknown /v1 paths answer 404.
import type { Page, Route } from "@playwright/test";

export const ACCOUNT = "0xC3EbE1db10C4C17E2FF060Cf77b114Fa58f020b6";
export const FRIEND = "0x1111111111111111111111111111111111111111";
const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();

export const ME = {
  account: ACCOUNT,
  username: "@dewi.arc",
  displayName: "Dewi",
  bio: "Building Passround.",
  avatarVersion: null,
  bannerVersion: null,
  usdcBalanceMinor: "41800000",
  network: "Base Sepolia",
  chats: [
    { linkId: "10", channel: "TELEGRAM", linkedVia: "SETUP", linkedAt: ago(200) },
    { linkId: "11", channel: "WHATSAPP", linkedVia: "LINK", linkedAt: ago(100) },
  ],
  stats: {
    sentMinor: "1200000",
    receivedMinor: "23000000",
    payments: 7,
    pending: 1,
    months: [{ month: "2026-11", sentMinor: "1200000", receivedMinor: "23000000" }],
  },
};

export const RELEASABLE_ID = `0x${"ab".repeat(32)}`;
export const ITEMS = [
  {
    intentId: RELEASABLE_ID,
    direction: "SENT",
    amountMinor: "2000000",
    counterparty: "@ravi.tg",
    status: "ready to release",
    state: "RELEASABLE",
    channel: "WHATSAPP",
    createdAt: ago(2),
  },
  {
    intentId: `0x${"cd".repeat(32)}`,
    direction: "RECEIVED",
    amountMinor: "19000000",
    counterparty: "@priya.arc",
    status: "done",
    state: "CONFIRMED",
    channel: "TELEGRAM",
    createdAt: ago(5),
  },
];

export type Handler = (route: Route, body: unknown, url: URL) => unknown | Promise<unknown>;

export interface MockApi {
  calls: { method: string; path: string; body: unknown; headers: Record<string, string> }[];
}

/**
 * Serves the API for one page. `routes` maps "METHOD /path" (exact) to a JSON body, a [status, body] pair, or a
 * handler that fulfils the route itself.
 */
export async function mockApi(page: Page, routes: Record<string, unknown> = {}): Promise<MockApi> {
  const calls: MockApi["calls"] = [];
  const all: Record<string, unknown> = {
    "GET /v1/me": ME,
    "GET /v1/me/activity": { items: ITEMS, next: null },
    "GET /v1/public/channels": {
      channels: [
        { channel: "TELEGRAM", url: "https://t.me/PassroundBot", handle: "@PassroundBot" },
        { channel: "WHATSAPP", url: "https://wa.me/15550001111", handle: "+15550001111" },
      ],
    },
    "GET /v1/public/fx": { fx: { asOf: "2026-11-21", ratesMicro: { INR: "84100000", KES: "129500000" } } },
    "GET /v1/public/wallet-setup": { open: true },
    "GET /v1/me/trusted": { people: [] },
    "GET /v1/me/ramp/config": { enabled: false },
    ...routes,
  };
  await page.route(
    (u) => u.pathname.startsWith("/v1/"),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      let body: unknown;
      try {
        body = req.postDataJSON();
      } catch {
        body = req.postData();
      }
      calls.push({ method: req.method(), path: url.pathname, body, headers: req.headers() });
      const hit = all[`${req.method()} ${url.pathname}`];
      if (hit === undefined)
        return route.fulfill({ status: 404, contentType: "application/json", body: '{"message":"not found"}' });
      if (typeof hit === "function") {
        const out = await (hit as Handler)(route, body, url);
        if (out === undefined) return; // the handler fulfilled the route
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(out) });
      }
      const [status, json] = Array.isArray(hit) && typeof hit[0] === "number" ? hit : [200, hit];
      return route.fulfill({ status: status as number, contentType: "application/json", body: JSON.stringify(json) });
    },
  );
  return { calls };
}

/** Sets the website language before the app loads (the device's saved choice). */
export async function useLanguage(page: Page, lang: string): Promise<void> {
  await page.addInitScript((l) => {
    try {
      localStorage.setItem("passround-lang", l);
    } catch {
      /* ignore */
    }
  }, lang);
}

/** A stand-in passkey: navigator.credentials.get resolves with a well-formed assertion (the mock API accepts it). */
export async function fakePasskey(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const buf = (n: number) => new Uint8Array(n).map((_, i) => i % 251).buffer;
    const cred = {
      id: "fake",
      rawId: buf(16),
      type: "public-key",
      response: { authenticatorData: buf(37), clientDataJSON: buf(64), signature: buf(70), userHandle: null },
    };
    Object.defineProperty(window, "PublicKeyCredential", { value: function PublicKeyCredential() {} });
    Object.defineProperty(navigator, "credentials", {
      value: {
        get: async () => cred,
        // A registration (navigator.credentials.create) in the shape the M07b link page reads.
        create: async () => ({
          ...cred,
          response: {
            clientDataJSON: buf(64),
            getAuthenticatorData: () => buf(37),
            getPublicKey: () => buf(91),
            getPublicKeyAlgorithm: () => -7,
          },
        }),
      },
    });
  });
}
