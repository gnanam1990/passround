// Gift HTTP API (02-TDD.md 7.2). Every response uses one envelope, { ok, data, error }; every body is validated
// against the build pack's JSON schemas and every path parameter against a strict pattern before any service runs.
// The only location input is the edge's CF-IPCountry country code, trusted only when the request carries the edge's
// shared secret. The client address is used as an in-memory rate-limit key only; it is never stored or logged.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Hex } from "viem";
import { assertionFromBrowser, type WebAuthnAssertion } from "@passround/chain";
import {
  checkEligibility,
  createGiftDraft,
  declineGift,
  ELIGIBILITY_REQUEST_SCHEMA,
  getApproval,
  giftCard,
  GIFT_DRAFT_SCHEMA,
  GiftError,
  startClaim,
  submitApproval,
  validate,
  type ClaimPrincipal,
  type DraftInput,
  type GiftDeps,
  type JsonSchema,
  type PublicStats,
  type StockCatalog,
} from "@passround/gifts";

export interface GiftRouteContext {
  deps: GiftDeps;
  /** Shared secret the chat adapters send in `x-passround-internal` to create drafts. */
  internalToken: string;
  /** Resolves the verified chat identity of a claimer (Telegram initData, a link secret, ...), or null. */
  principal(req: FastifyRequest): Promise<ClaimPrincipal | null>;
  /** "cloudflare" reads CF-IPCountry; "none" sends no signal (the rules then say SIGNAL_UNKNOWN unless allowed). */
  countrySignal: "cloudflare" | "none";
  /** Secret the edge adds as `x-passround-edge` (a Cloudflare transform rule); without it CF-IPCountry is ignored. */
  edgeSecret: string | null;
  /** Requests per minute per client on the claim and approval routes. Default 30. */
  perClientPerMinute?: number;
  stats(): Promise<PublicStats>;
  catalog: StockCatalog;
}

const GIFT_ID = /^0x[0-9a-f]{64}$/;
export const APPROVAL_ID = /^[A-Za-z0-9_-]{16,64}$/;
export const GIFT_CODE = /^[A-Za-z0-9_-]{10,32}$/;
const HEX = /^0x[0-9a-fA-F]*$/;

const SUBMIT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["assertion"],
  properties: { assertion: { type: "object" } },
};
const DECLINE_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["slot"],
  properties: { slot: { type: "integer", minimum: 0, maximum: 49 } },
};

export const ok = (reply: FastifyReply, data: unknown, status = 200) =>
  reply.code(status).send(toJson({ ok: true, data, error: null }));
export const fail = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ ok: false, data: null, error: { code, message } });

function toJson(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}

export function invalid(reply: FastifyReply, errors: string[]) {
  return fail(reply, 400, "INVALID_REQUEST", errors.slice(0, 5).join("; "));
}

export async function handle(reply: FastifyReply, fn: () => Promise<unknown>, status = 200) {
  try {
    return ok(reply, await fn(), status);
  } catch (e) {
    if (e instanceof GiftError) return fail(reply, e.status, e.code, e.message);
    return fail(reply, 500, "INTERNAL", "something went wrong; try again");
  }
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const B64URL = /^[A-Za-z0-9_-]{1,8192}$/;

/** The browser's own shape (base64url authenticatorData, clientDataJSON and DER signature), converted here. */
function fromBrowser(a: Record<string, unknown>): WebAuthnAssertion | null {
  const ok = (k: string) => typeof a[k] === "string" && B64URL.test(a[k] as string);
  if (!ok("authenticatorData") || !ok("clientDataJSON") || !ok("signature")) return null;
  try {
    const out = assertionFromBrowser(a as { authenticatorData: string; clientDataJSON: string; signature: string });
    return out.challengeIndex >= 0 && out.typeIndex >= 0 && out.clientDataJSON.length <= 4096 ? out : null;
  } catch {
    return null; // not a DER signature
  }
}

/**
 * A WebAuthn assertion: either the lifted code's shape (hex fields plus the client data JSON) or the browser's
 * own shape from the M07 pages.
 */
export function parseAssertion(raw: unknown): WebAuthnAssertion | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.signature === "string") return fromBrowser(a);
  const hex = (k: string) => typeof a[k] === "string" && HEX.test(a[k] as string);
  const int = (k: string) => typeof a[k] === "number" && Number.isSafeInteger(a[k]);
  if (!hex("authenticatorData") || !hex("r") || !hex("s") || typeof a.clientDataJSON !== "string") return null;
  if (!int("challengeIndex") || !int("typeIndex") || (a.clientDataJSON as string).length > 4096) return null;
  return a as unknown as WebAuthnAssertion;
}

/** The passkey part of a claim. `key` may be left out (browsers cannot read it): the server then looks it up. */
function parsePasskey(
  raw: unknown,
): { key: { qx: Hex; qy: Hex } | null; token: string; response: WebAuthnAssertion } | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const key = p.key as Record<string, unknown> | undefined;
  const response = parseAssertion(p.response);
  const word = /^0x[0-9a-fA-F]{64}$/;
  if (typeof p.token !== "string" || p.token.length > 200 || !response) return null;
  if (key === undefined) return { key: null, token: p.token, response };
  if (!key || typeof key.qx !== "string" || typeof key.qy !== "string" || !word.test(key.qx) || !word.test(key.qy))
    return null;
  return { key: { qx: key.qx as Hex, qy: key.qy as Hex }, token: p.token, response };
}

function signalOf(ctx: GiftRouteContext, req: FastifyRequest): string | null {
  if (ctx.countrySignal !== "cloudflare" || !ctx.edgeSecret) return null;
  const proof = req.headers["x-passround-edge"];
  if (typeof proof !== "string" || !sameSecret(proof, ctx.edgeSecret)) return null; // not from the edge
  const v = req.headers["cf-ipcountry"];
  return typeof v === "string" && /^[A-Za-z0-9]{2}$/.test(v) ? v.toUpperCase() : null;
}

/** A fixed-window counter per client (in memory; the key is never stored or logged). */
function clientLimiter(perMinute: number) {
  const hits = new Map<string, { at: number; n: number }>();
  return (req: FastifyRequest): boolean => {
    const now = Date.now();
    const key = req.ip;
    const h = hits.get(key);
    if (!h || now - h.at > 60_000) {
      if (hits.size > 50_000) hits.clear();
      hits.set(key, { at: now, n: 1 });
      return true;
    }
    h.n++;
    return h.n <= perMinute;
  };
}

export function registerGiftRoutes(app: FastifyInstance, ctx: GiftRouteContext): void {
  if (ctx.internalToken.length < 32) throw new Error("the gift internal token must be at least 32 characters");
  const allow = clientLimiter(ctx.perClientPerMinute ?? 30);
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    // M07b: the web sign-in, link, holdings and give routes share the same per-client limit.
    const limited = ["/v1/claims/", "/v1/approvals/", "/v1/web/"].some((p) => path.startsWith(p));
    if (limited && !allow(req)) return fail(reply, 429, "RATE_LIMITED", "too many requests; try again in a minute");
  });

  app.post("/v1/gifts/draft", async (req, reply) => {
    const t = req.headers["x-passround-internal"];
    if (typeof t !== "string" || !sameSecret(t, ctx.internalToken))
      return fail(reply, 401, "UNAUTHORIZED", "internal callers only");
    const errors = validate(GIFT_DRAFT_SCHEMA, req.body);
    if (errors.length) return invalid(reply, errors);
    return handle(reply, () => createGiftDraft(ctx.deps, req.body as DraftInput), 201);
  });

  app.get<{ Params: { code: string } }>("/v1/gifts/:code", async (req, reply) => {
    if (!GIFT_CODE.test(req.params.code)) return fail(reply, 404, "NOT_FOUND", "no such gift");
    const card = await giftCard(ctx.deps, req.params.code);
    return card ? ok(reply, card) : fail(reply, 404, "NOT_FOUND", "no such gift");
  });

  app.get<{ Params: { id: string } }>("/v1/approvals/:id", async (req, reply) => {
    if (!APPROVAL_ID.test(req.params.id)) return fail(reply, 404, "NOT_FOUND", "no such approval");
    return handle(reply, () => getApproval(ctx.deps, req.params.id));
  });

  app.post<{ Params: { id: string } }>("/v1/approvals/:id/submit", async (req, reply) => {
    if (!APPROVAL_ID.test(req.params.id)) return fail(reply, 404, "NOT_FOUND", "no such approval");
    const errors = validate(SUBMIT_SCHEMA, req.body);
    if (errors.length) return invalid(reply, errors);
    const assertion = parseAssertion((req.body as { assertion: unknown }).assertion);
    if (!assertion) return invalid(reply, ["assertion is not a WebAuthn assertion"]);
    return handle(reply, async () => ({ txHash: await submitApproval(ctx.deps, req.params.id, assertion) }));
  });

  app.post<{ Params: { giftId: string } }>("/v1/claims/:giftId/start", async (req, reply) => {
    if (!GIFT_ID.test(req.params.giftId)) return fail(reply, 404, "NOT_FOUND", "no such gift");
    return handle(reply, () => startClaim(ctx.deps, req.params.giftId as Hex));
  });

  app.post<{ Params: { giftId: string } }>("/v1/claims/:giftId/eligibility", async (req, reply) => {
    if (!GIFT_ID.test(req.params.giftId)) return fail(reply, 404, "NOT_FOUND", "no such gift");
    const errors = validate(ELIGIBILITY_REQUEST_SCHEMA, req.body);
    if (errors.length) return invalid(reply, errors);
    const body = req.body as { slot: number; declaredCountry: string; declaredAdult: boolean; assertion: unknown };
    const principal = await ctx.principal(req);
    if (!principal) return fail(reply, 401, "UNAUTHORIZED", "open this gift from your chat app");
    const hasPasskey = Object.keys(body.assertion as object).length > 0;
    const passkey = hasPasskey ? parsePasskey(body.assertion) : null;
    if (hasPasskey && !passkey) return invalid(reply, ["assertion must carry a token and a response"]);
    return handle(reply, async () => {
      // A browser page cannot read its passkey's public key; the receiver's linked account supplies it.
      const key =
        passkey && !passkey.key
          ? (await ctx.deps.senders.accountFor(principal.channel, principal.platformUserId))?.key
          : passkey?.key;
      if (passkey && !key)
        throw new GiftError("NO_PASSKEY", "set up your Passround passkey from your chat app first", 401);
      const out = await checkEligibility(ctx.deps, {
        giftId: req.params.giftId as Hex,
        slot: body.slot,
        declaredCountry: body.declaredCountry,
        declaredAdult: body.declaredAdult,
        principal,
        signalCountry: signalOf(ctx, req),
        ...(passkey && key ? { passkey: { key, token: passkey.token, assertion: passkey.response } } : {}),
      });
      const { claim, refundTx, ...eligibility } = out;
      return { eligibility, claim: claim ?? null, refundTx: refundTx ?? null };
    });
  });

  app.post<{ Params: { giftId: string } }>("/v1/claims/:giftId/decline", async (req, reply) => {
    if (!GIFT_ID.test(req.params.giftId)) return fail(reply, 404, "NOT_FOUND", "no such gift");
    const errors = validate(DECLINE_SCHEMA, req.body);
    if (errors.length) return invalid(reply, errors);
    const principal = await ctx.principal(req);
    if (!principal) return fail(reply, 401, "UNAUTHORIZED", "open this gift from your chat app");
    return handle(reply, async () => {
      const out = await declineGift(ctx.deps, {
        giftId: req.params.giftId as Hex,
        slot: (req.body as { slot: number }).slot,
        principal,
      });
      return { result: out.result, reason: out.reason, refundTx: out.refundTx ?? null };
    });
  });

  app.get("/v1/public/stats", async (_req, reply) => handle(reply, () => ctx.stats()));
  app.get("/v1/public/stocks", async (_req, reply) => ok(reply, ctx.catalog.list()));
}
