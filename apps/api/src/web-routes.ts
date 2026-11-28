// M07b web API: passkey link (from the bot's personal setup link), passkey sign-in with an HttpOnly session cookie,
// holdings, the give sheet (link gifts) and the sender's gifts. State-changing calls need the site's own Origin; the
// cookie is SameSite=Strict. A signed-in user claims a link gift with the secret from its URL fragment.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Hex } from "viem";
import type { RegistrationInput } from "@passround/chain";
import {
  holdingsOf,
  linkChallenge,
  linkPasskey,
  linkProofChallenge,
  readSession,
  senderGiftsOf,
  signInPasskey,
  signInStart,
  signOut,
  webGiftDraft,
  WEB_SESSION_TTL_S,
  type ClaimPrincipal,
  type GiftDeps,
  type WebSession,
} from "@passround/gifts";
import { fail, handle, invalid, parseAssertion } from "./gift-routes.ts";

export const WEB_COOKIE = "pr_web";
export const LINK_SECRET_HEADER = "passround-link";

export interface WebRouteContext {
  deps: GiftDeps;
}

function cookieValue(req: FastifyRequest): string | null {
  const raw = req.headers.cookie;
  if (typeof raw !== "string") return null;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === WEB_COOKIE) return v.join("=");
  }
  return null;
}

export function sessionOf(d: GiftDeps, req: FastifyRequest): Promise<WebSession | null> {
  return readSession(d, cookieValue(req));
}

const setSession = (reply: FastifyReply, value: string, maxAge = WEB_SESSION_TTL_S) =>
  reply.header("set-cookie", `${WEB_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`);

/** The claim principal: the chat adapter's signed token first, else a web session plus a link gift's secret. */
export function webPrincipal(d: GiftDeps, base: (req: FastifyRequest) => Promise<ClaimPrincipal | null>) {
  return async (req: FastifyRequest): Promise<ClaimPrincipal | null> => {
    const fromChat = await base(req);
    if (fromChat) return fromChat;
    const secret = req.headers[LINK_SECRET_HEADER];
    if (typeof secret !== "string" || !/^[0-9a-fA-F]{64}$/.test(secret)) return null;
    const s = await sessionOf(d, req);
    if (!s) return null;
    return { channel: s.channel, platformUserId: s.platformUserId, linkSecret: `0x${secret.toLowerCase()}` as Hex };
  };
}

function parseRegistration(raw: unknown): RegistrationInput | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const s = (k: string, max: number) => typeof r[k] === "string" && (r[k] as string).length <= max;
  if (!s("credentialId", 1024) || !s("clientDataJSON", 4096) || !s("authenticatorData", 4096)) return null;
  if (!s("publicKey", 1024) || typeof r.publicKeyAlgorithm !== "number") return null;
  return r as unknown as RegistrationInput;
}

const TICKER = /^[A-Za-z0-9.]{1,12}$/;
const SHARES = /^\d{1,12}(\.\d{1,8})?$/;
const between = (v: unknown, lo: number, hi: number) =>
  Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

function giftInputErrors(b: Record<string, unknown>): string[] {
  const e: string[] = [];
  if (typeof b.ticker !== "string" || !TICKER.test(b.ticker)) e.push("ticker is required");
  if (typeof b.shares !== "string" || !SHARES.test(b.shares)) e.push("shares must be a number like 0.5");
  if (!between(b.slots, 1, 50)) e.push("slots must be 1 to 50");
  if (b.message !== undefined && (typeof b.message !== "string" || b.message.length > 140))
    e.push("message is at most 140 characters");
  if (b.notBefore !== undefined && (typeof b.notBefore !== "string" || Number.isNaN(Date.parse(b.notBefore))))
    e.push("notBefore must be a date and time");
  if (b.expiresInDays !== undefined && !between(b.expiresInDays, 1, 30)) e.push("expiresInDays must be 1 to 30");
  return e;
}

/** Runs `fn`, sets the session cookie it returns, and answers with the account. */
async function withSession(reply: FastifyReply, fn: () => Promise<{ account: string; session: string }>) {
  return handle(reply, async () => {
    const out = await fn();
    setSession(reply, out.session);
    return { account: out.account };
  });
}

export function registerWebRoutes(app: FastifyInstance, ctx: WebRouteContext): void {
  const d = ctx.deps;
  const site = new URL(d.rp.origin).origin;
  const body = (req: FastifyRequest) =>
    (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;

  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "POST" || !req.url.startsWith("/v1/web/")) return;
    if (req.headers.origin !== site) return fail(reply, 403, "FORBIDDEN", "open this page from the Passround site");
  });
  const signedIn = async (req: FastifyRequest, reply: FastifyReply) => {
    const s = await sessionOf(d, req);
    if (!s) fail(reply, 401, "UNAUTHORIZED", "sign in with your passkey");
    return s;
  };

  app.post("/v1/web/link/challenge", async (req, reply) =>
    handle(reply, async () => {
      const token = String(body(req).token ?? "");
      return { challenge: linkChallenge(d, token), proofChallenge: linkProofChallenge(d, token), rpId: d.rp.rpId };
    }),
  );

  app.post("/v1/web/link", async (req, reply) => {
    const b = body(req);
    const reg = parseRegistration(b.registration);
    const proof = parseAssertion(b.proof);
    if (typeof b.token !== "string" || !reg || !proof)
      return invalid(reply, ["token, registration and proof are required"]);
    return withSession(reply, () => linkPasskey(d, b.token as string, reg, proof));
  });

  app.post("/v1/web/signin/start", async (_req, reply) =>
    handle(reply, async () => ({ ...signInStart(d), rpId: d.rp.rpId })),
  );

  app.post("/v1/web/signin", async (req, reply) => {
    const b = body(req);
    const assertion = parseAssertion(b.assertion);
    if (typeof b.token !== "string" || typeof b.credentialId !== "string" || !assertion)
      return invalid(reply, ["token, credentialId and assertion are required"]);
    return withSession(reply, () => signInPasskey(d, b.token as string, b.credentialId as string, assertion));
  });

  app.post("/v1/web/signout", async (req, reply) => {
    await signOut(d, cookieValue(req)); // ends the session on the server, not only in this browser
    setSession(reply, "", 0);
    return handle(reply, async () => ({ signedOut: true }));
  });

  app.get("/v1/web/holdings", async (req, reply) => {
    const s = await signedIn(req, reply);
    return s ? handle(reply, () => holdingsOf(d, s)) : reply;
  });

  app.get("/v1/web/gifts", async (req, reply) => {
    const s = await signedIn(req, reply);
    return s ? handle(reply, async () => ({ gifts: await senderGiftsOf(d, s) })) : reply;
  });

  app.post("/v1/web/gifts", async (req, reply) => {
    const s = await signedIn(req, reply);
    if (!s) return reply;
    const b = body(req);
    const errors = giftInputErrors(b);
    if (errors.length) return invalid(reply, errors);
    const input = {
      ticker: b.ticker as string,
      shares: b.shares as string,
      slots: b.slots as number,
      ...(typeof b.message === "string" && b.message ? { message: b.message } : {}),
      ...(typeof b.notBefore === "string" ? { notBefore: b.notBefore } : {}),
      ...(typeof b.expiresInDays === "number" ? { expiresInDays: b.expiresInDays } : {}),
    };
    return handle(reply, () => webGiftDraft(d, s, input), 201);
  });
}
