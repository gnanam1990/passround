// Claim principals for chat adapters (M06). The bot checks who someone is (their platform id, chat membership) and
// hands them a short-lived token bound to one gift; the claim page sends it back and the API turns it into the
// ClaimPrincipal the claim services trust. The token is an HMAC over a small JSON body; it never holds a key.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Hex } from "viem";
import type { ClaimPrincipal } from "./claims.ts";
import type { GiftChannel } from "./types.ts";

interface Body {
  g: string;
  c: GiftChannel;
  u: string;
  r?: string;
  s?: string;
  e: number;
}

const CHANNELS: readonly GiftChannel[] = ["telegram", "discord", "slack", "line", "web"];

function mac(key: Hex, body: string): string {
  return createHmac("sha256", Buffer.from(key.slice(2), "hex"))
    .update(`claim-principal|${body}`)
    .digest("base64url");
}

/** A token for `principal` on `giftId`, valid for `ttlSeconds`. */
export function signClaimPrincipal(key: Hex, giftId: Hex, principal: ClaimPrincipal, ttlSeconds: number): string {
  const body: Body = {
    g: giftId.toLowerCase(),
    c: principal.channel,
    u: principal.platformUserId,
    e: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  if (principal.chatRef) body.r = principal.chatRef;
  if (principal.linkSecret) body.s = principal.linkSecret;
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${encoded}.${mac(key, encoded)}`;
}

/** The principal in a token, or null when it is forged, expired, malformed or for another gift. */
export function verifyClaimPrincipal(key: Hex, giftId: Hex, token: string): ClaimPrincipal | null {
  if (typeof token !== "string" || token.length > 1024) return null;
  const [encoded, sig, extra] = token.split(".");
  if (!encoded || !sig || extra !== undefined) return null;
  const want = Buffer.from(mac(key, encoded));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let body: Body;
  try {
    body = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Body;
  } catch {
    return null;
  }
  if (body.g !== giftId.toLowerCase() || !(body.e > Date.now() / 1000)) return null;
  if (!CHANNELS.includes(body.c) || typeof body.u !== "string" || !body.u) return null;
  const p: ClaimPrincipal = { channel: body.c, platformUserId: body.u };
  if (typeof body.r === "string") p.chatRef = body.r;
  if (typeof body.s === "string" && /^0x[0-9a-f]{64}$/i.test(body.s)) p.linkSecret = body.s as Hex;
  return p;
}
