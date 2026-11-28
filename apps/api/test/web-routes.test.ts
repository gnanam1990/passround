// M07b web API: passkey link and sign-in set an HttpOnly session cookie; holdings, gifts and the give sheet need it;
// state-changing calls need the site's own Origin; a signed-in user can claim a link gift with its secret.
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserAssertion, SoftwareAuthenticator } from "@passround/chain";
import { dbSenderDirectory, linkToken, reconcileAll, submitApproval } from "@passround/gifts";
import { registerWebRoutes, webPrincipal } from "../src/web-routes.ts";
import { buildGiftWorld, RP, type GiftWorld } from "../../../packages/gifts/test/world.ts";

let w: GiftWorld;
let app: FastifyInstance;
const ORIGIN = { origin: RP.origin };

beforeAll(async () => {
  w = await buildGiftWorld();
  w.deps.senders = dbSenderDirectory(w.deps);
  app = Fastify({ logger: false });
  registerWebRoutes(app, { deps: w.deps });
  // A stand-in claim route that shows which principal the web layer resolves.
  const principal = webPrincipal(w.deps, async () => null);
  app.post<{ Params: { giftId: string } }>("/v1/claims/:giftId/whoami", async (req) => ({ p: await principal(req) }));
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app?.close();
  await w?.stop();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Envelope = { ok: boolean; data: any; error: { code: string } | null };
async function call(method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as never, headers });
  return { status: r.statusCode, json: r.json() as Envelope, cookie: r.headers["set-cookie"] as string | undefined };
}
const cookieOf = (c: string | undefined) => c!.split(";")[0]!;

describe("web sign-in and account pages", () => {
  it("links a passkey, signs in, reads holdings, gives a link gift and lists it", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin, "cred-web-routes-0001");
    const token = linkToken(w.deps, "telegram", "5150");
    const ch = await call("POST", "/v1/web/link/challenge", { token }, ORIGIN);
    expect(ch.status).toBe(200);
    expect(ch.json.data.rpId).toBe(RP.rpId);

    const reg = {
      token,
      registration: auth.register(ch.json.data.challenge),
      proof: browserAssertion(auth, ch.json.data.proofChallenge),
    };
    expect((await call("POST", "/v1/web/link", { ...reg, proof: undefined }, ORIGIN)).status).toBe(400); // no proof
    expect((await call("POST", "/v1/web/link", reg)).status).toBe(403); // no Origin
    const linked = await call("POST", "/v1/web/link", reg, ORIGIN);
    expect(linked.status).toBe(200);
    expect(linked.cookie).toMatch(/^pr_web=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=1800$/);
    await w.mint(linked.json.data.account, 2n * 10n ** 8n);

    expect((await call("GET", "/v1/web/holdings")).status).toBe(401);
    const start = await call("POST", "/v1/web/signin/start", {}, ORIGIN);
    const signed = await call(
      "POST",
      "/v1/web/signin",
      {
        token: start.json.data.token,
        credentialId: auth.publicKey.credentialId,
        assertion: browserAssertion(auth, start.json.data.challenge),
      },
      ORIGIN,
    );
    expect(signed.status).toBe(200);
    const cookie = { cookie: cookieOf(signed.cookie), ...ORIGIN };

    const h = await call("GET", "/v1/web/holdings", undefined, cookie);
    expect(h.json.data.account).toBe(linked.json.data.account);
    expect(h.json.data.stocks[0]).toMatchObject({ symbol: w.stock.symbol, balanceRaw: "200000000" });

    expect((await call("POST", "/v1/web/gifts", { ticker: "DEV" }, cookie)).status).toBe(400);
    const g = await call("POST", "/v1/web/gifts", { ticker: w.stock.symbol, shares: "1", slots: 2 }, cookie);
    expect(g.status).toBe(201);
    expect(g.json.data.giftUrl).toContain("#s=");
    await submitApproval(w.deps, g.json.data.approvalId, auth.assert(g.json.data.userOpHash));
    await reconcileAll(w.deps);
    const mine = await call("GET", "/v1/web/gifts", undefined, cookie);
    expect(mine.json.data.gifts[0]).toMatchObject({ giftCode: g.json.data.giftCode, status: "FUNDED" });

    // A signed-in user opening a link gift: session + the link secret make the claim principal.
    const secret = g.json.data.linkSecret as string;
    const whoami = `/v1/claims/${g.json.data.giftId}/whoami`;
    const who = await call("POST", whoami, {}, { ...cookie, "passround-link": secret.slice(2) });
    expect(who.json as unknown).toEqual({ p: { channel: "telegram", platformUserId: "5150", linkSecret: secret } });
    expect((await call("POST", whoami, {}, cookie)).json as unknown).toEqual({ p: null });

    const out = await call("POST", "/v1/web/signout", {}, cookie);
    expect(out.cookie).toContain("Max-Age=0");
    // The old cookie no longer works anywhere: the session ended on the server.
    expect((await call("GET", "/v1/web/holdings", undefined, cookie)).status).toBe(401);
  }, 120_000);

  it("refuses a forged session cookie and a bad link token", async () => {
    expect((await call("GET", "/v1/web/gifts", undefined, { cookie: "pr_web=forged.value" })).status).toBe(401);
    const bad = await call("POST", "/v1/web/link/challenge", { token: "nope" }, ORIGIN);
    expect(bad.status).toBe(401);
    expect(bad.json.error?.code).toBe("BAD_LINK");
  });
});
