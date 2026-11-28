// M07b web services: link a chat user to a new passkey (from a personal link the bot sends), sign in with that
// passkey, read holdings, make a link gift from the web, and list the sender's gifts. Tokens are HMAC-signed with
// the challenge key and a purpose prefix, so a token for one purpose never works for another.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parseAbi, type Address, type Hex } from "viem";
import { verifyAssertion, verifyRegistration, type RegistrationInput, type WebAuthnAssertion } from "@passround/chain";
import { withTenantTx } from "@passround/domain";
import { giftCard, type GiftCardView } from "./cards.ts";
import { createGiftDraft, type DraftResult } from "./draft.ts";
import { accountFor } from "./ops.ts";
import { GiftError, type GiftChannel, type GiftDeps } from "./types.ts";

export const LINK_TTL_S = 15 * 60;
export const SIGN_IN_TTL_S = 5 * 60;
export const WEB_SESSION_TTL_S = 30 * 60;
const CHANNELS: readonly GiftChannel[] = ["telegram", "discord", "slack", "line", "web"];
const BALANCE = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const CREDENTIAL = /^[A-Za-z0-9_-]{16,1024}$/;
const LINK_EXPIRED = "this setup link has expired; ask the bot for a new one";

type Purpose = "link" | "signin" | "session";

export interface WebSession {
  channel: GiftChannel;
  platformUserId: string;
  account: Address;
}

const nowS = (d: GiftDeps) => Math.floor((d.now ? d.now() : new Date()).getTime() / 1000);
// Web tokens get their own key, derived from the challenge key, so no other token format can ever collide with them.
const webKey = (d: GiftDeps) =>
  createHmac("sha256", Buffer.from(d.challengeKey.slice(2), "hex"))
    .update("passround-web-token-key/v1")
    .digest();
const mac = (d: GiftDeps, purpose: Purpose, encoded: string) =>
  createHmac("sha256", webKey(d)).update(`passround-web/${purpose}.${encoded}`).digest("base64url");

function sign(d: GiftDeps, purpose: Purpose, body: Record<string, unknown>, ttl: number): string {
  const encoded = Buffer.from(JSON.stringify({ ...body, e: nowS(d) + ttl })).toString("base64url");
  return `${encoded}.${mac(d, purpose, encoded)}`;
}

function open(d: GiftDeps, purpose: Purpose, token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const [encoded, sig, extra] = token.split(".");
  if (!encoded || !sig || extra !== undefined) return null;
  const want = Buffer.from(mac(d, purpose, encoded));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const body = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<string, unknown>;
    return typeof body.e === "number" && body.e > nowS(d) ? body : null;
  } catch {
    return null;
  }
}

const challengeOfToken = (token: string): Hex => `0x${createHash("sha256").update(token).digest("hex")}`;

type Tx = Parameters<Parameters<typeof withTenantTx>[2]>[0];

/** A new server-side session row and its signed cookie value (the cookie names the row; the row can be revoked). */
async function sessionFor(d: GiftDeps, c: Tx, s: WebSession): Promise<string> {
  const sid = randomBytes(16).toString("hex");
  await c.query(
    `INSERT INTO gift_web_sessions (tenant_id, session_id, channel, platform_user_id, expires_at)
     VALUES ($1, $2, $3, $4, to_timestamp($5))`,
    [d.tenantId, sid, s.channel, s.platformUserId, nowS(d) + WEB_SESSION_TTL_S],
  );
  return sign(d, "session", { s: sid, c: s.channel, u: s.platformUserId, a: s.account }, WEB_SESSION_TTL_S);
}

function sessionBody(d: GiftDeps, value: unknown): (WebSession & { sid: string }) | null {
  const b = open(d, "session", value);
  if (!b || typeof b.s !== "string" || !/^[0-9a-f]{32}$/.test(b.s)) return null;
  if (!CHANNELS.includes(b.c as GiftChannel) || typeof b.u !== "string" || typeof b.a !== "string") return null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(b.a)) return null;
  return { sid: b.s, channel: b.c as GiftChannel, platformUserId: b.u, account: b.a as Address };
}

/** The session in a cookie value, or null when it is forged, expired, malformed or revoked on the server. */
export async function readSession(d: GiftDeps, value: unknown): Promise<WebSession | null> {
  const b = sessionBody(d, value);
  if (!b) return null;
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `SELECT 1 FROM gift_web_sessions WHERE tenant_id = $1 AND session_id = $2 AND channel = $3
         AND platform_user_id = $4 AND revoked_at IS NULL AND expires_at > to_timestamp($5)`,
      [d.tenantId, b.sid, b.channel, b.platformUserId, nowS(d)],
    ),
  );
  return r.rowCount ? { channel: b.channel, platformUserId: b.platformUserId, account: b.account } : null;
}

/** Ends one session on the server (sign-out). A forged or expired value changes nothing. */
export async function signOut(d: GiftDeps, value: unknown): Promise<void> {
  const b = sessionBody(d, value);
  if (!b) return;
  await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(`UPDATE gift_web_sessions SET revoked_at = now() WHERE tenant_id = $1 AND session_id = $2`, [
      d.tenantId,
      b.sid,
    ]),
  );
}

/**
 * Takes a token's nonce once, atomically (the row's primary key). False when it was already taken. Expired rows are
 * cleared on the way, so the table stays small.
 */
async function takeNonce(d: GiftDeps, c: Tx, purpose: "link" | "signin", nonce: unknown, exp: unknown) {
  if (typeof nonce !== "string" || !/^[0-9a-f]{16,64}$/.test(nonce) || typeof exp !== "number") return false;
  await c.query(`DELETE FROM gift_web_nonces WHERE tenant_id = $1 AND expires_at < now() - interval '1 day'`, [
    d.tenantId,
  ]);
  const r = await c.query(
    `INSERT INTO gift_web_nonces (tenant_id, purpose, nonce, expires_at) VALUES ($1, $2, $3, to_timestamp($4))
     ON CONFLICT DO NOTHING`,
    [d.tenantId, purpose, nonce, exp],
  );
  return r.rowCount === 1;
}

// ------------------------------------------------------------------ link a chat user to a new passkey

/** A personal, 15-minute link token for one chat user (the bot sends it in a private message). */
export function linkToken(d: GiftDeps, channel: GiftChannel, platformUserId: string): string {
  return sign(d, "link", { c: channel, u: platformUserId, n: randomBytes(16).toString("hex") }, LINK_TTL_S);
}

/**
 * The second challenge of a setup: after creating the passkey, the page signs this with it, which proves it holds
 * the private key (attestation "none" alone does not).
 */
export function linkProofChallenge(d: GiftDeps, token: string): Hex {
  if (!open(d, "link", token)) throw new GiftError("BAD_LINK", LINK_EXPIRED, 401);
  return `0x${createHash("sha256").update(`passround-link-proof/${token}`).digest("hex")}`;
}

/** The registration challenge for a link token (the token's hash), or BAD_LINK. */
export function linkChallenge(d: GiftDeps, token: string): Hex {
  if (!open(d, "link", token)) throw new GiftError("BAD_LINK", LINK_EXPIRED, 401);
  return challengeOfToken(token);
}

/**
 * Links the token's chat user to a new passkey. The link is single use, the registration must come with `proof` (an
 * assertion by the new key over the link's proof challenge), and a user keeps their first passkey: a different one is
 * refused with ALREADY_LINKED (replacing it is a support step). A successful link ends the user's other sessions.
 */
export async function linkPasskey(
  d: GiftDeps,
  token: string,
  reg: RegistrationInput,
  proof: WebAuthnAssertion,
): Promise<{ account: Address; session: string }> {
  const b = open(d, "link", token);
  if (!b || !CHANNELS.includes(b.c as GiftChannel) || typeof b.u !== "string")
    throw new GiftError("BAD_LINK", LINK_EXPIRED, 401);
  const check = verifyRegistration(reg, {
    challenge: challengeOfToken(token),
    origin: d.rp.origin,
    rpId: d.rp.rpId,
    requireUV: true,
  });
  if (!check.ok) {
    d.log?.("gift.web.link_refused", { reason: check.reason });
    throw new GiftError("BAD_PASSKEY", "the passkey could not be set up; try again", 401);
  }
  const owns =
    !!proof &&
    verifyAssertion(proof, {
      challenge: linkProofChallenge(d, token),
      origin: d.rp.origin,
      rpId: d.rp.rpId,
      key: check.key,
      previousSignCount: 0,
      requireUV: true,
    }).ok;
  if (!owns) {
    d.log?.("gift.web.link_refused", { reason: "NO_PROOF_OF_KEY" });
    throw new GiftError("BAD_PASSKEY", "the passkey could not be set up; try again", 401);
  }
  const channel = b.c as GiftChannel;
  const user = b.u;
  const key = { qx: check.key.qx, qy: check.key.qy };
  const { address } = await accountFor(d, key);
  const linked = await withTenantTx(d.pool, d.tenantId, async (c): Promise<"used" | false | string> => {
    if (!(await takeNonce(d, c, "link", b.n, b.e))) return "used";
    const taken = await c.query(
      `SELECT 1 FROM gift_accounts WHERE tenant_id = $1 AND credential_id = $2
         AND NOT (channel = $3 AND platform_user_id = $4)`,
      [d.tenantId, check.key.credentialId, channel, user],
    );
    if (taken.rowCount) return false;
    await c.query(
      `INSERT INTO gift_accounts (tenant_id, channel, platform_user_id, account, qx, qy, credential_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, channel, platform_user_id) DO NOTHING`,
      [d.tenantId, channel, user, address, key.qx, key.qy, check.key.credentialId],
    );
    const r = await c.query<{ qx: string; qy: string; credential_id: string | null }>(
      `SELECT qx, qy, credential_id FROM gift_accounts WHERE tenant_id = $1 AND channel = $2 AND platform_user_id = $3`,
      [d.tenantId, channel, user],
    );
    const row = r.rows[0]!;
    if (row.qx.toLowerCase() !== key.qx.toLowerCase() || row.qy.toLowerCase() !== key.qy.toLowerCase()) return false;
    if (row.credential_id === null)
      await c.query(
        `UPDATE gift_accounts SET credential_id = $4 WHERE tenant_id = $1 AND channel = $2 AND platform_user_id = $3`,
        [d.tenantId, channel, user, check.key.credentialId],
      );
    // A (re-)link ends every earlier session of this user.
    await c.query(
      `UPDATE gift_web_sessions SET revoked_at = now()
        WHERE tenant_id = $1 AND channel = $2 AND platform_user_id = $3 AND revoked_at IS NULL`,
      [d.tenantId, channel, user],
    );
    return sessionFor(d, c, { channel, platformUserId: user, account: address });
  });
  if (linked === "used")
    throw new GiftError("BAD_LINK", "this setup link was already used; ask the bot for a new one", 401);
  if (!linked) throw new GiftError("ALREADY_LINKED", "this chat account already has a passkey; sign in with it", 409);
  d.log?.("gift.web.linked", { channel });
  return { account: address, session: linked };
}

// ------------------------------------------------------------------ sign in

/** A single-use, 5-minute sign-in challenge. */
export function signInStart(d: GiftDeps): { token: string; challenge: Hex } {
  const token = sign(d, "signin", { n: randomBytes(16).toString("hex") }, SIGN_IN_TTL_S);
  return { token, challenge: challengeOfToken(token) };
}

export async function signInPasskey(
  d: GiftDeps,
  token: string,
  credentialId: string,
  assertion: WebAuthnAssertion,
): Promise<{ account: Address; session: string }> {
  const b = open(d, "signin", token);
  // Single use, in the database: the challenge is taken atomically before anything else, so two parallel requests
  // with one assertion cannot both pass, across restarts and processes.
  const fresh = b && (await withTenantTx(d.pool, d.tenantId, (c) => takeNonce(d, c, "signin", b.n, b.e)));
  if (!fresh) throw new GiftError("BAD_PASSKEY", "sign-in expired; try again", 401);
  if (typeof credentialId !== "string" || !CREDENTIAL.test(credentialId))
    throw new GiftError("NO_PASSKEY", "this passkey is not linked to Passround", 401);
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ channel: GiftChannel; platform_user_id: string; account: Address; qx: Hex; qy: Hex }>(
      `SELECT channel, platform_user_id, account, qx, qy FROM gift_accounts WHERE tenant_id = $1 AND credential_id = $2`,
      [d.tenantId, credentialId],
    ),
  );
  const row = r.rows[0];
  if (!row) throw new GiftError("NO_PASSKEY", "this passkey is not linked to Passround", 401);
  const check = verifyAssertion(assertion, {
    challenge: challengeOfToken(token),
    origin: d.rp.origin,
    rpId: d.rp.rpId,
    key: { qx: row.qx, qy: row.qy, credentialId },
    previousSignCount: 0,
    requireUV: true,
  });
  if (!check.ok) {
    d.log?.("gift.web.signin_refused", { reason: check.reason });
    throw new GiftError("BAD_PASSKEY", "sign-in did not work; try again", 401);
  }
  const s = { channel: row.channel, platformUserId: row.platform_user_id, account: row.account };
  const session = await withTenantTx(d.pool, d.tenantId, (c) => sessionFor(d, c, s));
  return { account: row.account, session };
}

// ------------------------------------------------------------------ holdings, give, sender gifts

export interface Holding {
  symbol: string;
  address: Address;
  balanceRaw: string;
}

export async function holdingsOf(d: GiftDeps, s: WebSession): Promise<{ account: Address; stocks: Holding[] }> {
  const stocks = await Promise.all(
    d.assets.all().map(async (a): Promise<Holding> => {
      const raw = await d.publicClient.readContract({
        address: a.address,
        abi: BALANCE,
        functionName: "balanceOf",
        args: [s.account],
      });
      return { symbol: a.symbol, address: a.address, balanceRaw: raw.toString() };
    }),
  );
  return { account: s.account, stocks };
}

export interface WebGiftInput {
  ticker: string;
  shares: string;
  slots: number;
  message?: string;
  notBefore?: string;
  expiresInDays?: number;
}

/** A link gift from the web (chat and person gifts are made with /give in the chat, where the audience is known). */
export function webGiftDraft(d: GiftDeps, s: WebSession, input: WebGiftInput): Promise<DraftResult> {
  return createGiftDraft(d, {
    channel: s.channel,
    senderIdentity: s.platformUserId,
    ticker: input.ticker,
    shares: input.shares,
    audience: { kind: "link" },
    slots: input.slots,
    ...(input.message ? { message: input.message } : {}),
    ...(input.notBefore ? { notBefore: input.notBefore } : {}),
    ...(input.expiresInDays ? { expiresInDays: input.expiresInDays } : {}),
  });
}

/** The sender's 20 most recent funded or closed gifts with per-slot states (the sender's admin view). */
export async function senderGiftsOf(d: GiftDeps, s: WebSession): Promise<(GiftCardView & { giftCode: string })[]> {
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ gift_code: string }>(
      `SELECT gift_code FROM gifts WHERE tenant_id = $1 AND sender_ref = $2 AND channel = $3
         AND status IN ('FUNDED', 'CLOSED') ORDER BY created_at DESC LIMIT 20`,
      [d.tenantId, s.platformUserId, s.channel.toUpperCase()],
    ),
  );
  const out: (GiftCardView & { giftCode: string })[] = [];
  for (const row of r.rows) {
    const card = await giftCard(d, row.gift_code);
    if (card) out.push({ ...card, giftCode: row.gift_code });
  }
  return out;
}
