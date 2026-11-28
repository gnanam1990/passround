// Control-plane HTTP API (API-CONTRACTS.md). Every route resolves principal, tenant, object tenant and
// relationship before reading or mutating; cross-tenant or unrelated objects get a non-disclosing 404.
// 202 means accepted for processing, never settled. Monetary values and hashes are strings.
import { linkedIdentityOf, recordNoticeTarget } from "./sign-in.ts";
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { getAddress, type Hex } from "viem";
import { assertionFromBrowser, encodeAssertion, type PackedUserOperation } from "@passround/chain";
import {
  ALIAS_PREFIX,
  CHANNEL_CODES,
  DOMAINS,
  DomainError,
  getIntent,
  hexToBuf,
  displayUsername,
  recipientCommitmentFor,
  resolveAlias,
  usernameOfWallet,
  TenantKeys,
  withTenantTx,
  providerErrorSummary,
  type Channel,
  type IntentRecord,
} from "@passround/domain";
import {
  acceptInvitation,
  claimUsername,
  getBindingUpdate,
  issueLinkCode,
  linkWallet,
  moveWallet,
  linkCodeCredentials,
  ensureWalletIdentity,
  unlinkIdentity,
  walletProfile,
  type PasskeyProof,
  prepareAcceptance,
  prepareApproval,
  registerWallet,
  submitApproval,
  walletChallenge,
  walletOf,
} from "@passround/policy";
import { submitIntent } from "@passround/reconciliation";
import {
  aliasesOf,
  BotApiClient,
  TelegramAdapter,
  TokenBucket,
  verifyInitData,
  verifyWebhookSecret,
  webhookSecretFor,
  type TgUpdate,
} from "@passround/telegram";
import { routeAdapter, type ControlPlane } from "./controlplane.ts";
import { actionPage, approvalPage, cspFor, invitationPage, MINIAPP_JS, newNonce, walletPage } from "./pages.ts";
import {
  HANDOFF_PAGES,
  handoffAllows,
  HandoffTokens,
  validBackLink,
  validHandoffResource,
  type HandoffPurpose,
} from "./handoff.ts";
import { registerMeRoutes } from "./me-routes.ts";
import { registerGiftRoutes } from "./gift-routes.ts";
import { registerGiftPages } from "./gift-pages.ts";
import { registerWebRoutes } from "./web-routes.ts";
import { registerChannelRoutes } from "./channel-routes.ts";
import { webAsset } from "./web-app.ts";
import { registerActionRoutes } from "./action-routes.ts";

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

const STATUS: Record<string, number> = {
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  APPROVAL_SNAPSHOT_STALE: 409,
  DUPLICATE_EVENT: 409,
  POLICY_DENIED: 422,
  APPROVAL_REQUIRED: 400,
  INVALID_REQUEST: 400,
  INCOMPLETE_REQUEST: 400,
  MAPPING_UNVERIFIED: 422,
  AMBIGUOUS_EXTERNAL_STATE: 409,
  CHAIN_EVIDENCE_MISMATCH: 409,
  REFUND_NOT_ELIGIBLE: 422,
  UNSUPPORTED_CHANNEL_ACTION: 400,
  ILLEGAL_TRANSITION: 409,
};

function fail(reply: FastifyReply, requestId: string, e: unknown) {
  if (e instanceof DomainError) {
    return reply.code(STATUS[e.code] ?? 400).send({ requestId, code: e.code, message: e.message });
  }
  if (e instanceof HttpError) return reply.code(e.status).send({ requestId, code: e.code, message: e.message });
  throw e;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Security scan 2026-11-26 F26: the chat account a page acts for, shown on it, so a page someone forwarded is seen
 * to act for them. A username when the provider proved one, else a masked number or the end of the account id.
 */
export function chatAccountLabel(p: { platformId: string; aliases: string[] }): string {
  const named = p.aliases.map((a) => /^[a-z]{2}:@([\w.]{1,64})$/.exec(a)?.[1]).find(Boolean);
  if (named) return `@${named}`;
  const phone = p.aliases.map((a) => /^[a-z]{2}:\+(\d{7,15})$/.exec(a)?.[1]).find(Boolean);
  if (phone) return `+${phone.slice(0, 2)}•••${phone.slice(-3)}`;
  return `the account ending ${p.platformId.slice(-4)}`;
}

interface ChannelPrincipal {
  tenantId: string;
  adapterAccountId: string;
  channel: Channel;
  /**
   * Platform-scoped user id: Telegram user id, Passround app account id for iMessage, or the keyed opaque id
   * of a WhatsApp, Discord, Slack or SMS sender (DR-0009; never a phone number).
   */
  platformId: string;
  aliases: string[];
  /** Authenticated by a browser handoff token rather than the channel session itself. */
  viaHandoff?: boolean;
  /** A handoff's signed link back to the chat it came from (LINE, Discord), when it has one. */
  backLink?: string;
}

export function buildServer(cp: ControlPlane): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    // Audit run-2 F-24: req.ip is the client only behind this many trusted proxies (Render: 1); otherwise the socket.
    // Hop i is the socket (0) and then X-Forwarded-For from the right. Fastify 5 reads a plain number differently
    // (1 still gives the socket address), so the rule is spelled out.
    trustProxy: cp.trustProxyHops ? (_addr: string, i: number) => i < cp.trustProxyHops! : false,
  });
  // Security scan 2026-11-26 F11/F40: an error nobody handled never reaches the caller as text. Chain client errors
  // carry the RPC URL (and any API key in it) in their message; the default handler would send it back. Fastify's own
  // request errors (bad JSON, wrong content type, too large) keep their message; everything else is a generic 500,
  // logged as a one-line summary with URLs redacted.
  app.setErrorHandler((error, req, reply) => {
    const e = error as { statusCode?: number; code?: unknown; validation?: unknown };
    const own = Boolean(e.validation) || (typeof e.code === "string" && e.code.startsWith("FST_"));
    if (own && e.statusCode && e.statusCode >= 400 && e.statusCode < 500)
      return reply
        .code(e.statusCode)
        .send({ requestId: req.id, code: "INVALID_REQUEST", message: (error as Error).message });
    const line = { at: new Date().toISOString(), event: "http_error", route: req.routeOptions?.url ?? null };
    process.stdout.write(`${JSON.stringify({ ...line, error: providerErrorSummary(error) })}\n`);
    // Never "nothing was sent": a failure can come after a submission, so the caller checks the status (INV-06).
    return reply.code(500).send({
      requestId: req.id,
      code: "INTERNAL",
      message: "Something went wrong on our side. Check the payment's status before trying again.",
    });
  });
  // One abuse limiter per process, shared by every webhook request.
  const perMinute = cp.telegram?.commandsPerMinute ?? 10;
  const telegramLimiter = new TokenBucket(perMinute, perMinute / 60);
  // DR-0021: a wallet setup deploys an account and sponsors it with relayer gas. Each chat identity gets 3 an
  // hour, and the whole server 30 an hour, so many new identities cannot drain the relayer.
  const walletSetupPerChat = new TokenBucket(3, 3 / 3600);
  const walletSetupAll = new TokenBucket(30, 30 / 3600);
  const handoffs = new HandoffTokens(cp.material.commitmentKey);

  /**
   * Resolves the caller from a verified Telegram Mini App session (`tma <initData>`) or a browser handoff
   * token, plus the adapter account it belongs to.
   */
  /** A step continued in the system browser: the fixed link back to the bot's chat (never a caller-given URL). */
  function backToChat(p: ChannelPrincipal): string | null {
    if (!p.viaHandoff) return null;
    if (p.backLink) return p.backLink; // LINE, Discord: minted with the link, MAC-protected, shape-checked
    if (p.channel === "WEB") return "/me"; // a step started on the website goes back to it
    return p.channel === "TELEGRAM" && cp.telegram?.botUsername ? `https://t.me/${cp.telegram.botUsername}` : null;
  }
  async function channelPrincipal(req: FastifyRequest): Promise<ChannelPrincipal> {
    const auth = req.headers.authorization ?? "";
    const adapterAccountId = String(req.headers["x-passround-adapter"] ?? "");
    if (auth.startsWith("tma ")) {
      if (!cp.telegram) throw new HttpError(503, "UNSUPPORTED_CHANNEL_ACTION", "Telegram is not configured");
      const v = verifyInitData(auth.slice(4), cp.telegram.botToken, {
        maxAgeSeconds: cp.telegram.initDataMaxAgeSeconds,
      });
      if (!v.ok) throw new HttpError(401, "UNAUTHENTICATED", `Mini App authentication failed (${v.reason})`);
      const route = await routeAdapter(cp.pool, adapterAccountId);
      if (!route || route.channel !== "TELEGRAM" || route.status !== "ACTIVE")
        throw new HttpError(404, "NOT_FOUND", "not found");
      return {
        tenantId: route.tenantId,
        adapterAccountId,
        channel: "TELEGRAM",
        platformId: String(v.value.user.id),
        aliases: aliasesOf(v.value.user),
      };
    }
    if (auth.startsWith("Passround-Handoff ")) {
      // Continues one Mini App step in the system browser: same user, adapter, purpose and resource only.
      const claims = handoffs.verify(auth.slice("Passround-Handoff ".length));
      if (!claims || claims.a !== adapterAccountId || !handoffAllows(claims, req.method, req.url))
        throw new HttpError(401, "UNAUTHENTICATED", "handoff link invalid, expired or not for this step");
      const route = await routeAdapter(cp.pool, adapterAccountId);
      // The token's channel must be the adapter's channel (a Telegram token never opens an iMessage adapter).
      if (!route || route.channel !== claims.c || route.status !== "ACTIVE" || route.tenantId !== claims.t)
        throw new HttpError(404, "NOT_FOUND", "not found");
      return {
        tenantId: route.tenantId,
        adapterAccountId,
        channel: claims.c,
        platformId: claims.u,
        aliases: claims.al,
        viaHandoff: true,
        ...(validBackLink(claims.b) ? { backLink: claims.b } : {}),
      };
    }
    throw new HttpError(401, "UNAUTHENTICATED", "channel authentication required");
  }

  function senderHashOf(p: ChannelPrincipal): Hex {
    return new TenantKeys(cp.material, p.tenantId).commit(
      DOMAINS.senderPlatform,
      CHANNEL_CODES[p.channel],
      p.platformId,
    );
  }

  /** Loads an intent the principal sends; anything else is indistinguishable from a missing intent. */
  async function senderIntent(p: ChannelPrincipal, intentId: string): Promise<IntentRecord> {
    if (!/^0x[0-9a-f]{64}$/.test(intentId)) throw new HttpError(404, "NOT_FOUND", "not found");
    const intent = await withTenantTx(cp.pool, p.tenantId, (c) => getIntent(c, p.tenantId, intentId as Hex));
    if (!intent || (intent.senderPlatformIdHash !== senderHashOf(p) && !(await webSenderOwns(p, intent))))
      throw new HttpError(404, "NOT_FOUND", "not found");
    return intent;
  }

  /**
   * DR-0036: the website acts for the wallet its passkey signed in to, so a website handoff counts as the sender
   * of any payment that wallet sent, from any chat. Release and refund still need that wallet's passkey signature.
   */
  async function webSenderOwns(p: ChannelPrincipal, intent: IntentRecord): Promise<boolean> {
    if (p.channel !== "WEB") return false;
    const party = await withTenantTx(cp.pool, p.tenantId, (c) =>
      resolveAlias(c, new TenantKeys(cp.material, p.tenantId), `${ALIAS_PREFIX.WEB}:id:${p.platformId}`),
    );
    return (
      !!party &&
      party.status === "ACTIVE" &&
      !!party.wallet &&
      getAddress(party.wallet) === getAddress(intent.terms.sender)
    );
  }

  /**
   * True when the principal proves the recipient: an authenticated alias that maps to the commitment and,
   * once the mapping has been bound, the same channel account that bound it (a re-registered handle fails).
   */
  async function provesRecipient(p: ChannelPrincipal, recipientCommitment: Hex): Promise<boolean> {
    const keys = new TenantKeys(cp.material, p.tenantId);
    if (!p.aliases.some((a) => recipientCommitmentFor(keys, a) === recipientCommitment)) return false;
    const r = await withTenantTx(cp.pool, p.tenantId, (c) =>
      c.query<{ bound_platform_digest: Buffer | null }>(
        "SELECT bound_platform_digest FROM recipients WHERE tenant_id = $1 AND recipient_commitment = $2",
        [p.tenantId, hexToBuf(recipientCommitment)],
      ),
    );
    const pinned = r.rows[0]?.bound_platform_digest;
    if (!pinned) return true;
    return pinned.equals(hexToBuf(keys.commit("Passround.BoundPlatform.v1", `${p.channel}:${p.platformId}`)));
  }

  /** Sender, or the recipient whose alias the principal proves; otherwise non-disclosing 404. */
  async function participantIntent(p: ChannelPrincipal, intentId: string): Promise<IntentRecord> {
    if (!/^0x[0-9a-f]{64}$/.test(intentId)) throw new HttpError(404, "NOT_FOUND", "not found");
    const intent = await withTenantTx(cp.pool, p.tenantId, (c) => getIntent(c, p.tenantId, intentId as Hex));
    if (!intent) throw new HttpError(404, "NOT_FOUND", "not found");
    if (intent.senderPlatformIdHash === senderHashOf(p)) return intent;
    if (await webSenderOwns(p, intent)) return intent;
    if (await provesRecipient(p, intent.terms.recipientCommitment)) return intent;
    throw new HttpError(404, "NOT_FOUND", "not found");
  }

  function requireIdempotencyKey(req: FastifyRequest) {
    const k = req.headers["idempotency-key"];
    if (typeof k !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(k))
      throw new HttpError(400, "INVALID_REQUEST", "Idempotency-Key header required");
  }

  // DR-0041: during a domain move, public links on the old host (pay links and profiles, x402, invitations, whose
  // new wallets are made on the new host) go to the new host. Passkey pages (/approve, /wallet, /me, /allowance)
  // are never redirected: a wallet made on the old host can only sign there. The old host reaches this server through
  // a proxy that rewrites Host to the server's own name, so every host except the new one counts as old.
  const moving = Boolean(cp.approval.rp.legacy);
  const newHost = cp.approval.rp.rpId;
  app.addHook("onRequest", async (req, reply) => {
    if (!moving || (req.method !== "GET" && req.method !== "HEAD")) return;
    if (String(req.headers.host ?? "").split(":")[0] === newHost) return;
    if (!/^\/(@|x402\/|invite\/)/.test(req.url)) return;
    return reply.header("cache-control", "no-store").redirect(`${cp.approval.rp.origin}${req.url}`, 301);
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    // Default: nothing is cached. A route that chose its own policy (hashed app assets, images) keeps it.
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    return payload;
  });

  // ------------------------------------------------------------- channels
  app.post<{ Params: { adapterAccountId: string }; Body: TgUpdate }>(
    "/v1/channel-events/telegram/:adapterAccountId",
    async (req, reply) => {
      if (!cp.telegram) return reply.code(503).send({ code: "UNSUPPORTED_CHANNEL_ACTION" });
      // Authenticity is checked before anything is recorded or acknowledged.
      const expected = webhookSecretFor(cp.telegram.webhookDeploymentSecret, req.params.adapterAccountId);
      if (!verifyWebhookSecret(req.headers["x-telegram-bot-api-secret-token"], expected)) {
        return reply.code(401).send({ requestId: req.id, code: "UNAUTHENTICATED" });
      }
      const route = await routeAdapter(cp.pool, req.params.adapterAccountId);
      if (!route || route.channel !== "TELEGRAM" || route.status !== "ACTIVE")
        return reply.code(404).send({ requestId: req.id, code: "NOT_FOUND" });
      if (cp.payments === false) {
        // D-77: a gifts-only server hands chat messages to the gift bot only; nothing else is acted on.
        const giftBot = cp.gifts?.telegramBot as { handleMessage(m: unknown): Promise<boolean> } | undefined;
        const m = req.body.message;
        const handled = Boolean(
          m && giftBot && cp.gifts?.deps.tenantId === route.tenantId && (await giftBot.handleMessage(m)),
        );
        return reply.code(200).send({ requestId: req.id, outcome: handled ? "REPLIED" : "IGNORED" });
      }
      const adapter = new TelegramAdapter({
        journal: cp.journal,
        tenantId: route.tenantId,
        adapterAccountId: req.params.adapterAccountId,
        bot: new BotApiClient(cp.telegram.botToken, cp.telegram.apiBase),
        botUsername: cp.telegram.botUsername,
        approvalOrigin: cp.approvalOrigin,
        limiter: telegramLimiter,
        emailPayments: false,
        // M06: gift commands go to the gift bot when gifts run for this tenant.
        ...(cp.gifts?.telegramBot && cp.gifts.deps.tenantId === route.tenantId
          ? { giftBot: cp.gifts.telegramBot as { handleMessage(m: unknown): Promise<boolean> } }
          : {}),
        // DR-0060: where to tell this wallet about a website sign-in.
        onPrivateChat: async (userId, chatId) => {
          const w = await linkedIdentityOf(cp.pool, cp.material, route.tenantId, `tg:id:${userId}`);
          if (w)
            await recordNoticeTarget(cp.pool, cp.material, route.tenantId, w.account, {
              channel: "TELEGRAM",
              adapterAccountId: req.params.adapterAccountId,
              to: String(chatId),
              mappingId: w.mappingId,
            });
        },
      });
      const outcome = await adapter.handleUpdate(req.body);
      // Fast acknowledgement; long work (approval, submission, reconciliation, delivery) is durable and async.
      return reply.code(200).send({ requestId: req.id, outcome: outcome.kind });
    },
  );

  // D-77: the old payment pages and API are served only when the old payment contracts are configured.
  if (cp.payments !== false) registerPaymentRoutes();
  function registerPaymentRoutes() {
    // ---------------------------------------------------------------- pages
    // TODO(M07): link-preview cards (the lifted channels/rich.ts was left out with the other channel files).
    const preview = (html: string, _card: "approve" | "receive" | "wallet" | "refund" | "release") => html;
    app.get<{ Params: { intentId: string } }>("/approve/:intentId", async (req, reply) => {
      const nonce = newNonce();
      reply.header("content-security-policy", cspFor(nonce)).type("text/html; charset=utf-8");
      return preview(approvalPage(req.params.intentId.replace(/[^0-9a-fx]/gi, ""), nonce), "approve");
    });
    app.get<{ Params: { invitationId: string } }>("/invite/:invitationId", async (req, reply) => {
      const nonce = newNonce();
      reply.header("content-security-policy", cspFor(nonce)).type("text/html; charset=utf-8");
      return preview(invitationPage(req.params.invitationId.replace(/[^0-9a-f-]/gi, ""), nonce), "receive");
    });
    app.get("/wallet", async (_req, reply) => {
      const nonce = newNonce();
      reply.header("content-security-policy", cspFor(nonce)).type("text/html; charset=utf-8");
      return preview(walletPage(nonce), "wallet");
    });
    for (const kind of ["claim", "refund", "release"] as const) {
      app.get<{ Params: { intentId: string } }>(`/${kind}/:intentId`, async (req, reply) => {
        const nonce = newNonce();
        reply.header("content-security-policy", cspFor(nonce)).type("text/html; charset=utf-8");
        const card = kind === "claim" ? "receive" : kind;
        return preview(actionPage(kind, req.params.intentId.replace(/[^0-9a-fx]/gi, ""), nonce), card);
      });
    }
    app.get("/assets/miniapp.js", async (_req, reply) => {
      reply.type("text/javascript; charset=utf-8");
      return MINIAPP_JS;
    });
    // DR-0058: the Telegram Mini App's small-payment signer, built by the web build (fixed name, so a short cache).
    app.get("/assets/tg-sign.js", async (_req, reply) => {
      const a = webAsset("tg-sign.js");
      if (!a) return reply.code(404).type("text/plain; charset=utf-8").send("not found");
      return reply.header("cache-control", "public, max-age=300").type("text/javascript; charset=utf-8").send(a.body);
    });
    // DR-0071: the QR drawer for "Approve on another phone", built by the web build (fixed name, so a short cache).
    app.get("/assets/mini-qr.js", async (_req, reply) => {
      const a = webAsset("mini-qr.js");
      if (!a) return reply.code(404).type("text/plain; charset=utf-8").send("not found");
      return reply.header("cache-control", "public, max-age=300").type("text/javascript; charset=utf-8").send(a.body);
    });
    // -------------------------------------------------------- browser handoff
    app.post<{ Body: { purpose?: string; resource?: string } }>("/v1/handoff", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        // Only a session Telegram itself authenticated may mint a handoff; a handoff cannot mint another.
        if (p.channel !== "TELEGRAM" || p.viaHandoff)
          throw new HttpError(401, "UNAUTHENTICATED", "a Telegram Mini App session is required");
        const purpose = req.body?.purpose as HandoffPurpose;
        const resource = String(req.body?.resource ?? "");
        if (!Object.hasOwn(HANDOFF_PAGES, purpose) || !validHandoffResource(purpose, resource))
          throw new HttpError(400, "INVALID_REQUEST", "unknown handoff purpose or resource");
        const token = handoffs.issue({
          t: p.tenantId,
          a: p.adapterAccountId,
          c: "TELEGRAM",
          u: p.platformId,
          al: p.aliases,
          p: purpose,
          r: resource,
        });
        const url = `${cp.approvalOrigin}${HANDOFF_PAGES[purpose](resource)}?adapter=${p.adapterAccountId}#h=${token}`;
        return reply.code(201).send({ requestId: req.id, url, expiresInSeconds: 600 });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    // ---------------------------------------------------------------- wallet
    function senderAliasOf(p: ChannelPrincipal): string {
      return `${ALIAS_PREFIX[p.channel]}:id:${p.platformId}`;
    }
    function walletDeps() {
      if (!cp.wallet) throw new HttpError(503, "UNSUPPORTED_CHANNEL_ACTION", "wallet setup is not configured");
      return cp.wallet;
    }
    app.get("/v1/wallet", async (req, reply) => {
      try {
        const p = await channelPrincipal(req);
        const w = walletDeps();
        const view = await walletOf(cp.pool, cp.material, p.tenantId, senderAliasOf(p));
        const balance = view ? await w.reader.usdcBalance(view.account) : 0n;
        // DR-0012: the username and the chats linked to this wallet; "thisChat" marks the one asking.
        const mine = view
          ? await withTenantTx(cp.pool, p.tenantId, async (c) => {
              const m = await resolveAlias(c, new TenantKeys(cp.material, p.tenantId), senderAliasOf(p));
              // DR-0022: a chat from before DR-0012 is listed once it opens its own wallet page.
              if (m?.status === "ACTIVE" && m.wallet && getAddress(m.wallet) === getAddress(view.account))
                await ensureWalletIdentity(c, p.tenantId, m.mappingId, view.account, p.channel);
              return m;
            })
          : null;
        const profile = view ? await walletProfile(cp.pool, p.tenantId, view.account) : null;
        return json({
          requestId: req.id,
          account: view?.account ?? null,
          // DR-0019: the page names the chat app it acts for, so a forwarded page shows the wrong app.
          channel: p.channel,
          chatAccount: chatAccountLabel(p),
          credentialIds: view?.credentialIds ?? [],
          username: profile?.username ? displayUsername(profile.username) : null,
          identities: (profile?.identities ?? []).map((x) => ({
            linkId: x.linkId,
            channel: x.channel,
            linkedVia: x.linkedVia,
            linkedAt: x.linkedAt,
            thisChat: x.mappingId === mine?.mappingId,
          })),
          // DR-0041: the host this wallet's passkey belongs to (the page reopens there when it differs).
          rpId: view?.rpId || w.rp.rpId,
          usdcBalanceMinor: balance,
          network: w.network,
          faucetHint: view ? (w.faucetHint ?? null) : null,
          backTo: backToChat(p),
        });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    app.post("/v1/wallet/challenge", async (req, reply) => {
      try {
        const p = await channelPrincipal(req);
        const w = walletDeps();
        const ch = walletChallenge(cp.material, p.tenantId, `${p.channel}:${p.platformId}`);
        const handle = p.aliases.find((a) => a.startsWith("tg:@"));
        return {
          requestId: req.id,
          ...ch,
          rpId: w.rp.rpId,
          userName: handle ? `Passround ${handle.slice(3)}` : "Passround wallet",
        };
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    app.post<{ Body: { token?: string; registration?: Record<string, unknown> } }>("/v1/wallet", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const w = walletDeps();
        if (!req.body?.token || !req.body.registration)
          throw new HttpError(400, "INVALID_REQUEST", "token and registration required");
        if (!walletSetupPerChat.take(`${p.tenantId}|${p.channel}:${p.platformId}`) || !walletSetupAll.take("all"))
          throw new HttpError(429, "RATE_LIMITED", "Too many wallet setups. Try again later.");
        const view = await registerWallet(w, p.tenantId, {
          senderAlias: senderAliasOf(p),
          platformKey: `${p.channel}:${p.platformId}`,
          token: req.body.token,
          registration: req.body.registration as never,
        });
        return reply.code(201).send(json({ requestId: req.id, ...view }));
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    // -------------------------------------------------------------- DR-0012: one wallet, one username
    const proofOf = (
      b: { token?: string; credentialId?: string; assertion?: PasskeyProof["assertion"] } | undefined,
    ) => {
      if (!b?.token || !b.credentialId || !b.assertion)
        throw new HttpError(400, "INVALID_REQUEST", "token, credentialId and assertion required");
      return { token: b.token, credentialId: b.credentialId, assertion: b.assertion } satisfies PasskeyProof;
    };
    // DR-0019: a chat that already uses the wallet issues a one-time code; the new chat links with it.
    app.post("/v1/wallet/link-code", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const r = await issueLinkCode(walletDeps(), p.tenantId, { senderAlias: senderAliasOf(p) });
        return reply.code(201).send(json({ requestId: req.id, ...r }));
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    app.post<{
      Body: { token?: string; credentialId?: string; assertion?: PasskeyProof["assertion"]; linkCode?: string };
    }>("/v1/wallet/link", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const r = await linkWallet(walletDeps(), p.tenantId, {
          senderAlias: senderAliasOf(p),
          platformKey: `${p.channel}:${p.platformId}`,
          proof: proofOf(req.body),
          linkCode: req.body?.linkCode,
        });
        return reply.code(201).send(json({ requestId: req.id, account: r.account }));
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    // DR-0022: which passkey to ask for, given a link code (rate-limited per chat).
    const codeChecks = new TokenBucket(10, 10 / 600);
    app.post<{ Body: { linkCode?: string } }>("/v1/wallet/link-code/check", async (req, reply) => {
      try {
        const p = await channelPrincipal(req);
        if (!codeChecks.take(`${p.tenantId}|${p.channel}:${p.platformId}`))
          throw new HttpError(429, "RATE_LIMITED", "Too many tries. Wait a few minutes.");
        const r = await linkCodeCredentials(walletDeps(), p.tenantId, req.body?.linkCode);
        return reply.send(json({ requestId: req.id, ...r }));
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    // DR-0022: a chat with its own wallet moves onto the owner's main wallet (both passkeys and a link code).
    app.post<{
      Body: {
        linkCode?: string;
        from?: { token?: string; credentialId?: string; assertion?: PasskeyProof["assertion"] };
        to?: { token?: string; credentialId?: string; assertion?: PasskeyProof["assertion"] };
      };
    }>("/v1/wallet/move", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const r = await moveWallet(walletDeps(), p.tenantId, {
          senderAlias: senderAliasOf(p),
          platformKey: `${p.channel}:${p.platformId}`,
          fromProof: proofOf(req.body?.from),
          proof: proofOf(req.body?.to),
          linkCode: req.body?.linkCode,
        });
        return reply.code(201).send(json({ requestId: req.id, account: r.account, from: r.from }));
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    app.post<{
      Body: { linkId?: string; token?: string; credentialId?: string; assertion?: PasskeyProof["assertion"] };
    }>("/v1/wallet/unlink", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const r = await unlinkIdentity(walletDeps(), p.tenantId, {
          platformKey: `${p.channel}:${p.platformId}`,
          proof: proofOf(req.body),
          linkId: String(req.body?.linkId ?? ""),
        });
        return json({ requestId: req.id, remaining: r.remaining });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });
    app.post<{
      Body: { username?: string; token?: string; credentialId?: string; assertion?: PasskeyProof["assertion"] };
    }>("/v1/username", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const r = await claimUsername(walletDeps(), p.tenantId, {
          senderAlias: senderAliasOf(p),
          platformKey: `${p.channel}:${p.platformId}`,
          proof: proofOf(req.body),
          handle: String(req.body?.username ?? ""),
        });
        return reply.code(201).send(json({ requestId: req.id, username: r.display, account: r.account }));
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    // -------------------------------------------------------------- intents
    app.get<{ Params: { intentId: string } }>("/v1/intents/:intentId", async (req, reply) => {
      try {
        const p = await channelPrincipal(req);
        const i = await participantIntent(p, req.params.intentId);
        const action = await withTenantTx(cp.pool, p.tenantId, (c) =>
          c.query(
            "SELECT action_type, state FROM economic_actions WHERE tenant_id = $1 AND intent_id = $2 AND state IN ('AUTHORIZED','SUBMITTING','SUBMITTED','UNKNOWN')",
            [p.tenantId, hexToBuf(i.intentId)],
          ),
        );
        return {
          requestId: req.id,
          intentId: i.intentId,
          operationDigest: i.operationDigest,
          mode: i.mode,
          state: i.state,
          amountMinor: i.terms.amount.toString(),
          asset: "USDC",
          expiresAt: new Date(Number(i.terms.expiresAt) * 1000).toISOString(),
          settlementTxHash: i.settlementTxHash,
          evidenceLevel: ["CONFIRMED", "CLAIMABLE", "CLAIMED", "REFUNDED", "CANCELLED", "REVERTED"].includes(i.state)
            ? "CHAIN_RECEIPT_AND_EVENTS_RECONCILED"
            : "NOT_SETTLED",
          activeAction: action.rows[0] ? { type: action.rows[0].action_type, state: action.rows[0].state } : null,
          resourceVersion: i.rowVersion,
          backTo: backToChat(p),
        };
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    app.get<{ Params: { intentId: string } }>("/v1/intents/:intentId/approval", async (req, reply) => {
      try {
        const p = await channelPrincipal(req);
        const i = await senderIntent(p, req.params.intentId);
        const prep = await prepareApproval(cp.approval, p.tenantId, i.intentId);
        const creds = await withTenantTx(cp.pool, p.tenantId, (c) =>
          c.query<{ credential_id: string; rp_id: string }>(
            "SELECT credential_id, rp_id FROM passkey_credentials WHERE tenant_id = $1 AND smart_account = $2 AND role = 'PARTICIPANT'",
            [p.tenantId, hexToBuf(i.terms.sender)],
          ),
        );
        // DR-0012: when the recipient wallet has an Passround username, show it (claimed with that wallet's passkey).
        const recipientHandle =
          BigInt(i.terms.recipient) === 0n
            ? null
            : await withTenantTx(cp.pool, p.tenantId, (c) => usernameOfWallet(c, p.tenantId, i.terms.recipient));
        return json({
          requestId: req.id,
          ...prep,
          rpId: creds.rows[0]?.rp_id || cp.approval.rp.rpId,
          credentialIds: creds.rows.map((r) => r.credential_id),
          recipientUsername: recipientHandle ? displayUsername(recipientHandle) : null,
          allowance: null,
          backTo: backToChat(p),
          evidenceLevel: "NOT_SETTLED",
        });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    app.post<{
      Params: { intentId: string };
      Body: {
        resourceVersion: number;
        unsignedUserOperation: Record<string, string>;
        assertion: { authenticatorData: string; clientDataJSON: string; signature: string };
      };
    }>("/v1/intents/:intentId/approval", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const i = await senderIntent(p, req.params.intentId);
        const u = req.body?.unsignedUserOperation;
        if (!u || !req.body.assertion) throw new HttpError(400, "INVALID_REQUEST", "envelope and assertion required");
        const op: PackedUserOperation = {
          sender: u.sender as Hex,
          nonce: BigInt(u.nonce!),
          initCode: u.initCode as Hex,
          callData: u.callData as Hex,
          accountGasLimits: u.accountGasLimits as Hex,
          preVerificationGas: BigInt(u.preVerificationGas!),
          gasFees: u.gasFees as Hex,
          paymasterAndData: u.paymasterAndData as Hex,
          signature: encodeAssertion(assertionFromBrowser(req.body.assertion)),
        };
        const res = await submitApproval(cp.approval, p.tenantId, i.intentId, {
          signedUserOperation: op,
          expectedResourceVersion: Number(req.body.resourceVersion),
        });
        return json({
          requestId: req.id,
          state: res.intent.state,
          userOpHash: res.userOpHash,
          resourceVersion: res.intent.rowVersion,
          idempotent: res.idempotent,
        });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    app.post<{ Params: { intentId: string } }>("/v1/intents/:intentId/submit", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const i = await senderIntent(p, req.params.intentId);
        const r = await submitIntent(cp.submitter, p.tenantId, i.intentId);
        return reply
          .code(202)
          .send({ requestId: req.id, state: r.intent.state, outcome: r.kind, evidenceLevel: "NOT_SETTLED" });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    // ---------------------------------------------------------- invitations
    app.post<{ Params: { invitationId: string }; Body: { token: string; wallet: Hex } }>(
      "/v1/recipient-invitations/:invitationId/prepare",
      async (req, reply) => {
        try {
          const p = await channelPrincipal(req);
          let lastErr: unknown = new HttpError(404, "NOT_FOUND", "not found");
          for (const alias of p.aliases) {
            try {
              const prep = await prepareAcceptance(cp.binding, p.tenantId, req.params.invitationId, {
                token: req.body.token,
                authenticatedAlias: alias,
                authenticatedPlatformKey: `${p.channel}:${p.platformId}`,
                wallet: req.body.wallet,
              });
              return json({ requestId: req.id, ...prep });
            } catch (e) {
              lastErr = e;
            }
          }
          throw lastErr;
        } catch (e) {
          return fail(reply, req.id, e);
        }
      },
    );

    app.post<{
      Params: { invitationId: string };
      Body: {
        token: string;
        wallet: Hex;
        /** Passkey wallets: a WebAuthn assertion over the update digest. */
        assertion?: { authenticatorData: string; clientDataJSON: string; signature: string };
        /** External wallets (DR-0006): the EIP-712 signature of the update by `wallet` itself. */
        signature?: Hex;
      };
    }>("/v1/recipient-invitations/:invitationId/accept", async (req, reply) => {
      try {
        requireIdempotencyKey(req);
        const p = await channelPrincipal(req);
        const raw = req.body?.signature;
        if (raw !== undefined && !/^0x[0-9a-fA-F]{130}$/.test(raw))
          throw new HttpError(400, "INVALID_REQUEST", "signature must be a 65-byte hex signature");
        if (raw === undefined && !req.body?.assertion)
          throw new HttpError(400, "INVALID_REQUEST", "assertion or signature required");
        const sig = raw ?? encodeAssertion(assertionFromBrowser(req.body.assertion!));
        let lastErr: unknown = new HttpError(404, "NOT_FOUND", "not found");
        for (const alias of p.aliases) {
          try {
            const r = await acceptInvitation(cp.binding, p.tenantId, req.params.invitationId, {
              token: req.body.token,
              authenticatedAlias: alias,
              authenticatedPlatformKey: `${p.channel}:${p.platformId}`,
              wallet: req.body.wallet,
              recipientSignature: sig,
            });
            return reply
              .code(202)
              .send(json({ requestId: req.id, bindingUpdateId: r.updateId, state: r.state, duplicate: r.duplicate }));
          } catch (e) {
            lastErr = e;
          }
        }
        throw lastErr;
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    app.get<{ Params: { id: string } }>("/v1/binding-updates/:id", async (req, reply) => {
      try {
        const p = await channelPrincipal(req);
        if (!/^[0-9a-f-]{36}$/.test(req.params.id)) throw new HttpError(404, "NOT_FOUND", "not found");
        const v = await getBindingUpdate(cp.pool, p.tenantId, req.params.id);
        // Only the recipient whose identity this update binds may read it (non-disclosing 404 otherwise).
        if (!v || !(await provesRecipient(p, v.recipientCommitment)))
          throw new HttpError(404, "NOT_FOUND", "not found");
        const { recipientCommitment: _rc, ...publicView } = v;
        return json({ requestId: req.id, ...publicView });
      } catch (e) {
        return fail(reply, req.id, e);
      }
    });

    registerActionRoutes(app, cp, {
      principal: channelPrincipal,
      asSender: async (req, intentId) => {
        const p = await channelPrincipal(req);
        return { tenantId: p.tenantId, intent: await senderIntent(p, intentId) };
      },
      asRecipient: async (req, intentId) => {
        const p = await channelPrincipal(req);
        const intent = await participantIntent(p, intentId);
        if (!(await provesRecipient(p, intent.terms.recipientCommitment)))
          throw new HttpError(404, "NOT_FOUND", "not found");
        return { tenantId: p.tenantId, intent };
      },
      requireIdempotencyKey,
      fail: (reply, requestId, e) => {
        // Only errors the action routes raised themselves (marked `expose`) are shown; a chain client error also has a
        // `status` and carries the RPC URL in its message (security scan F11).
        const x = e as { status?: number; expose?: boolean };
        if (x.expose && x.status && !(e instanceof DomainError) && !(e instanceof HttpError))
          return reply.code(x.status).send({ requestId, code: "INVALID_REQUEST", message: (e as Error).message });
        return fail(reply, requestId, e);
      },
    });
  }
  registerMeRoutes(app, cp); // DR-0023: the web dashboard at /me
  if (cp.gifts) registerGiftRoutes(app, cp.gifts.routes); // M05: stock gifts
  if (cp.gifts) registerWebRoutes(app, { deps: cp.gifts.routes.deps }); // M07b: web sign-in, holdings, give
  if (cp.gifts?.channels) registerChannelRoutes(app, cp.gifts.channels); // M08: Discord and LINE webhooks
  registerGiftPages(app); // M07: landing, approval, gift card, stats and legal pages
  // TODO(M05/M08): the public stats page is rewritten for gifts; Discord, Slack and LINE webhooks return in M08.

  app.get("/healthz", async () => ({ ok: true, evidence: "process liveness only; not settlement evidence" }));
  return app;
}
