// Browser handoff (testnet readiness). Passkeys often cannot run inside Telegram's in-app web view
// (iOS WKWebView needs associated domains; Android WebView needs app opt-in). A Mini App session that
// Telegram already authenticated can mint a short-lived token that lets the system browser continue
// exactly one step: the same user, the same adapter, one purpose and one resource, for 10 minutes.
//
// The token travels in the URL fragment (never sent to servers or in Referer), is MAC-protected with a
// key derived from the deployment's commitment secret, and each request it authenticates is checked
// against a fixed per-purpose allowlist of API paths. It cannot mint another token.
import { createHmac, timingSafeEqual } from "node:crypto";
import { isChannel, type Channel } from "@passround/domain";

export type HandoffPurpose =
  | "approve"
  | "invite"
  | "wallet"
  | "claim"
  | "refund"
  | "release"
  /** DR-0008: grant the small-payment allowance to the session key named by the resource. */
  | "allowance"
  | "allowance-stop";

export interface HandoffClaims {
  v: 1;
  /** tenant id */
  t: string;
  /** adapter account id */
  a: string;
  /**
   * channel that authenticated the user: a Telegram Mini App, the iMessage owner relay (DR-0005), or a
   * signed WhatsApp, Discord, Slack or SMS webhook (DR-0009)
   */
  c: Channel;
  /** platform user id */
  u: string;
  /** authenticated aliases at issue time */
  al: string[];
  p: HandoffPurpose;
  /** resource: intent id, invitation id, or "-" for the wallet page */
  r: string;
  /** expiry, unix seconds */
  e: number;
  /**
   * Optional: the link back to the chat this step came from, shown as "Back to LINE / Discord" when the browser step
   * is done. Set by the server when it mints the link, covered by the MAC, and only in one of the fixed shapes below.
   */
  b?: string;
}

/**
 * The only "back" links a handoff may carry: Telegram's bot chat, a Discord channel, a LINE chat, or (DR-0066) the
 * Passround checkout page the payment was started from.
 */
const BACK_LINK =
  /^(?:\/checkout\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|https:\/\/t\.me\/[A-Za-z0-9_]{3,64}|https:\/\/discord\.com\/channels\/(?:@me|\d{5,25})\/\d{5,25}|https:\/\/line\.me\/R\/(?:oaMessage\/%40[a-z0-9._-]{2,40}\/|nv\/chat))$/;

export function validBackLink(url: unknown): url is string {
  return typeof url === "string" && BACK_LINK.test(url);
}

export const HANDOFF_TTL_SECONDS = 600;

/** The browser page each handoff purpose opens. */
export const HANDOFF_PAGES: Record<HandoffPurpose, (r: string) => string> = {
  approve: (r) => `/approve/${r}`,
  invite: (r) => `/invite/${r}`,
  wallet: () => "/wallet",
  claim: (r) => `/claim/${r}`,
  refund: (r) => `/refund/${r}`,
  release: (r) => `/release/${r}`,
  allowance: (r) => `/allowance/${r}`,
  "allowance-stop": () => "/allowance-stop",
};
const INTENT = /^0x[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function validHandoffResource(p: HandoffPurpose, r: string): boolean {
  if (p === "wallet" || p === "allowance-stop") return r === "-";
  if (p === "allowance") return /^0x[0-9a-f]{40}$/.test(r);
  if (p === "invite") return UUID.test(r);
  return INTENT.test(r);
}

export class HandoffTokens {
  private readonly key: Buffer;

  constructor(commitmentKey: Buffer) {
    this.key = createHmac("sha256", commitmentKey).update("Passround.HandoffKey.v1").digest();
  }

  private mac(payload: string): Buffer {
    return createHmac("sha256", this.key).update(`Passround.Handoff.v1|${payload}`).digest();
  }

  issue(
    claims: Omit<HandoffClaims, "v" | "e">,
    nowSec = Math.floor(Date.now() / 1000),
    ttlSeconds = HANDOFF_TTL_SECONDS,
  ): string {
    const payload = Buffer.from(JSON.stringify({ v: 1, ...claims, e: nowSec + ttlSeconds })).toString("base64url");
    return `${payload}.${this.mac(payload).toString("base64url")}`;
  }

  verify(token: string, nowSec = Math.floor(Date.now() / 1000)): HandoffClaims | null {
    const m = /^([A-Za-z0-9_-]{16,2048})\.([A-Za-z0-9_-]{43})$/.exec(token ?? "");
    if (!m) return null;
    const got = Buffer.from(m[2]!, "base64url");
    const want = this.mac(m[1]!);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    let c: HandoffClaims;
    try {
      c = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (c.v !== 1 || !isChannel(c.c) || typeof c.e !== "number" || c.e < nowSec) return null;
    if (!validHandoffResource(c.p, c.r) || !Array.isArray(c.al)) return null;
    if (c.b !== undefined && !validBackLink(c.b)) return null;
    return c;
  }
}

/** The only API calls a handoff token may authenticate, by purpose. */
export function handoffAllows(c: HandoffClaims, method: string, url: string): boolean {
  const path = url.split("?")[0]!;
  const r = c.r;
  const rules: [string, string][] = [["GET", "/v1/wallet"]];
  const add = (m: string, p: string) => rules.push([m, p]);
  switch (c.p) {
    case "approve":
      add("GET", `/v1/intents/${r}`);
      add("GET", `/v1/intents/${r}/approval`);
      add("POST", `/v1/intents/${r}/approval`);
      add("POST", `/v1/intents/${r}/submit`);
      break;
    case "invite":
      add("POST", `/v1/recipient-invitations/${r}/prepare`);
      add("POST", `/v1/recipient-invitations/${r}/accept`);
      add("POST", "/v1/wallet/challenge");
      add("POST", "/v1/wallet");
      add("POST", "/v1/wallet/link");
      add("POST", "/v1/wallet/link-code/check");
      break;
    case "wallet":
      add("POST", "/v1/wallet/challenge");
      add("POST", "/v1/wallet");
      // DR-0012: join an existing wallet, unlink a chat, claim a username (each needs the wallet's passkey)
      add("POST", "/v1/wallet/link");
      add("POST", "/v1/wallet/link-code");
      add("POST", "/v1/wallet/link-code/check");
      add("POST", "/v1/wallet/unlink");
      add("POST", "/v1/username");
      add("POST", "/v1/wallet/move"); // DR-0022: move this chat onto the owner's main wallet
      break;
    case "allowance":
      add("GET", `/v1/allowance/grant/${r}`);
      add("POST", `/v1/allowance/grant/${r}`);
      break;
    case "allowance-stop":
      add("GET", "/v1/allowance/revoke");
      add("POST", "/v1/allowance/revoke");
      break;
    case "claim":
    case "refund":
    case "release": {
      const base = c.p === "claim" ? "claims" : c.p === "refund" ? "refunds" : "releases";
      add("GET", `/v1/intents/${r}`);
      add("GET", `/v1/${base}/${r}/prepare`);
      add("POST", `/v1/${base}/${r}/authorize`);
      add("POST", `/v1/${base}/${r}/submit`);
      break;
    }
  }
  if (rules.some(([m, p]) => m === method && p === path)) return true;
  // The invite page polls its own binding update; the route itself proves the recipient.
  return c.p === "invite" && method === "GET" && /^\/v1\/binding-updates\/[0-9a-f-]{36}$/.test(path);
}
