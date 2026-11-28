// DR-0060: website sign-in with a linked chat account (Telegram, X, Discord) and the "Signed-in devices" list.
// Email sign-in and email linking were removed in the lift (no email in Passround v0.1). Every sign-in here gives a LINKED session ("view and start"); me-routes.ts refuses
// a LINKED session on every route listed in PASSKEY_ONLY. Nothing here moves money or creates a wallet or a link.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Address } from "viem";
import { TenantKeys } from "@passround/domain";
import { BotApiClient } from "@passround/telegram";
import type { ControlPlane } from "./controlplane.ts";
import { ClientLimiter } from "./client-limit.ts";

import { cookieValue, meCookie, type SessionProvider, type WebSession, type WebSessions } from "./me.ts";
import {
  linkedWalletOf,
  noticeTargetsOf,
  OAuthSignIn,
  providerAlias,
  providerOfChannel,
  signInNotice,
  SIGN_IN_STATE_COOKIE,
  STATE_SECONDS,
  verifyTelegramLogin,
} from "./sign-in.ts";

export interface SignInRouteContext {
  tenantId: string;
  sessions: WebSessions;
  session: (req: FastifyRequest) => Promise<WebSession | null>;
  sameOrigin: (req: FastifyRequest) => boolean;
  clientOf: (req: FastifyRequest) => string;
  secure: boolean;
  deny: (reply: FastifyReply, status: number, code: string, message: string) => FastifyReply;
  /** Starts a session and returns its cookie (the caller sets it). */
  newSessionCookie: (
    req: FastifyRequest,
    account: Address,
    level: "PASSKEY" | "LINKED",
    provider: SessionProvider,
  ) => Promise<string>;
  device: (req: FastifyRequest) => string;
}

const NOTICE_WAIT_MS = 4000;

export function registerSignInRoutes(app: FastifyInstance, cp: ControlPlane, x: SignInRouteContext): void {
  const cfg = cp.signIn ?? { telegram: null, x: null, discord: null, email: false };
  const oauth = new OAuthSignIn(cp.pool, cp.material, x.tenantId, cfg, cp.approvalOrigin);
  const keys = () => new TenantKeys(cp.material, x.tenantId);
  // Sign-in attempts: 20 a minute per client. Codes: one email a minute per address, 5 an hour per client.
  // Security scan F24: the shared ceilings are far above what one client gets, so a handful of clients (an IPv6
  // block is keyed by its /64) cannot empty them for everyone. Emails stay bounded per address (10 a day, F23).
  const attempts = new ClientLimiter(20, 20 / 60, 50);
  const { deny } = x;

  /** Tells the wallet's other chats about a new sign-in. */
  const notify = async (account: Address, provider: SessionProvider, device: string) => {
    const text = signInNotice(provider, device);
    const work = (async () => {
      const targets = await noticeTargetsOf(cp.pool, cp.material, x.tenantId, account);
      const sends: Promise<unknown>[] = [];
      for (const t of targets) {
        if (providerOfChannel(t.channel) === provider) continue;
        if (t.channel === "TELEGRAM" && cp.telegram)
          sends.push(new BotApiClient(cp.telegram.botToken, cp.telegram.apiBase).sendMessage(t.to, text));
        // TODO(M08): other chat channels get the notice once their adapters return.
      }
      await Promise.allSettled(sends);
    })().catch(() => {});
    await Promise.race([work, new Promise((r) => setTimeout(r, NOTICE_WAIT_MS))]);
  };

  /** Where the sign-in page goes after an X or Discord sign-in: back to /me, with a reason when it failed. */
  const back = (reply: FastifyReply, cookies: string[], outcome?: "not_linked" | "failed" | "cancelled") => {
    reply.header("set-cookie", cookies);
    reply.header("cache-control", "no-store");
    return reply.redirect(outcome ? `/me?signin=${outcome}` : "/me", 302);
  };
  const stateCookie = (value: string, maxAge: number) =>
    [
      `${SIGN_IN_STATE_COOKIE}=${value}`,
      "Path=/v1/me/sign-in",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAge}`,
      ...(x.secure ? ["Secure"] : []),
    ].join("; ");

  // ---------------------------------------------------------------- what the sign-in page offers

  app.get("/v1/public/sign-in", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=60");
    return {
      // The bot id is the public number before ":" in the token; Telegram's sign-in page needs it.
      telegram: cfg.telegram ? { bot: cfg.telegram.botUsername, botId: cfg.telegram.botToken.split(":")[0] } : null,
      x: Boolean(cfg.x),
      discord: Boolean(cfg.discord),
      email: false,
    };
  });

  // ---------------------------------------------------------------- Telegram Login Widget

  // Security scan 2026-11-26 F4 (login CSRF): Telegram's sign-in has no state, so any page could send a browser to
  // /me#tgAuthResult=<someone else's signed login> and the site would sign it in to that wallet. A sign-in now has to
  // be started from the site itself (a same-origin POST), which sets a short-lived HttpOnly cookie that only this
  // server can make; the finish needs it and clears it.
  const tgStateValue = (exp: number) => `${exp}.${keys().commit("Passround.TelegramSignIn.v1", String(exp)).slice(2)}`;
  const tgStateValid = (value: string | undefined) => {
    const m = /^(\d{10})\.([0-9a-f]{64})$/.exec(value ?? "");
    if (!m || Number(m[1]) < Math.floor(Date.now() / 1000)) return false;
    const want = Buffer.from(tgStateValue(Number(m[1])));
    const got = Buffer.from(value!);
    return want.length === got.length && timingSafeEqual(want, got);
  };

  app.post("/v1/me/sign-in/telegram/start", async (req, reply) => {
    if (!x.sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (!cfg.telegram) return deny(reply, 404, "NOT_FOUND", "Telegram sign-in is not on.");
    reply.header("set-cookie", stateCookie(tgStateValue(Math.floor(Date.now() / 1000) + STATE_SECONDS), STATE_SECONDS));
    reply.header("cache-control", "no-store");
    return { ok: true };
  });

  app.post<{ Body: Record<string, unknown> }>("/v1/me/sign-in/telegram", async (req, reply) => {
    if (!x.sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    if (!cfg.telegram) return deny(reply, 404, "NOT_FOUND", "Telegram sign-in is not on.");
    if (!attempts.take(x.clientOf(req)))
      return deny(reply, 429, "RATE_LIMITED", "Too many sign-in attempts. Wait a minute.");
    if (!tgStateValid(cookieValue(req.headers.cookie, SIGN_IN_STATE_COOKIE)))
      return deny(
        reply,
        403,
        "FORBIDDEN",
        "Start the Telegram sign-in from the Passround sign-in page, then try again.",
      );
    const id = verifyTelegramLogin(cfg.telegram.botToken, req.body ?? {});
    if (!id) return deny(reply, 401, "UNAUTHENTICATED", "Telegram could not confirm that sign-in. Try again.");
    const account = await linkedWalletOf(cp.pool, cp.material, x.tenantId, providerAlias(keys(), "TELEGRAM", id));
    if (!account)
      return deny(
        reply,
        404,
        "NOT_LINKED",
        "This Telegram account is not linked to a Passround wallet. Sign in with your passkey, or link it from a chat first.",
      );
    reply.header("set-cookie", [await x.newSessionCookie(req, account, "LINKED", "TELEGRAM"), stateCookie("", 0)]);
    await notify(account, "TELEGRAM", x.device(req));
    return { ok: true, level: "LINKED" };
  });

  // ---------------------------------------------------------------- X and Discord (OAuth 2.0)

  for (const [slug, p] of [
    ["x", "X"],
    ["discord", "DISCORD"],
  ] as const) {
    const on = () => (p === "X" ? cfg.x : cfg.discord) !== null;

    // A plain link from the sign-in page. It only starts a sign-in, so it needs no Origin check.
    app.get(`/v1/me/sign-in/${slug}/start`, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!on()) return reply.redirect("/me?signin=failed", 302);
      if (!attempts.take(x.clientOf(req))) return reply.redirect("/me?signin=failed", 302);
      const { url, state } = await oauth.begin(p);
      reply.header("set-cookie", stateCookie(state, STATE_SECONDS));
      return reply.redirect(url, 302);
    });

    app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
      `/v1/me/sign-in/${slug}/callback`,
      async (req, reply) => {
        const clear = stateCookie("", 0);
        if (!on()) return back(reply, [clear], "failed");
        const q = req.query ?? {};
        if (q.error) return back(reply, [clear], "cancelled");
        // The state must be the one this browser started (login CSRF), as well as known and unused (oauth.finish).
        const mine = cookieValue(req.headers.cookie, SIGN_IN_STATE_COOKIE) ?? "";
        const state = String(q.state ?? "");
        if (!mine || mine.length !== state.length || !timingSafeEqual(Buffer.from(mine), Buffer.from(state)))
          return back(reply, [clear], "failed");
        let userId: string;
        try {
          userId = await oauth.finish(p, state, String(q.code ?? ""));
        } catch (e) {
          req.log.warn({ event: "web_sign_in_failed", provider: p, error: String((e as Error).message).slice(0, 120) });
          return back(reply, [clear], "failed");
        }
        const account = await linkedWalletOf(cp.pool, cp.material, x.tenantId, providerAlias(keys(), p, userId));
        if (!account) return back(reply, [clear], "not_linked");
        const cookie = await x.newSessionCookie(req, account, "LINKED", p);
        await notify(account, p, x.device(req));
        return back(reply, [clear, cookie]);
      },
    );
  }

  // ---------------------------------------------------------------- signed-in devices

  app.get("/v1/me/sessions", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const s = await x.session(req);
    if (!s) return deny(reply, 401, "UNAUTHENTICATED", "Sign in first.");
    return { level: s.level, provider: s.provider, sessions: await x.sessions.list(s.account, s) };
  });

  app.post<{ Params: { ref: string } }>("/v1/me/sessions/:ref/revoke", async (req, reply) => {
    if (!x.sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const s = await x.session(req);
    if (!s) return deny(reply, 401, "UNAUTHENTICATED", "Sign in first.");
    if (!(await x.sessions.revokeRef(s.account, req.params.ref)))
      return deny(reply, 404, "NOT_FOUND", "That device is already signed out.");
    if (req.params.ref === s.ref) reply.header("set-cookie", meCookie("", 0, x.secure));
    return { ok: true };
  });

  /** "Sign out everywhere", this device included. Any signed-in session may do it: it only ever takes access away. */
  app.post("/v1/me/sessions/revoke-all", async (req, reply) => {
    if (!x.sameOrigin(req)) return deny(reply, 403, "FORBIDDEN", "Open this page from the Passround site.");
    const s = await x.session(req);
    if (!s) return deny(reply, 401, "UNAUTHENTICATED", "Sign in first.");
    const n = await x.sessions.revokeAll(s.account);
    reply.header("set-cookie", meCookie("", 0, x.secure));
    return { signedOut: n };
  });
}
