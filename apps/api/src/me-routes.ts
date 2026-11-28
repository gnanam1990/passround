// DR-0023: /me, the web dashboard. Passkey sign-in, then a view of one wallet: balance, username, linked chats
// and payment activity. Only the wallet the passkey proves is ever shown.
// DR-0024: "Send" on the dashboard creates one DRAFT on the WEB channel (raw address or Passround username, a
// direct transfer) and opens the usual approval page; only the wallet's passkey there authorizes the money.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  claimableHandle,
  deleteWalletImage,
  ALIAS_PREFIX,
  CHANNEL_CODES,
  connectedRecipient,
  displayUsername,
  getIntent,
  getMapping,
  isPassroundWallet,
  movedWalletOf,
  trustedOf,
  trustedWalletsOf,
  untrustRecipient,
  untrustWallet,
  usernameOfWallet,
  DomainError,
  setWalletImage,
  setWalletProfileText,
  sniffImage,
  recipientAliasLabel,
  TenantKeys,
  parseRecipient,
  walletActivity,
  walletImage,
  walletImageVersions,
  WALLET_IMAGE_KINDS,
  WALLET_IMAGE_MAX_BYTES,
  walletOfUsername,
  walletPayment,
  walletProfileText,
  walletStats,
  withTenantTx,
  type ActivitySort,
  type ActivityTab,
  type WalletImageKind,
} from "@passround/domain";
import { rpOfOrigin } from "@passround/chain";
import { createHash } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { pickEncoding, webAppHtml, webAsset } from "./web-app.ts";
import {
  claimUsername,
  issueWebLinkCode,
  moveToNewWallet,
  previewWalletMove,
  proveWebSignIn,
  registerWallet,
  unlinkIdentity,
  walletChallenge,
  walletProfile,
  WEB_MOVE_PLATFORM_KEY,
  WEB_SESSION_PLATFORM_KEY,
  WEB_UNLINK_PLATFORM_KEY,
  WEB_TRUST_PLATFORM_KEY,
  WEB_USERNAME_PLATFORM_KEY,
  trustWalletWithPasskey,
  webWalletAlias,
  webWalletPlatformKey,
} from "@passround/policy";
import { randomBytes } from "node:crypto";
import { TokenBucket } from "@passround/telegram";
import { ClientLimiter, clientAddress } from "./client-limit.ts";
import type { ControlPlane } from "./controlplane.ts";
import { HandoffTokens } from "./handoff.ts";
import {
  cookieValue,
  deviceLabel,
  ME_COOKIE,
  ME_SESSION_SECONDS,
  meCookie,
  WebSessions,
  type SessionLevel,
  type SessionProvider,
} from "./me.ts";
import { cspFor, ME_JS, mePage, newNonce } from "./pages.ts";
import { registerSignInRoutes } from "./sign-in-routes.ts";
import { webSenders } from "./web-sender.ts";

/** DR-0025: the React app's CSP. Same-origin scripts, styles and fonts; the nonce admits its entry script. */
export function spaCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

// DR-0060: what a LINKED session ("view and start") may not do. The server refuses these with 403 STEP_UP; the
// page then asks for the passkey ("Confirm with passkey"), which signs in again at the PASSKEY level. Sends,
// releases and refunds stay open: they only open the approve page, where the passkey signs every time.
export const PASSKEY_ONLY: ReadonlySet<string> = new Set([
  "POST /v1/me/username/challenge",
  "POST /v1/me/username",
  "PUT /v1/me/profile",
  "PUT /v1/me/images/:kind",
  "DELETE /v1/me/images/:kind",
  "POST /v1/me/link-code",
  "POST /v1/me/move/preview",
  "POST /v1/me/move/challenge",
  "POST /v1/me/move",
  "POST /v1/me/chats/challenge",
  "POST /v1/me/chats/:linkId/unlink",
  "POST /v1/me/agents",
  "POST /v1/me/agents/remove",
  "POST /v1/me/bridge",
  "POST /v1/me/gateway/prepare",
  "POST /v1/me/gateway/submit",
  "POST /v1/me/ramp",
  "POST /v1/me/trusted/challenge",
  "POST /v1/me/trusted/add",
  "POST /v1/me/trusted/remove",
  "POST /v1/me/email/start",
  "POST /v1/me/email/verify",
  "DELETE /v1/me/email",
]);

const toJson = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

export function registerMeRoutes(app: FastifyInstance, cp: ControlPlane): void {
  const tenantId = cp.payLinks?.tenantId;
  const wallet = cp.wallet;
  if (!tenantId || !wallet) return; // no deployment tenant or no wallets: no dashboard
  const sessions = new WebSessions(cp.pool, tenantId);
  const handoffs = new HandoffTokens(cp.material.commitmentKey);
  const senders = webSenders(cp, tenantId);
  const webAdapter = senders.adapter;
  const ensureWebSender = senders.ensure;
  const secure = cp.approvalOrigin.startsWith("https://");
  // Sign-in attempts: 30 a minute per client, 300 a minute for the whole server (audit run-2 F-24).
  const signIns = new ClientLimiter(30, 30 / 60);
  const clientOf = clientAddress(cp.clientIpHeader);

  const deny = (reply: FastifyReply, status: number, code: string, message: string) =>
    reply.code(status).send({ code, message });
  // DR-0041: the site, or during a domain move also the old host (where only passkeys made there work).
  const hostOf = (req: FastifyRequest) => rpOfOrigin(wallet.rp, req.headers.origin);
  const sameOrigin = (req: FastifyRequest) => hostOf(req) !== null;
  /** DR-0041: true on the old host during a domain move; nothing new (wallets, usernames) is made there. */
  const onOldHost = (req: FastifyRequest) => hostOf(req)?.rpId !== wallet.rp.rpId;
  /**
   * DR-0041, display only: which side of a domain move a page load is on. A browser sends no Origin header with a
   * same-origin GET, so this reads the Host header instead. The old host reaches this server through a proxy that
   * rewrites Host, so anything other than the new host counts as the old one. Never use this to allow an action.
   */
  const pageOnOldHost = (req: FastifyRequest) =>
    req.headers.origin !== undefined ? onOldHost(req) : req.hostname.split(":")[0] !== wallet.rp.rpId;
  const newHostOnly = (reply: FastifyReply) =>
    deny(reply, 409, "MOVED", `Passround has moved to ${cp.approvalOrigin}. Do this there.`);
  /** DR-0060: the stored session this request's cookie names (any level), or null. */
  const session = (req: FastifyRequest) => sessions.resolve(cookieValue(req.headers.cookie, ME_COOKIE));
  /** The signed-in wallet (any level). Routes that need the passkey level are listed in PASSKEY_ONLY. */
  const signedIn = async (req: FastifyRequest) => (await session(req))?.account ?? null;
  const device = (req: FastifyRequest) => deviceLabel(req.headers["user-agent"]);
  /** Starts a session and returns its cookie. A new sign-in ends this browser's old session (no fixation). */
  const newSessionCookie = async (
    req: FastifyRequest,
    account: Address,
    level: SessionLevel,
    provider: SessionProvider,
  ) => {
    await sessions.revoke(cookieValue(req.headers.cookie, ME_COOKIE));
    return meCookie(await sessions.issue(account, level, provider, device(req)), ME_SESSION_SECONDS, secure);
  };
  const startSession = async (
    req: FastifyRequest,
    reply: FastifyReply,
    account: Address,
    level: SessionLevel,
    provider: SessionProvider,
  ): Promise<void> => {
    // Returns nothing: a FastifyReply is thenable, so awaiting one waits for the response itself.
    reply.header("set-cookie", await newSessionCookie(req, account, level, provider));
  };

  app.addHook("preHandler", async (req, reply) => {
    if (!PASSKEY_ONLY.has(`${req.method} ${req.routeOptions.url}`)) return;
    const s = await session(req);
    // No session: the route answers 401 itself.
    if (s && s.level !== "PASSKEY")
      return reply
        .code(403)
        .send({ code: "STEP_UP", message: "Confirm with your passkey to do this. You signed in without it." });
  });

  app.get("/me", async (_req, reply) => {
    const nonce = newNonce();
    reply.header("cache-control", "no-store");
    // DR-0025: the React web app when it is built (apps/web/dist); the plain DR-0023 page otherwise.
    const spa = webAppHtml(nonce);
    if (spa) return reply.header("content-security-policy", spaCsp(nonce)).type("text/html; charset=utf-8").send(spa);
    reply.header("content-security-policy", cspFor(nonce));
    return reply.type("text/html; charset=utf-8").send(mePage(nonce));
  });
  // DR-0044: passround.example is now the public home, so the bare domain opens the web app instead of a 404.
  app.get("/", async (_req, reply) => reply.redirect("/me", 302));
  app.get<{ Params: { file: string } }>("/app/assets/:file", async (req, reply) => {
    const a = webAsset(req.params.file);
    if (!a) return reply.code(404).send({ code: "NOT_FOUND", message: "not found" });
    const out = pickEncoding(a, req.headers["accept-encoding"]);
    if (a.br) reply.header("vary", "accept-encoding");
    if (out.encoding) reply.header("content-encoding", out.encoding);
    return reply.header("cache-control", "public, max-age=31536000, immutable").type(a.type).send(out.body);
  });
  app.get("/assets/me.js", async (_req, reply) => reply.type("text/javascript; charset=utf-8").send(ME_JS));

  app.post("/v1/me/challenge", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (!signIns.take(clientOf(req)))
      return deny(reply, 429, "RATE_LIMITED", "Too many sign-in attempts. Wait a minute.");
    const ch = walletChallenge(cp.material, tenantId, WEB_SESSION_PLATFORM_KEY);
    return { token: ch.token, challenge: ch.challenge, rpId: hostOf(req)!.rpId };
  });

  app.post<{ Body: { token?: string; credentialId?: string; assertion?: Record<string, string> } }>(
    "/v1/me/session",
    async (req, reply) => {
      if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
      const b = req.body;
      if (!b?.token || !b.credentialId || !b.assertion)
        return deny(reply, 400, "INVALID_REQUEST", "token, credentialId and assertion required");
      try {
        const account = await proveWebSignIn(wallet, tenantId, {
          token: b.token,
          credentialId: b.credentialId,
          assertion: b.assertion as never,
        });
        await startSession(req, reply, account, "PASSKEY", "PASSKEY");
        return { ok: true };
      } catch (e) {
        if (e instanceof DomainError)
          return deny(reply, 401, "UNAUTHENTICATED", "That passkey could not sign you in. Use your Passround passkey.");
        throw e;
      }
    },
  );

  // ------------------------------------------------------------------ DR-0031: create a wallet on the website
  // Each website wallet is a sponsored deployment: a burst limit per client (10 an hour; 100 for the whole server,
  // audit run-2 F-24), and a server-wide cap per 24 hours counted from the database (a restart does not reset it).
  const webWalletBurst = new ClientLimiter(10, 10 / 3600);
  const dailyCap = cp.webWalletDailyCap ?? 0;
  /**
   * Security scan F21: claims one of today's website wallets before anything is deployed. The count and the claim
   * happen under one lock, so requests that arrive together cannot all pass, and a claim stays counted even when
   * the registration then fails.
   */
  const takeWebWalletSlot = async () =>
    withTenantTx(cp.pool, tenantId, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`web-wallet-cap:${tenantId}`]);
      const n = await c.query<{ n: string }>(
        `SELECT greatest(
           (SELECT count(*) FROM wallet_identities WHERE tenant_id = $1 AND channel = 'WEB' AND linked_via = 'SETUP'
              AND created_at > now() - interval '24 hours'),
           (SELECT count(*) FROM web_wallet_attempts WHERE tenant_id = $1 AND created_at > now() - interval '24 hours')
         )::text AS n`,
        [tenantId],
      );
      if (Number(n.rows[0]!.n) >= dailyCap) return false;
      await c.query("INSERT INTO web_wallet_attempts (tenant_id) VALUES ($1)", [tenantId]);
      return true;
    });
  const webWalletsLastDay = async () =>
    withTenantTx(cp.pool, tenantId, async (c) =>
      Number(
        // Security scan F21: attempts that passed the cap count too, whether or not their registration finished.
        (
          await c.query<{ n: string }>(
            `SELECT greatest(
               (SELECT count(*) FROM wallet_identities WHERE tenant_id = $1 AND channel = 'WEB' AND linked_via = 'SETUP'
                  AND created_at > now() - interval '24 hours'),
               (SELECT count(*) FROM web_wallet_attempts WHERE tenant_id = $1 AND created_at > now() - interval '24 hours')
             )::text AS n`,
            [tenantId],
          )
        ).rows[0]!.n,
      ),
    );

  /** Whether the website may create wallets right now (the sign-in page hides "create" when it may not). */
  app.get("/v1/public/wallet-setup", async (req, reply) => {
    reply.header("cache-control", "no-store");
    // DR-0041: never on the old host during a domain move.
    if (wallet.rp.legacy && pageOnOldHost(req)) return { open: false };
    return { open: dailyCap > 0 && (await webWalletsLastDay()) < dailyCap };
  });

  app.post("/v1/me/wallet/challenge", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (onOldHost(req)) return newHostOnly(reply);
    if (dailyCap <= 0) return deny(reply, 403, "FORBIDDEN", "Wallets are created from a chat app for now.");
    const webKey = randomBytes(16).toString("hex");
    const ch = walletChallenge(cp.material, tenantId, webWalletPlatformKey(webKey));
    return { ...ch, webKey, rpId: wallet.rp.rpId, userName: "Passround wallet" };
  });

  app.post<{ Body: { webKey?: string; token?: string; registration?: Record<string, unknown> } }>(
    "/v1/me/wallet",
    async (req, reply) => {
      if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
      if (onOldHost(req)) return newHostOnly(reply);
      if (dailyCap <= 0) return deny(reply, 403, "FORBIDDEN", "Wallets are created from a chat app for now.");
      const b = req.body;
      if (!b || !/^[0-9a-f]{32}$/.test(b.webKey ?? "") || !b.token || !b.registration)
        return deny(reply, 400, "INVALID_REQUEST", "webKey, token and registration required");
      if (!webWalletBurst.take(clientOf(req)) || !(await takeWebWalletSlot()))
        return deny(
          reply,
          429,
          "RATE_LIMITED",
          "Too many new wallets right now. Try again later, or start in a chat app.",
        );
      try {
        const view = await registerWallet(wallet, tenantId, {
          senderAlias: webWalletAlias(b.webKey!),
          platformKey: webWalletPlatformKey(b.webKey!),
          token: b.token,
          registration: b.registration as never,
        });
        // The passkey was just proven by its registration, so the new wallet is signed in.
        await startSession(req, reply, view.account, "PASSKEY", "PASSKEY");
        return reply.code(201).send(toJson({ account: view.account }));
      } catch (e) {
        if (e instanceof DomainError) return deny(reply, e.code === "DUPLICATE_EVENT" ? 409 : 401, e.code, e.message);
        throw e;
      }
    },
  );

  // DR-0031: a username for the signed-in wallet; its passkey signs a challenge in the username scope.
  const usernameTries = new TokenBucket(20, 20 / 3600);
  app.post("/v1/me/username/challenge", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (onOldHost(req)) return newHostOnly(reply);
    if (!(await signedIn(req))) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const ch = walletChallenge(cp.material, tenantId, WEB_USERNAME_PLATFORM_KEY);
    return { token: ch.token, challenge: ch.challenge, rpId: hostOf(req)!.rpId };
  });
  app.post<{
    Body: { username?: string; token?: string; credentialId?: string; assertion?: Record<string, string> };
  }>("/v1/me/username", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (onOldHost(req)) return newHostOnly(reply);
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    if (!usernameTries.take(account)) return deny(reply, 429, "RATE_LIMITED", "Too many tries. Wait a few minutes.");
    const b = req.body;
    if (!b?.token || !b.credentialId || !b.assertion)
      return deny(reply, 400, "INVALID_REQUEST", "token, credentialId and assertion required");
    try {
      const r = await claimUsername(wallet, tenantId, {
        account,
        platformKey: WEB_USERNAME_PLATFORM_KEY,
        proof: { token: b.token, credentialId: b.credentialId, assertion: b.assertion as never },
        handle: String(b.username ?? ""),
      });
      return reply.code(201).send({ username: r.display });
    } catch (e) {
      if (e instanceof DomainError) {
        const status = e.code === "INVALID_REQUEST" ? 400 : e.code === "APPROVAL_REQUIRED" ? 401 : 409;
        return deny(reply, status, e.code, e.message);
      }
      throw e;
    }
  });

  // DR-0060: sign in with a linked chat account or an email code; the email link; signed-in devices.
  registerSignInRoutes(app, cp, {
    tenantId,
    sessions,
    session,
    sameOrigin,
    clientOf,
    secure,
    deny,
    newSessionCookie,
    device,
  });

  app.post("/v1/me/logout", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    await sessions.revoke(cookieValue(req.headers.cookie, ME_COOKIE));
    reply.header("set-cookie", meCookie("", 0, secure));
    return { ok: true };
  });

  // The dashboard's balance is display only (no decision reads it), so one chain read per wallet is reused for a
  // few seconds; that removes an RPC round trip from most page loads. Failures are not cached.
  const BALANCE_TTL_MS = 5_000;
  const balances = new Map<string, { at: number; minor: string }>();
  const displayBalance = async (account: Address): Promise<string | null> => {
    const hit = balances.get(account);
    if (hit && Date.now() - hit.at < BALANCE_TTL_MS) return hit.minor;
    const minor = await wallet.reader.usdcBalance(account).catch(() => null);
    if (minor === null) return null;
    balances.delete(account);
    balances.set(account, { at: Date.now(), minor: String(minor) });
    if (balances.size > 1_000) balances.delete(balances.keys().next().value!); // oldest first
    return String(minor);
  };

  app.get("/v1/me", async (req, reply) => {
    const s = await session(req);
    const account = s?.account ?? null;
    reply.header("cache-control", "no-store");
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const [profile, balance, extra] = await Promise.all([
      walletProfile(cp.pool, tenantId, account),
      displayBalance(account),
      withTenantTx(cp.pool, tenantId, async (c) => ({
        text: await walletProfileText(c, tenantId, account),
        stats: await walletStats(c, tenantId, account),
        images: await walletImageVersions(c, tenantId, account),
        movedTo: wallet.rp.legacy ? await movedWalletOf(c, tenantId, account) : null,
      })),
    ]);
    return toJson({
      account,
      username: profile.username ? displayUsername(profile.username) : null,
      usdcBalanceMinor: balance,
      network: wallet.network,
      chats: profile.identities.map((x) => ({
        linkId: x.linkId,
        channel: x.channel,
        linkedVia: x.linkedVia,
        linkedAt: x.linkedAt,
      })),
      // DR-0025
      displayName: extra.text.displayName,
      bio: extra.text.bio,
      stats: extra.stats,
      // DR-0027
      avatarVersion: extra.images.avatar,
      bannerVersion: extra.images.banner,
      // DR-0060: how this session signed in; LINKED pages offer "Confirm with passkey" before locked actions.
      session: { level: s!.level, provider: s!.provider },
      // DR-0041: during a domain move, where this wallet stands.
      move: wallet.rp.legacy
        ? {
            newOrigin: wallet.rp.origin,
            oldOrigin: wallet.rp.legacy.origin,
            onOldHost: pageOnOldHost(req),
            movedTo: extra.movedTo,
          }
        : null,
    });
  });

  app.get<{
    Querystring: { before?: string; tab?: string; sort?: string; channel?: string; offset?: string };
  }>("/v1/me/activity", async (req, reply) => {
    const account = await signedIn(req);
    reply.header("cache-control", "no-store");
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const q = req.query;
    const before = q.before ? new Date(String(q.before)) : undefined;
    if (before && Number.isNaN(before.getTime())) return deny(reply, 400, "INVALID_REQUEST", "bad cursor");
    const tab = (q.tab ?? "all") as ActivityTab;
    const sort = (q.sort ?? "latest") as ActivitySort;
    if (!["all", "sent", "received", "pending"].includes(tab) || !["latest", "biggest", "oldest"].includes(sort))
      return deny(reply, 400, "INVALID_REQUEST", "bad filter");
    const channel = q.channel ? String(q.channel).toUpperCase() : undefined;
    // DR-0067: "chain" lists the USDC that reached this wallet outside Passround.
    if (channel && channel !== "CHAIN" && !Object.hasOwn(CHANNEL_CODES, channel))
      return deny(reply, 400, "INVALID_REQUEST", "bad channel");
    const offset = q.offset ? Number(q.offset) : 0;
    if (!Number.isInteger(offset) || offset < 0) return deny(reply, 400, "INVALID_REQUEST", "bad offset");
    return toJson(
      await withTenantTx(cp.pool, tenantId, (c) =>
        walletActivity(c, tenantId, account, {
          before,
          limit: 20,
          tab,
          sort,
          channel,
          offset,
          recipientLabel: (mappingId) => recipientAliasLabel(c, new TenantKeys(cp.material, tenantId), mappingId),
        }),
      ),
    );
  });

  // ------------------------------------------------------------------ DR-0025: the web app
  app.get<{ Params: { intentId: string } }>("/v1/me/payments/:intentId", async (req, reply) => {
    const account = await signedIn(req);
    reply.header("cache-control", "no-store");
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const id = String(req.params.intentId).toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(id)) return deny(reply, 404, "NOT_FOUND", "not found");
    const d = await withTenantTx(cp.pool, tenantId, (c) => walletPayment(c, tenantId, account, id as Hex));
    return d ? toJson(d) : deny(reply, 404, "NOT_FOUND", "not found");
  });

  /**
   * DR-0036: one tap from the website's Activity to release (or refund) a held payment this wallet sent, from
   * whichever chat it was sent. Returns a one-step link to the release or refund page; the passkey signs there.
   */
  app.post<{ Params: { intentId: string }; Body: { action?: string } }>(
    "/v1/me/payments/:intentId/act",
    async (req, reply) => {
      if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
      const account = await signedIn(req);
      if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
      const id = String(req.params.intentId).toLowerCase();
      const action = String(req.body?.action ?? "");
      if (!/^0x[0-9a-f]{64}$/.test(id) || (action !== "release" && action !== "refund"))
        return deny(reply, 400, "INVALID_REQUEST", "intent and action (release or refund) required");
      const intent = await withTenantTx(cp.pool, tenantId, (c) => getIntent(c, tenantId, id as Hex));
      // Only the wallet that sent it, and only in the state the action needs (the chain checks again).
      if (!intent || getAddress(intent.terms.sender) !== getAddress(account))
        return deny(reply, 404, "NOT_FOUND", "not found");
      const want = action === "release" ? "RELEASABLE" : "REFUNDABLE";
      if (intent.state !== want)
        return deny(
          reply,
          409,
          "INVALID_STATE",
          action === "release" ? "Nothing to release yet." : "Not refundable (yet).",
        );
      const adapter = await webAdapter();
      if (!adapter) return deny(reply, 503, "UNSUPPORTED_CHANNEL_ACTION", "The website is not set up for this yet.");
      const platformId = await ensureWebSender(account);
      const token = handoffs.issue({
        t: tenantId,
        a: adapter,
        c: "WEB",
        u: platformId,
        al: [`${ALIAS_PREFIX.WEB}:id:${platformId}`],
        p: action,
        r: id,
      });
      return toJson({ url: `${cp.approvalOrigin}/${action}/${id}?adapter=${adapter}#h=${token}` });
    },
  );

  app.put<{ Body: { displayName?: string; bio?: string } }>("/v1/me/profile", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const p = await withTenantTx(cp.pool, tenantId, (c) =>
      setWalletProfileText(c, tenantId, account, { displayName: req.body?.displayName, bio: req.body?.bio }),
    );
    return toJson(p);
  });

  // Who a username is, before sending (the Send sheet shows a verified chip). Session only; rate-limited.
  const lookups = new TokenBucket(60, 1);
  app.get<{ Querystring: { to?: string } }>("/v1/me/recipient", async (req, reply) => {
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    if (!lookups.take(account)) return deny(reply, 429, "RATE_LIMITED", "Slow down a little.");
    // DR-0032: `@name`, `@name.arc` and `name@arc` all name the Passround username.
    const ref = parseRecipient(String(req.query.to ?? "").trim());
    const handle = ref?.kind === "USERNAME" ? ref.handle : null;
    if (!handle) return deny(reply, 400, "INVALID_REQUEST", "not a username");
    const r = await withTenantTx(cp.pool, tenantId, async (c) => {
      const w = await walletOfUsername(c, tenantId, handle);
      return w ? { w, text: await walletProfileText(c, tenantId, w) } : null;
    });
    if (!r) return deny(reply, 404, "NOT_FOUND", "No Passround user with that username.");
    return toJson({
      username: displayUsername(handle),
      displayName: r.text.displayName,
      walletShort: `${r.w.slice(0, 6)}…${r.w.slice(-4)}`,
      self: r.w === account,
    });
  });

  // DR-0030: the official Passround chat accounts, so people can tell the real bots from look-alikes.
  // DR-0049: what the website shows a signed-out visitor before the mainnet launch.
  app.get("/v1/public/site", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=60");
    return { comingSoon: cp.siteComingSoon ?? false };
  });

  app.get("/v1/public/channels", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return { channels: cp.officialChannels ?? [] };
  });

  // The public face of a username: name, bio, short wallet and ways to pay. Never balances or payments.
  app.get<{ Params: { handle: string } }>("/v1/public/profile/:handle", async (req, reply) => {
    const raw = String(req.params.handle ?? "")
      .replace(/^@/, "")
      .replace(/\.arc$/i, "");
    const handle = claimableHandle(raw);
    if (!handle) return deny(reply, 404, "NOT_FOUND", "No Passround user with that username.");
    const r = await withTenantTx(cp.pool, tenantId, async (c) => {
      const w = await walletOfUsername(c, tenantId, handle);
      return w
        ? { w, text: await walletProfileText(c, tenantId, w), images: await walletImageVersions(c, tenantId, w) }
        : null;
    });
    if (!r) return deny(reply, 404, "NOT_FOUND", "No Passround user with that username.");
    return toJson({
      username: displayUsername(handle),
      handle,
      avatarVersion: r.images.avatar,
      bannerVersion: r.images.banner,
      displayName: r.text.displayName,
      bio: r.text.bio,
      walletShort: `${r.w.slice(0, 6)}…${r.w.slice(-4)}`,
      telegramBot: cp.telegram?.botUsername ?? null,
      whatsappNumber: cp.payLinks?.whatsappNumber ?? null,
    });
  });

  // ------------------------------------------------------------------ DR-0028: link and unlink chat apps
  const linkCodes = new TokenBucket(10, 10 / 600); // per wallet: 10 codes, refilling one a minute

  /** A link code to type into a new chat app; that chat still needs this wallet's passkey to use it. */
  app.post("/v1/me/link-code", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    if (!linkCodes.take(account)) return deny(reply, 429, "RATE_LIMITED", "Too many codes. Wait a minute.");
    const r = await issueWebLinkCode(wallet, tenantId, account);
    return {
      ...r,
      telegramBot: cp.telegram?.botUsername ?? null,
      whatsappNumber: cp.payLinks?.whatsappNumber ?? null,
    };
  });

  // ------------------------------------------------------------------ DR-0041: move to the new address
  // On the new host the new wallet gets a move code (its link code, above). On the old host, signed in with the old
  // wallet, the person previews the move, then signs it with the old wallet's passkey. The old wallet's USDC goes
  // first with an ordinary payment ("Send" to the new wallet's address), approved with the same passkey.
  const moveTries = new TokenBucket(20, 20 / 3600);
  const oldHostSession = async (req: FastifyRequest, reply: FastifyReply): Promise<Address | null> => {
    if (!sameOrigin(req)) {
      void deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
      return null;
    }
    if (!wallet.rp.legacy || !onOldHost(req)) {
      void deny(
        reply,
        409,
        "NOT_OLD_HOST",
        "Moving happens on the old Passround address, signed in with the old wallet.",
      );
      return null;
    }
    const account = await signedIn(req);
    if (!account) void deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    return account;
  };
  app.post<{ Body: { moveCode?: string } }>("/v1/me/move/preview", async (req, reply) => {
    const account = await oldHostSession(req, reply);
    if (!account) return reply;
    if (!moveTries.take(account)) return deny(reply, 429, "RATE_LIMITED", "Too many tries. Wait a few minutes.");
    try {
      return toJson(await previewWalletMove(wallet, tenantId, { from: account, moveCode: req.body?.moveCode }));
    } catch (e) {
      if (e instanceof DomainError) return deny(reply, 400, e.code, e.message);
      throw e;
    }
  });
  app.post("/v1/me/move/challenge", async (req, reply) => {
    const account = await oldHostSession(req, reply);
    if (!account) return reply;
    const ch = walletChallenge(cp.material, tenantId, WEB_MOVE_PLATFORM_KEY);
    return { token: ch.token, challenge: ch.challenge, rpId: hostOf(req)!.rpId };
  });
  app.post<{
    Body: { moveCode?: string; token?: string; credentialId?: string; assertion?: Record<string, string> };
  }>("/v1/me/move", async (req, reply) => {
    const account = await oldHostSession(req, reply);
    if (!account) return reply;
    const b = req.body;
    if (!b?.token || !b.credentialId || !b.assertion)
      return deny(reply, 400, "INVALID_REQUEST", "moveCode, token, credentialId and assertion required");
    if (!moveTries.take(account)) return deny(reply, 429, "RATE_LIMITED", "Too many tries. Wait a few minutes.");
    try {
      const r = await moveToNewWallet(wallet, tenantId, {
        from: account,
        moveCode: b.moveCode,
        proof: { token: b.token, credentialId: b.credentialId, assertion: b.assertion as never },
      });
      return toJson({
        moved: true,
        from: r.from,
        to: r.to,
        chats: r.chats,
        username: r.username ? displayUsername(r.username) : null,
        newOrigin: wallet.rp.origin,
      });
    } catch (e) {
      if (e instanceof DomainError)
        return deny(
          reply,
          e.code === "POLICY_DENIED" ? 409 : e.code === "APPROVAL_REQUIRED" ? 401 : 400,
          e.code,
          e.message,
        );
      throw e;
    }
  });

  /** A passkey challenge for unlinking only (its own scope: a sign-in response cannot be replayed here). */
  app.post("/v1/me/chats/challenge", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const ch = walletChallenge(cp.material, tenantId, WEB_UNLINK_PLATFORM_KEY);
    return { token: ch.token, challenge: ch.challenge, rpId: hostOf(req)!.rpId };
  });

  /** Unlinks one chat from this wallet, approved by this wallet's passkey. The last chat cannot be unlinked. */
  app.post<{
    Params: { linkId: string };
    Body: { token?: string; credentialId?: string; assertion?: Record<string, string> };
  }>("/v1/me/chats/:linkId/unlink", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const b = req.body;
    if (!b?.token || !b.credentialId || !b.assertion)
      return deny(reply, 400, "INVALID_REQUEST", "token, credentialId and assertion required");
    try {
      const r = await unlinkIdentity(wallet, tenantId, {
        platformKey: WEB_UNLINK_PLATFORM_KEY,
        proof: { token: b.token, credentialId: b.credentialId, assertion: b.assertion as never },
        linkId: req.params.linkId,
        expectAccount: account,
      });
      // DR-0060: an app no longer linked can no longer sign this wallet in; end its sessions too.
      const still = new Set((await walletProfile(cp.pool, tenantId, account)).identities.map((i) => i.channel));
      for (const p of ["TELEGRAM", "X", "DISCORD"] as const) if (!still.has(p)) await sessions.revokeAll(account, p);
      return { remaining: r.remaining };
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      if (e.code === "NOT_FOUND") return deny(reply, 404, "NOT_FOUND", "That chat is not linked to this wallet.");
      if (e.code === "POLICY_DENIED") return deny(reply, 409, "POLICY_DENIED", e.message);
      return deny(reply, 401, "UNAUTHENTICATED", "That passkey did not approve it. Use your Passround passkey.");
    }
  });

  // ------------------------------------------------------------------ DR-0033: trusted people
  /** `@name`, `@name.arc`, `name@arc` or a 0x address of a wallet that joined Passround; null for anyone else. */
  const trustTarget = async (
    raw: string,
  ): Promise<{ wallet: Address; handle: string | null; displayName: string } | null> => {
    const t = raw.trim();
    const ref = parseRecipient(t);
    return withTenantTx(
      cp.pool,
      tenantId,
      async (c): Promise<{ wallet: Address; handle: string | null; displayName: string } | null> => {
        let w: Address | null = null;
        if (ref?.kind === "USERNAME") w = await walletOfUsername(c, tenantId, ref.handle);
        else if (ref?.kind === "ADDRESS" && /^0x[0-9a-fA-F]{40}$/.test(t)) {
          // A mixed-case address must carry a valid checksum, as everywhere else.
          if (t !== t.toLowerCase() && t.slice(2) !== t.slice(2).toUpperCase() && getAddress(t) !== t) return null;
          w = getAddress(t);
          if (!(await isPassroundWallet(c, tenantId, w))) return null;
        }
        if (!w) return null;
        const handle = await usernameOfWallet(c, tenantId, w);
        return { wallet: w, handle, displayName: (await walletProfileText(c, tenantId, w)).displayName };
      },
    );
  };

  /** The people this wallet trusted at a release: who (as paid), the wallet, and whether that wallet still holds. */
  app.get("/v1/me/trusted", async (req, reply) => {
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const people = await withTenantTx(cp.pool, tenantId, async (c) => {
      const k = new TenantKeys(cp.material, tenantId);
      const out = [];
      for (const t of await trustedOf(c, tenantId, account)) {
        const who = await connectedRecipient(c, k, t.mappingId);
        const m = await getMapping(c, tenantId, t.mappingId);
        out.push({
          id: t.mappingId,
          name: who.name,
          app: who.app,
          walletShort: `${t.wallet.slice(0, 6)}…${t.wallet.slice(-4)}`,
          trustedAt: t.trustedAt,
          // A changed binding ends the trust by itself: payments are reserved again until trusted at a release.
          current: !!m && m.status === "ACTIVE" && m.wallet === t.wallet && m.version.toString() === t.bindingVersion,
        });
      }
      // Trusted on the website by username or address: every app name or number bound to that wallet.
      for (const t of await trustedWalletsOf(c, tenantId, account)) {
        const handle = await usernameOfWallet(c, tenantId, t.wallet);
        out.push({
          id: t.wallet,
          name: handle ? displayUsername(handle) : null,
          app: "Passround",
          walletShort: `${t.wallet.slice(0, 6)}…${t.wallet.slice(-4)}`,
          trustedAt: t.trustedAt,
          current: true,
        });
      }
      return out;
    });
    return toJson({ people });
  });

  /** Who `to` (`@name`, `@name.arc` or a 0x wallet) is, before trusting them. Only wallets that joined Passround. */
  app.get<{ Querystring: { to?: string } }>("/v1/me/trusted/lookup", async (req, reply) => {
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    if (!lookups.take(account)) return deny(reply, 429, "RATE_LIMITED", "Slow down a little.");
    const found = await trustTarget(String(req.query.to ?? ""));
    if (!found) return deny(reply, 404, "NOT_FOUND", "Nobody on Passround has that username or wallet.");
    return toJson({
      wallet: found.wallet,
      walletShort: `${found.wallet.slice(0, 6)}…${found.wallet.slice(-4)}`,
      username: found.handle ? displayUsername(found.handle) : null,
      displayName: found.displayName,
      self: found.wallet === account,
    });
  });

  app.post("/v1/me/trusted/challenge", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (!(await signedIn(req))) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const ch = walletChallenge(cp.material, tenantId, WEB_TRUST_PLATFORM_KEY);
    return { token: ch.token, challenge: ch.challenge, rpId: hostOf(req)!.rpId };
  });

  /** Trusts someone who already joined Passround, approved with the signed-in wallet's passkey (it adds a permission). */
  app.post<{ Body: { to?: string; token?: string; credentialId?: string; assertion?: Record<string, string> } }>(
    "/v1/me/trusted/add",
    async (req, reply) => {
      if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
      const account = await signedIn(req);
      if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
      const b = req.body;
      if (!b?.token || !b.credentialId || !b.assertion)
        return deny(reply, 400, "INVALID_REQUEST", "token, credentialId and assertion required");
      const found = await trustTarget(String(b.to ?? ""));
      if (!found) return deny(reply, 404, "NOT_FOUND", "Nobody on Passround has that username or wallet.");
      try {
        await trustWalletWithPasskey(wallet, tenantId, {
          account,
          proof: { token: b.token, credentialId: b.credentialId, assertion: b.assertion as never },
          wallet: found.wallet,
        });
        return reply.code(201).send({ trusted: true });
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        const status = e.code === "INVALID_REQUEST" ? 400 : e.code === "NOT_FOUND" ? 404 : 401;
        return deny(reply, status, e.code, e.message);
      }
    },
  );

  /** Stops trusting someone. It only takes a permission away, so the signed-in session is enough. */
  app.post<{ Body: { id?: string } }>("/v1/me/trusted/remove", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const id = String(req.body?.id ?? "");
    const isWallet = /^0x[0-9a-fA-F]{40}$/.test(id);
    if (!isWallet && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
      return deny(reply, 400, "INVALID_REQUEST", "id required");
    const removed = await withTenantTx(cp.pool, tenantId, (c) =>
      isWallet ? untrustWallet(c, tenantId, account, getAddress(id)) : untrustRecipient(c, tenantId, account, id),
    );
    if (!removed) return deny(reply, 404, "NOT_FOUND", "Not in your trusted people.");
    return { removed: true };
  });

  // ------------------------------------------------------------------ DR-0027: profile picture and banner
  // Raw image bodies (only these three types) get their own size limit; JSON keeps the server's 64 KiB.
  app.addContentTypeParser(
    ["image/png", "image/jpeg", "image/webp"],
    { parseAs: "buffer", bodyLimit: WALLET_IMAGE_MAX_BYTES.banner },
    (_req, body, done) => done(null, body),
  );
  const uploads = new TokenBucket(20, 20 / 3600); // per wallet: 20 uploads, refilling 20 an hour
  const imageKind = (k: string): WalletImageKind | null =>
    (WALLET_IMAGE_KINDS as readonly string[]).includes(k) ? (k as WalletImageKind) : null;
  /** An image response that can only ever be an image: exact type, no sniffing, no scripts, no framing. */
  const sendImage = (
    req: FastifyRequest,
    reply: FastifyReply,
    img: { contentType: string; bytes: Buffer; version: string },
    cache: string,
  ) => {
    const etag = `"${img.version}"`;
    reply
      .header("cache-control", cache)
      .header("etag", etag)
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .header("cross-origin-resource-policy", "same-origin")
      .header("content-disposition", "inline");
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    return reply.type(img.contentType).send(img.bytes);
  };

  app.put<{ Params: { kind: string }; Body: Buffer }>(
    "/v1/me/images/:kind",
    { bodyLimit: WALLET_IMAGE_MAX_BYTES.banner },
    async (req, reply) => {
      if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
      const account = await signedIn(req);
      if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
      const kind = imageKind(req.params.kind);
      if (!kind) return deny(reply, 404, "NOT_FOUND", "not found");
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0)
        return deny(reply, 415, "UNSUPPORTED_MEDIA_TYPE", "Upload a PNG, JPEG or WebP image.");
      if (body.length > WALLET_IMAGE_MAX_BYTES[kind])
        return deny(
          reply,
          413,
          "TOO_LARGE",
          `That image is too large (max ${WALLET_IMAGE_MAX_BYTES[kind] / 1024} KB).`,
        );
      const type = sniffImage(body);
      if (!type) return deny(reply, 415, "UNSUPPORTED_MEDIA_TYPE", "Upload a PNG, JPEG or WebP image.");
      if (!uploads.take(account)) return deny(reply, 429, "RATE_LIMITED", "Too many uploads. Try again later.");
      const sha = createHash("sha256").update(body).digest();
      await withTenantTx(cp.pool, tenantId, (c) => setWalletImage(c, tenantId, account, kind, type, body, sha));
      return { kind, version: sha.toString("hex").slice(0, 16) };
    },
  );

  app.delete<{ Params: { kind: string } }>("/v1/me/images/:kind", async (req, reply) => {
    if (!sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const kind = imageKind(req.params.kind);
    if (!kind) return deny(reply, 404, "NOT_FOUND", "not found");
    await withTenantTx(cp.pool, tenantId, (c) => deleteWalletImage(c, tenantId, account, kind));
    return reply.code(204).send();
  });

  app.get<{ Params: { kind: string } }>("/v1/me/images/:kind", async (req, reply) => {
    const account = await signedIn(req);
    if (!account) return deny(reply, 401, "UNAUTHENTICATED", "Sign in with your passkey.");
    const kind = imageKind(req.params.kind);
    const img = kind && (await withTenantTx(cp.pool, tenantId, (c) => walletImage(c, tenantId, account, kind)));
    if (!img) return deny(reply, 404, "NOT_FOUND", "not found");
    return sendImage(req, reply, img, "private, no-cache");
  });

  app.get<{ Params: { handle: string; kind: string } }>("/v1/public/profile/:handle/:kind", async (req, reply) => {
    const kind = imageKind(req.params.kind);
    const handle = claimableHandle(
      String(req.params.handle ?? "")
        .replace(/^@/, "")
        .replace(/\.arc$/i, ""),
    );
    if (!kind || !handle) return deny(reply, 404, "NOT_FOUND", "not found");
    const img = await withTenantTx(cp.pool, tenantId, async (c) => {
      const w = await walletOfUsername(c, tenantId, handle);
      return w ? walletImage(c, tenantId, w, kind) : null;
    });
    if (!img) return deny(reply, 404, "NOT_FOUND", "not found");
    return sendImage(req, reply, img, "public, max-age=300");
  });

  // TODO(M07): the web give sheet replaces the lifted "send from the web" route (it parsed chat text commands).
}
