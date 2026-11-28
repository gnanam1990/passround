// DR-0060: sign in to the website with a linked chat account (Telegram, X, Discord) or a code sent to the email the
// wallet linked. Every one of these gives a LINKED session ("view and start"); the passkey still signs all money.
//
// - Telegram: the official Login Widget. Its fields are signed with HMAC-SHA256 under SHA-256(bot token), as
//   Telegram documents, and must be under 5 minutes old.
// - X and Discord: OAuth 2.0 authorization code. The state is random, single use, 10 minutes, stored hashed with its
//   PKCE verifier encrypted (web_sign_in_states), and must also match a short cookie set on this browser when the
//   sign-in started, so nobody can sign another person's browser in to their own account.
// - Email: a 6-digit code, stored only as a keyed digest, 5 tries, 10 minutes.
// In every case the identity must already be linked to a wallet; nothing here creates a wallet or a link.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { getAddress, type Address } from "viem";
import {
  ALIAS_PREFIX,
  bufToHex,
  channelPlatformId,
  hexToBuf,
  resolveAlias,
  TenantKeys,
  withTenantTx,
  type Channel,
  type KeyMaterial,
} from "@passround/domain";
import type { SessionProvider } from "./me.ts";

export interface SignInConfig {
  telegram: { botToken: string; botUsername: string } | null;
  x: { clientId: string; clientSecret: string; authBase: string; apiBase: string } | null;
  discord: { clientId: string; clientSecret: string; authBase: string; apiBase: string } | null;
  /** Email codes need an email provider too; this only says the owner switched it on. */
  email: boolean;
}

export const SIGN_IN_STATE_COOKIE = "passround_signin";
export const STATE_SECONDS = 10 * 60;
export const CODE_SECONDS = 10 * 60;
export const CODE_TRIES = 5;
/** Codes one address can be sent in 24 hours, per purpose (security scan F23). */
export const MAX_CODES_PER_DAY = 10;
/** The cookie that ties an email sign-in code to the browser that asked for it (security scan F20). */
export const EMAIL_REQUEST_COOKIE = "passround_email_req";
const TELEGRAM_MAX_AGE = 300;

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest();

// ------------------------------------------------------------------ the wallet an identity is linked to

/** The wallet this chat identity is linked to now (an ACTIVE mapping with a live wallet_identities link), or null. */
export async function linkedWalletOf(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  alias: string,
): Promise<Address | null> {
  return (await linkedIdentityOf(pool, material, tenantId, alias))?.account ?? null;
}

/** The wallet this alias is linked to now, with the mapping that links it, or null. */
export async function linkedIdentityOf(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  alias: string,
): Promise<{ account: Address; mappingId: string } | null> {
  const keys = new TenantKeys(material, tenantId);
  return withTenantTx(pool, tenantId, async (c) => {
    const m = await resolveAlias(c, keys, alias);
    if (!m || m.status !== "ACTIVE" || !m.wallet) return null;
    const l = await c.query(
      `SELECT 1 FROM wallet_identities
        WHERE tenant_id = $1 AND mapping_id = $2 AND smart_account = $3 AND unlinked_at IS NULL`,
      [tenantId, m.mappingId, hexToBuf(m.wallet)],
    );
    return l.rowCount ? { account: getAddress(m.wallet), mappingId: m.mappingId } : null;
  });
}

/** The sender alias a provider's own user id is linked under, as the bots record it. */
export function providerAlias(keys: TenantKeys, provider: "TELEGRAM" | "X" | "DISCORD", rawUserId: string): string {
  // The Telegram bot and Mini App use the numeric user id itself; the other apps use the keyed platform id.
  if (provider === "TELEGRAM") return `${ALIAS_PREFIX.TELEGRAM}:id:${rawUserId}`;
  return `${ALIAS_PREFIX[provider]}:id:${channelPlatformId(keys, provider, rawUserId)}`;
}

// ------------------------------------------------------------------ Telegram Login Widget

/**
 * Checks the fields the Telegram Login Widget returned. Returns the Telegram user id, or null when the hash is wrong,
 * a field is malformed, or the sign-in is over 5 minutes old.
 */
export function verifyTelegramLogin(
  botToken: string,
  fields: Record<string, unknown>,
  nowSec = Math.floor(Date.now() / 1000),
): string | null {
  const hash = fields.hash;
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return null;
  const entries: [string, string][] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (k === "hash" || v === undefined || v === null) continue;
    if (!/^[a-z_]{1,20}$/.test(k) || (typeof v !== "string" && typeof v !== "number")) return null;
    const s = String(v);
    if (s.length > 512 || s.includes("\n")) return null;
    entries.push([k, s]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const check = entries.map(([k, v]) => `${k}=${v}`).join("\n");
  const expected = createHmac("sha256", sha256(botToken)).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return null;
  const id = String(fields.id ?? "");
  const at = Number(fields.auth_date);
  if (!/^\d{1,20}$/.test(id) || !Number.isInteger(at)) return null;
  if (at > nowSec + 30 || nowSec - at > TELEGRAM_MAX_AGE) return null;
  return id;
}

// ------------------------------------------------------------------ X and Discord (OAuth 2.0)

export type OAuthProvider = "X" | "DISCORD";

const b64u = (b: Buffer) => b.toString("base64url");

async function fetchJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    /* empty or non-JSON body */
  }
  return { status: res.status, json };
}

export class OAuthSignIn {
  constructor(
    private readonly pool: pg.Pool,
    private readonly material: KeyMaterial,
    private readonly tenantId: string,
    private readonly cfg: SignInConfig,
    private readonly origin: string,
  ) {}

  redirectUri(p: OAuthProvider): string {
    return `${this.origin}/v1/me/sign-in/${p === "X" ? "x" : "discord"}/callback`;
  }

  private conf(p: OAuthProvider) {
    const c = p === "X" ? this.cfg.x : this.cfg.discord;
    if (!c) throw new Error(`${p} sign-in is not switched on`);
    return c;
  }

  private aad(p: OAuthProvider, stateHash: string) {
    return `websignin|${p}|${stateHash}`;
  }

  /** Starts a sign-in: stores the state and verifier, and returns the provider's page and the state for the cookie. */
  async begin(p: OAuthProvider): Promise<{ url: string; state: string }> {
    const c = this.conf(p);
    const state = b64u(randomBytes(24));
    const verifier = b64u(randomBytes(48));
    const h = sha256(state);
    const e = new TenantKeys(this.material, this.tenantId).encrypt(
      JSON.stringify({ verifier }),
      this.aad(p, h.toString("hex")),
    );
    await withTenantTx(this.pool, this.tenantId, (tx) =>
      tx.query(
        `INSERT INTO web_sign_in_states (tenant_id, state_hash, provider, nonce, ciphertext, key_version, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
        [this.tenantId, h, p, e.nonce, e.ciphertext, e.keyVersion, STATE_SECONDS],
      ),
    );
    const q = new URLSearchParams({
      response_type: "code",
      client_id: c.clientId,
      redirect_uri: this.redirectUri(p),
      scope: p === "X" ? "users.read tweet.read" : "identify",
      state,
      code_challenge: b64u(sha256(verifier)),
      code_challenge_method: "S256",
    });
    const path = p === "X" ? "/i/oauth2/authorize" : "/oauth2/authorize";
    return { url: `${c.authBase}${path}?${q}`, state };
  }

  /**
   * Finishes a sign-in: the state is used once (deleted before anything else), the code is exchanged with the
   * verifier, and the provider's own user id is returned. Throws on anything unexpected.
   */
  async finish(p: OAuthProvider, state: string, code: string): Promise<string> {
    const c = this.conf(p);
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(state) || !/^[A-Za-z0-9._~-]{8,512}$/.test(code))
      throw new Error("bad sign-in link");
    const h = sha256(state);
    const row = await withTenantTx(this.pool, this.tenantId, async (tx) => {
      const r = await tx.query<{ nonce: Buffer; ciphertext: Buffer; live: boolean }>(
        `DELETE FROM web_sign_in_states WHERE tenant_id = $1 AND state_hash = $2 AND provider = $3
         RETURNING nonce, ciphertext, expires_at > now() AS live`,
        [this.tenantId, h, p],
      );
      return r.rows[0];
    });
    if (!row?.live) throw new Error("this sign-in link is unknown, used or expired");
    const { verifier } = JSON.parse(
      new TenantKeys(this.material, this.tenantId).decrypt(row.nonce, row.ciphertext, this.aad(p, h.toString("hex"))),
    ) as { verifier: string };
    const basic = `Basic ${Buffer.from(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`).toString("base64")}`;
    const tok = await fetchJson(`${c.apiBase}${p === "X" ? "/2/oauth2/token" : "/oauth2/token"}`, {
      method: "POST",
      headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.redirectUri(p),
        code_verifier: verifier,
      }).toString(),
    });
    const access = tok.json.access_token;
    if (tok.status !== 200 || typeof access !== "string") throw new Error(`token refused (HTTP ${tok.status})`);
    const me = await fetchJson(`${c.apiBase}${p === "X" ? "/2/users/me" : "/users/@me"}`, {
      headers: { authorization: `Bearer ${access}` },
    });
    const id = p === "X" ? (me.json.data as { id?: unknown } | undefined)?.id : me.json.id;
    if (me.status !== 200 || typeof id !== "string" || !/^\d{1,20}$/.test(id))
      throw new Error(`user lookup refused (HTTP ${me.status})`);
    return id;
  }
}

// ------------------------------------------------------------------ email: link one address, sign in with a code

/** Lower-cased and trimmed; null unless it looks like one ordinary address. */
export function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(e)) return null;
  return e;
}

export class EmailSignIn {
  constructor(
    private readonly pool: pg.Pool,
    private readonly material: KeyMaterial,
    private readonly tenantId: string,
  ) {}

  private keys() {
    return new TenantKeys(this.material, this.tenantId);
  }
  digest(email: string): Buffer {
    return hexToBuf(this.keys().commit("Passround.WalletEmail.v1", email));
  }
  private codeDigest(purpose: string, email: string, code: string): Buffer {
    return hexToBuf(this.keys().commit("Passround.EmailCode.v1", purpose, email, code));
  }

  /** The wallet that linked this email, or null. */
  async walletOf(email: string): Promise<Address | null> {
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query<{ a: Buffer }>(
        "SELECT smart_account AS a FROM wallet_emails WHERE tenant_id = $1 AND email_digest = $2",
        [this.tenantId, this.digest(email)],
      );
      return r.rows[0] ? getAddress(bufToHex(r.rows[0].a)) : null;
    });
  }

  /** The email this wallet linked (decrypted for display and for sign-in notices), or null. */
  async emailOf(account: Address): Promise<string | null> {
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query<{ email_digest: Buffer; nonce: Buffer; ciphertext: Buffer }>(
        "SELECT email_digest, nonce, ciphertext FROM wallet_emails WHERE tenant_id = $1 AND smart_account = $2",
        [this.tenantId, hexToBuf(getAddress(account))],
      );
      const row = r.rows[0];
      if (!row) return null;
      return this.keys().decrypt(row.nonce, row.ciphertext, `wallet-email|${row.email_digest.toString("hex")}`);
    });
  }

  /**
   * Makes a new code for (purpose, email, wallet), bound to the wallet it is for and, for a sign-in, to the browser
   * that asked (`requester`, a digest of a random cookie). Returns the code to email (it is never stored), or null when
   * this address already had MAX_CODES_PER_DAY codes in the last 24 hours (security scan F23: five tries per code,
   * so at most 50 guesses a day at one address).
   */
  async newCode(
    purpose: "LINK" | "SIGN_IN",
    email: string,
    account: Address,
    requester: Buffer | null = null,
  ): Promise<string | null> {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const d = this.digest(email);
    const ok = await withTenantTx(this.pool, this.tenantId, async (c) => {
      const n = await c.query<{ issued: number }>(
        `INSERT INTO email_code_issues (tenant_id, purpose, email_digest, issued) VALUES ($1, $2, $3, 1)
         ON CONFLICT (tenant_id, purpose, email_digest) DO UPDATE SET
           issued = CASE WHEN email_code_issues.window_start < now() - interval '1 day' THEN 1
                         ELSE email_code_issues.issued + 1 END,
           window_start = CASE WHEN email_code_issues.window_start < now() - interval '1 day' THEN now()
                               ELSE email_code_issues.window_start END
         RETURNING issued`,
        [this.tenantId, purpose, d],
      );
      if (n.rows[0]!.issued > MAX_CODES_PER_DAY) return false;
      // A sign-in code answers only for the wallet the address is linked to now.
      if (purpose === "SIGN_IN")
        await c.query(
          "DELETE FROM email_codes WHERE tenant_id = $1 AND purpose = $2 AND email_digest = $3 AND smart_account <> $4",
          [this.tenantId, purpose, d, hexToBuf(getAddress(account))],
        );
      await c.query(
        `INSERT INTO email_codes (tenant_id, purpose, email_digest, code_digest, smart_account, expires_at, requester_digest)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6), $7)
         ON CONFLICT (tenant_id, purpose, email_digest, smart_account) DO UPDATE
           SET code_digest = EXCLUDED.code_digest, tries = 0, created_at = now(), expires_at = EXCLUDED.expires_at,
               requester_digest = EXCLUDED.requester_digest`,
        [
          this.tenantId,
          purpose,
          d,
          this.codeDigest(purpose, email, code),
          hexToBuf(getAddress(account)),
          CODE_SECONDS,
          requester,
        ],
      );
      return true;
    });
    return ok ? code : null;
  }

  /** Seconds since the last code for (purpose, email), for one wallet when `account` is given; null when none. */
  async lastCodeAge(purpose: "LINK" | "SIGN_IN", email: string, account?: Address): Promise<number | null> {
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query<{ age: number }>(
        `SELECT extract(epoch FROM now() - created_at)::float8 AS age FROM email_codes
          WHERE tenant_id = $1 AND purpose = $2 AND email_digest = $3 AND ($4::bytea IS NULL OR smart_account = $4)
          ORDER BY created_at DESC LIMIT 1`,
        [this.tenantId, purpose, this.digest(email), account ? hexToBuf(getAddress(account)) : null],
      );
      return r.rows[0] ? r.rows[0].age : null;
    });
  }

  /**
   * Checks a code. Right: the code is spent and its wallet returned. Wrong: one try is used; after the fifth, or
   * once expired, the code is gone. A code for one wallet never answers for another. `account` picks one wallet's
   * code (LINK, security scan F29). A sign-in code bound to a browser answers only that browser, and guesses from
   * anywhere else are not counted against it (F20).
   */
  async useCode(
    purpose: "LINK" | "SIGN_IN",
    email: string,
    code: string,
    opts: { account?: Address; requester?: Buffer | null } = {},
  ): Promise<Address | null> {
    if (!/^\d{6}$/.test(code)) return null;
    const d = this.digest(email);
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query<{
        code_digest: Buffer;
        a: Buffer;
        tries: number;
        live: boolean;
        requester_digest: Buffer | null;
      }>(
        `SELECT code_digest, smart_account AS a, tries, expires_at > now() AS live, requester_digest FROM email_codes
          WHERE tenant_id = $1 AND purpose = $2 AND email_digest = $3 AND ($4::bytea IS NULL OR smart_account = $4)
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [this.tenantId, purpose, d, opts.account ? hexToBuf(getAddress(opts.account)) : null],
      );
      const row = r.rows[0];
      if (!row) return null;
      if (
        row.requester_digest &&
        (!opts.requester ||
          opts.requester.length !== row.requester_digest.length ||
          !timingSafeEqual(opts.requester, row.requester_digest))
      )
        return null;
      const where = "tenant_id = $1 AND purpose = $2 AND email_digest = $3 AND smart_account = $4";
      const args = [this.tenantId, purpose, d, row.a];
      const del = () => c.query(`DELETE FROM email_codes WHERE ${where}`, args);
      if (!row.live || row.tries >= CODE_TRIES) {
        await del();
        return null;
      }
      if (!timingSafeEqual(row.code_digest, this.codeDigest(purpose, email, code))) {
        if (row.tries + 1 >= CODE_TRIES) await del();
        else await c.query(`UPDATE email_codes SET tries = tries + 1 WHERE ${where}`, args);
        return null;
      }
      await del();
      return getAddress(bufToHex(row.a));
    });
  }

  /** Links this email to the wallet (replacing the wallet's earlier email). False when another wallet has it. */
  async link(account: Address, email: string): Promise<boolean> {
    const d = this.digest(email);
    const e = this.keys().encrypt(email, `wallet-email|${d.toString("hex")}`);
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const other = await c.query<{ a: Buffer }>(
        "SELECT smart_account AS a FROM wallet_emails WHERE tenant_id = $1 AND email_digest = $2",
        [this.tenantId, d],
      );
      if (other.rows[0] && getAddress(bufToHex(other.rows[0].a)) !== getAddress(account)) return false;
      await c.query("DELETE FROM wallet_emails WHERE tenant_id = $1 AND smart_account = $2", [
        this.tenantId,
        hexToBuf(getAddress(account)),
      ]);
      await c.query(
        `INSERT INTO wallet_emails (tenant_id, smart_account, email_digest, nonce, ciphertext, key_version)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [this.tenantId, hexToBuf(getAddress(account)), d, e.nonce, e.ciphertext, e.keyVersion],
      );
      return true;
    });
  }

  async unlink(account: Address): Promise<void> {
    await withTenantTx(this.pool, this.tenantId, (c) =>
      c.query("DELETE FROM wallet_emails WHERE tenant_id = $1 AND smart_account = $2", [
        this.tenantId,
        hexToBuf(getAddress(account)),
      ]),
    );
  }
}

/** "a•••@gmail.com" */
export function maskAddress(email: string): string {
  const [local, domain] = email.split("@") as [string, string];
  return `${local.slice(0, 1)}•••@${domain}`;
}

// ------------------------------------------------------------------ sign-in notices to the wallet's other chats

export interface NoticeTarget {
  channel: Channel;
  adapterAccountId: string;
  /** Where the provider sends a message (a chat id, a conversation id, a phone number). */
  to: string;
}

const noticeAad = (account: Address, channel: string) => `notice-target|${getAddress(account)}|${channel}`;

/** Remembers the private chat this wallet's linked account just wrote from, so a sign-in can be told there. */
export async function recordNoticeTarget(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  account: Address,
  t: NoticeTarget & { mappingId: string },
): Promise<void> {
  if (!t.to || t.to.length > 512) return;
  const e = new TenantKeys(material, tenantId).encrypt(JSON.stringify({ to: t.to }), noticeAad(account, t.channel));
  await withTenantTx(pool, tenantId, (c) =>
    c.query(
      `INSERT INTO wallet_notice_targets
         (tenant_id, smart_account, channel, adapter_account_id, nonce, ciphertext, key_version, mapping_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, smart_account, channel) DO UPDATE
         SET adapter_account_id = EXCLUDED.adapter_account_id, nonce = EXCLUDED.nonce,
             ciphertext = EXCLUDED.ciphertext, key_version = EXCLUDED.key_version, updated_at = now(),
             mapping_id = EXCLUDED.mapping_id`,
      [
        tenantId,
        hexToBuf(getAddress(account)),
        t.channel,
        t.adapterAccountId,
        e.nonce,
        e.ciphertext,
        e.keyVersion,
        t.mappingId,
      ],
    ),
  );
}

/**
 * The wallet's notice targets used in the last 180 days, each only while the identity that wrote it is still linked
 * to this wallet (security scan F28: another linked account on the same app no longer keeps an unlinked chat told).
 */
export async function noticeTargetsOf(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  account: Address,
): Promise<NoticeTarget[]> {
  const keys = new TenantKeys(material, tenantId);
  return withTenantTx(pool, tenantId, async (c) => {
    const r = await c.query<{ channel: Channel; adapter_account_id: string; nonce: Buffer; ciphertext: Buffer }>(
      `SELECT t.channel, t.adapter_account_id, t.nonce, t.ciphertext FROM wallet_notice_targets t
        WHERE t.tenant_id = $1 AND t.smart_account = $2 AND t.updated_at > now() - interval '180 days'
          AND EXISTS (SELECT 1 FROM wallet_identities w
                       WHERE w.tenant_id = t.tenant_id AND w.smart_account = t.smart_account
                         AND w.mapping_id = t.mapping_id AND w.unlinked_at IS NULL)`,
      [tenantId, hexToBuf(getAddress(account))],
    );
    const out: NoticeTarget[] = [];
    for (const x of r.rows) {
      try {
        const { to } = JSON.parse(keys.decrypt(x.nonce, x.ciphertext, noticeAad(account, x.channel))) as { to: string };
        out.push({ channel: x.channel, adapterAccountId: x.adapter_account_id, to });
      } catch {
        /* a row that no longer decrypts is skipped */
      }
    }
    return out;
  });
}

/** Removes notice targets whose identity is no longer linked to the wallet, and any older than 180 days. */
export async function pruneNoticeTargets(c: pg.PoolClient, tenantId: string): Promise<number> {
  const r = await c.query(
    `DELETE FROM wallet_notice_targets t
      WHERE t.tenant_id = $1 AND (t.updated_at < now() - interval '180 days'
         OR NOT EXISTS (SELECT 1 FROM wallet_identities w
                         WHERE w.tenant_id = t.tenant_id AND w.smart_account = t.smart_account
                           AND w.mapping_id = t.mapping_id AND w.unlinked_at IS NULL))`,
    [tenantId],
  );
  return r.rowCount ?? 0;
}

const PROVIDER_NAME: Record<SessionProvider, string> = {
  PASSKEY: "your passkey",
  TELEGRAM: "Telegram",
  X: "X",
  DISCORD: "Discord",
  EMAIL: "an email code",
};

/** The notice each other chat gets. Short, no link to click: it names where to go instead. */
export function signInNotice(provider: SessionProvider, device: string): string {
  return `New sign-in to Passround with ${PROVIDER_NAME[provider]} (${device}), just now. Not you? Open Passround, Profile, then Sign out everywhere.`;
}

/** Which session provider a chat channel signs in as, if any. */
export function providerOfChannel(channel: Channel): SessionProvider | null {
  return channel === "TELEGRAM" || channel === "X" || channel === "DISCORD" ? channel : null;
}
