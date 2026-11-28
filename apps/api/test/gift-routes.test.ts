// M05 HTTP API: one envelope everywhere, schema-validated bodies, strict path parameters, the full gift flow over
// HTTP, and the log redaction DoD (no keys, no ticket signatures, no claim tokens, no IPs in any log line).
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANVIL_KEYS, browserAssertion } from "@passround/chain";
import { cachedStats, reconcileAll, StockCatalog, type ClaimPrincipal } from "@passround/gifts";
import { registerGiftRoutes } from "../src/gift-routes.ts";
import { buildGiftWorld, type GiftWorld, type User } from "../../../packages/gifts/test/world.ts";

const INTERNAL = "i".repeat(40);
const EDGE = "e".repeat(40);
const CHAT = "-100555";
let w: GiftWorld;
let app: FastifyInstance;
let alice: User;
let bob: User;

beforeAll(async () => {
  w = await buildGiftWorld();
  alice = await w.user("tg:alice");
  bob = await w.user("tg:bob");
  await w.mint(alice.account, 20n * 10n ** 8n);
  app = Fastify({ logger: false });
  registerGiftRoutes(app, {
    deps: w.deps,
    internalToken: INTERNAL,
    // Test principal: the chat adapter's verified identity arrives as a header here.
    async principal(req): Promise<ClaimPrincipal | null> {
      const id = req.headers["x-test-user"];
      return typeof id === "string" ? { channel: "telegram", platformUserId: id, chatRef: CHAT } : null;
    },
    countrySignal: "cloudflare",
    edgeSecret: EDGE,
    perClientPerMinute: 1000,
    stats: cachedStats(w.deps, { fromBlock: 0n, explorer: "https://sepolia.basescan.org" }, 0),
    catalog: new StockCatalog(async () => ({ ok: true, status: 200, json: async () => ({ tokens: [] }) })),
  });
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app?.close();
  await w?.stop();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Envelope = { ok: boolean; data: any; error: { code: string; message: string } | null };

async function call(method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as never, headers });
  return { status: r.statusCode, json: r.json() as Envelope };
}

const draftBody = {
  channel: "telegram",
  senderIdentity: "tg:alice",
  chatRef: CHAT,
  ticker: "DEV",
  shares: "1",
  audience: { kind: "chat" },
  slots: 2,
};

describe("envelope and validation", () => {
  it("draft needs the internal token", async () => {
    const r = await call("POST", "/v1/gifts/draft", draftBody);
    expect(r.status).toBe(401);
    expect(r.json).toMatchObject({ ok: false, data: null, error: { code: "UNAUTHORIZED" } });
  });

  it.each([
    [{ ...draftBody, amount: 5 }, "amount is not allowed"],
    [{ ...draftBody, slots: 0 }, "slots must be at least 1"],
    [{ ...draftBody, shares: "1e3" }, "shares does not match"],
    [["not", "an", "object"], "must be an object"],
  ])("refuses an invalid draft body (%#)", async (body, msg) => {
    const r = await call("POST", "/v1/gifts/draft", body, { "x-passround-internal": INTERNAL });
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ ok: false, data: null, error: { code: "INVALID_REQUEST" } });
    expect(r.json.error!.message).toContain(msg);
  });

  it.each([
    ["GET", "/v1/approvals/short"],
    ["GET", "/v1/gifts/bad!code"],
    ["POST", "/v1/claims/0x1234/start"],
    ["POST", "/v1/claims/0xZZ/eligibility"],
  ])("%s %s with a malformed id is a 404 envelope", async (method, url) => {
    const r = await call(method as "GET" | "POST", url, {});
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ ok: false, data: null, error: { code: "NOT_FOUND" } });
  });

  it("service errors keep the envelope and their code", async () => {
    const r = await call(
      "POST",
      "/v1/gifts/draft",
      { ...draftBody, ticker: "NOPE" },
      { "x-passround-internal": INTERNAL },
    );
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ ok: false, error: { code: "UNKNOWN_TICKER" } });
  });
});

describe("the gift flow over HTTP", () => {
  it("draft → approve → gift card → claim → stats, and nothing secret is logged", async () => {
    const d = await call("POST", "/v1/gifts/draft", draftBody, { "x-passround-internal": INTERNAL });
    expect(d.status).toBe(201);
    expect(d.json.ok).toBe(true);
    const { approvalId, userOpHash, giftId, giftCode } = d.json.data;

    expect((await call("GET", `/v1/approvals/${approvalId}`)).json.data.state).toBe("PENDING");
    expect((await call("POST", `/v1/approvals/${approvalId}/submit`, { assertion: { nope: 1 } })).status).toBe(400);
    const sub = await call("POST", `/v1/approvals/${approvalId}/submit`, { assertion: alice.auth.assert(userOpHash) });
    expect(sub.status).toBe(200);
    expect(sub.json.data.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    await reconcileAll(w.deps);

    const card = await call("GET", `/v1/gifts/${giftCode}`);
    expect(card.json.data).toMatchObject({ giftId, symbol: "DEV", status: "FUNDED" });
    expect(JSON.stringify(card.json)).not.toContain(CHAT); // the chat reference is never public

    const anon = await call("POST", `/v1/claims/${giftId}/eligibility`, {
      slot: 0,
      declaredCountry: "ID",
      declaredAdult: true,
      assertion: {},
    });
    expect(anon.status).toBe(401);

    const start = await call("POST", `/v1/claims/${giftId}/start`);
    const { token, challenge } = start.json.data;
    const elig = await call(
      "POST",
      `/v1/claims/${giftId}/eligibility`,
      {
        slot: 0,
        declaredCountry: "ID",
        declaredAdult: true,
        assertion: { key: bob.auth.publicKey, token, response: bob.auth.assert(challenge) },
      },
      { "x-test-user": "bob", "cf-ipcountry": "ID", "x-passround-edge": EDGE, "x-forwarded-for": "203.0.113.77" },
    );
    expect(elig.status).toBe(200);
    expect(elig.json.data.eligibility).toMatchObject({ result: "ELIGIBLE", reason: "OK" });
    const claim = elig.json.data.claim;
    const claimed = await call("POST", `/v1/approvals/${claim.approvalId}/submit`, {
      assertion: bob.auth.assert(claim.userOpHash),
    });
    expect(claimed.status).toBe(200);

    const dec = await call("POST", `/v1/claims/${giftId}/decline`, { slot: 1 }, { "x-test-user": "carol" });
    expect(dec.json.data).toMatchObject({ result: "INELIGIBLE_FINAL", reason: "DECLINED" });

    await reconcileAll(w.deps);
    const stats = await call("GET", "/v1/public/stats");
    expect(stats.json.data).toMatchObject({ giftsFunded: 1, slotsClaimed: 1, slotsRefunded: 1 });
    expect((await call("GET", "/v1/public/stocks")).json).toMatchObject({ ok: true, data: { stocks: [] } });

    // Log redaction DoD: no compliance key, no ticket signature, no claim token, no IP in any log line.
    const logText = JSON.stringify(w.logs);
    expect(w.logs.length).toBeGreaterThan(0);
    expect(logText).not.toContain(ANVIL_KEYS.compliance.slice(2));
    expect(logText).not.toContain(elig.json.data.eligibility.signature.slice(2));
    expect(logText).not.toContain(token);
    expect(logText).not.toContain("203.0.113.77");
    expect(logText).not.toMatch(/0x[0-9a-f]{130}/); // no 65-byte signatures of any kind
  }, 120_000);
});

describe("browser passkeys (M07 web pages)", () => {
  it("accepts browser-shaped assertions and fills the receiver's key in from their linked account", async () => {
    const d = await call("POST", "/v1/gifts/draft", draftBody, { "x-passround-internal": INTERNAL });
    const { approvalId, userOpHash, giftId } = d.json.data;
    const sub = await call("POST", `/v1/approvals/${approvalId}/submit`, {
      assertion: browserAssertion(alice.auth, userOpHash),
    });
    expect(sub.status).toBe(200);
    await reconcileAll(w.deps);

    const { token, challenge } = (await call("POST", `/v1/claims/${giftId}/start`)).json.data;
    const body = {
      slot: 0,
      declaredCountry: "ID",
      declaredAdult: true,
      assertion: { token, response: browserAssertion(bob.auth, challenge) },
    };
    const edge = { "cf-ipcountry": "ID", "x-passround-edge": EDGE };
    const stranger = await call("POST", `/v1/claims/${giftId}/eligibility`, body, {
      ...edge,
      "x-test-user": "tg:nobody",
    });
    expect(stranger.status).toBe(401);
    expect(stranger.json.error?.code).toBe("NO_PASSKEY");

    const elig = await call("POST", `/v1/claims/${giftId}/eligibility`, body, { ...edge, "x-test-user": "tg:bob" });
    expect(elig.status).toBe(200);
    expect(elig.json.data.eligibility).toMatchObject({ result: "ELIGIBLE", reason: "OK" });
    const claim = elig.json.data.claim;
    const claimed = await call("POST", `/v1/approvals/${claim.approvalId}/submit`, {
      assertion: browserAssertion(bob.auth, claim.userOpHash),
    });
    expect(claimed.status).toBe(200);
  }, 120_000);

  it("rejects a malformed browser assertion", async () => {
    const bad = { authenticatorData: "AAAA", clientDataJSON: "e30", signature: "not-der" };
    const r = await call("POST", "/v1/approvals/appr_1234567890ab/submit", { assertion: bad });
    expect(r.status).toBe(400);
  });
});

describe("edge proof and rate limits", () => {
  it("ignores CF-IPCountry without the edge secret (a direct request cannot fake its country)", async () => {
    const d = await call(
      "POST",
      "/v1/gifts/draft",
      { ...draftBody, shares: "0.2" },
      { "x-passround-internal": INTERNAL },
    );
    await call("POST", `/v1/approvals/${d.json.data.approvalId}/submit`, {
      assertion: alice.auth.assert(d.json.data.userOpHash),
    });
    await reconcileAll(w.deps);
    const body = { slot: 0, declaredCountry: "ID", declaredAdult: true, assertion: {} };
    const forged = await call("POST", `/v1/claims/${d.json.data.giftId}/eligibility`, body, {
      "x-test-user": "dan",
      "cf-ipcountry": "ID",
      "x-passround-edge": "wrong-secret-wrong-secret-wrong-secret!",
    });
    expect(forged.json.data.eligibility).toEqual({ result: "RETRY", reason: "SIGNAL_UNKNOWN" });
  });

  it("limits claim and approval requests per client", async () => {
    const limited = Fastify({ logger: false });
    registerGiftRoutes(limited, {
      deps: w.deps,
      internalToken: INTERNAL,
      principal: async () => null,
      countrySignal: "none",
      edgeSecret: null,
      perClientPerMinute: 3,
      stats: cachedStats(w.deps, { fromBlock: 0n, explorer: "https://sepolia.basescan.org" }, 0),
      catalog: new StockCatalog(async () => ({ ok: true, status: 200, json: async () => ({ tokens: [] }) })),
    });
    await limited.ready();
    const codes: number[] = [];
    for (let i = 0; i < 5; i++)
      codes.push((await limited.inject({ method: "GET", url: `/v1/approvals/${"a".repeat(22)}` })).statusCode);
    expect(codes).toEqual([404, 404, 404, 429, 429]);
    await limited.close();
  });
});
