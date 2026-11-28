// DR-0023: the web dashboard at /me. A person signs in with their wallet passkey (no password, no chat) and sees
// their balance, username, linked chats and every payment.
//
// DR-0060: sessions are stored and revocable (web_sessions). The cookie carries a random 256-bit id; only its
// SHA-256 is stored. Each session has a level:
//   PASSKEY  signed in with the wallet passkey: everything a session allowed before.
//   LINKED   signed in with a linked chat account or an email code: "view and start" only. Routes that change the
//            profile, trust, agents, bridge, ramp or links refuse it with 403 STEP_UP ("Confirm with passkey").
// Money never depends on the level: every send, release and refund is signed with the passkey on the approve page.
// Cookie: HttpOnly, SameSite=Strict, Secure on https, 30 minutes. Sign-in and sign-out also require the request
// Origin to be the app's own origin.
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { getAddress, type Address } from "viem";
import { bufToHex, hexToBuf, withTenantTx } from "@passround/domain";

export const ME_COOKIE = "passround_me";
export const ME_SESSION_SECONDS = 30 * 60;

export type SessionLevel = "PASSKEY" | "LINKED";
export type SessionProvider = "PASSKEY" | "TELEGRAM" | "X" | "DISCORD" | "EMAIL";

export interface WebSession {
  account: Address;
  level: SessionLevel;
  provider: SessionProvider;
  /** The first 16 hex of the stored hash: names the session in the device list, never signs anyone in. */
  ref: string;
}

export interface SessionRow {
  ref: string;
  level: SessionLevel;
  provider: SessionProvider;
  device: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest();
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** A short, coarse label for the device list ("Chrome on Android"). Never the raw user agent. */
export function deviceLabel(ua: string | undefined): string {
  const s = ua ?? "";
  const browser = /Edg\//.test(s)
    ? "Edge"
    : /OPR\/|Opera/.test(s)
      ? "Opera"
      : /SamsungBrowser/.test(s)
        ? "Samsung Internet"
        : /Firefox\//.test(s)
          ? "Firefox"
          : /Chrome\//.test(s)
            ? "Chrome"
            : /Safari\//.test(s)
              ? "Safari"
              : "";
  const os = /Android/.test(s)
    ? "Android"
    : /iPhone|iPad|iPod/.test(s)
      ? "iPhone"
      : /Mac OS X/.test(s)
        ? "Mac"
        : /Windows/.test(s)
          ? "Windows"
          : /Linux/.test(s)
            ? "Linux"
            : "";
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || "A browser";
}

export class WebSessions {
  constructor(
    private readonly pool: pg.Pool,
    private readonly tenantId: string,
    private readonly seconds = ME_SESSION_SECONDS,
  ) {}

  /** Stores a new session and returns the cookie value (shown once, never stored). */
  async issue(account: Address, level: SessionLevel, provider: SessionProvider, device: string): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await withTenantTx(this.pool, this.tenantId, (c) =>
      c.query(
        `INSERT INTO web_sessions (tenant_id, session_hash, smart_account, level, provider, device, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
        [
          this.tenantId,
          hashOf(token),
          hexToBuf(getAddress(account)),
          level,
          provider,
          device.slice(0, 80),
          this.seconds,
        ],
      ),
    );
    return token;
  }

  /** The live session this cookie names, or null (unknown, expired or revoked). */
  async resolve(token: string | undefined): Promise<WebSession | null> {
    if (!token || !TOKEN.test(token)) return null;
    const h = hashOf(token);
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query<{ a: Buffer; level: SessionLevel; provider: SessionProvider; stale: boolean }>(
        `SELECT smart_account AS a, level, provider, last_seen_at < now() - interval '1 minute' AS stale
           FROM web_sessions
          WHERE tenant_id = $1 AND session_hash = $2 AND revoked_at IS NULL AND expires_at > now()`,
        [this.tenantId, h],
      );
      const row = r.rows[0];
      if (!row) return null;
      if (row.stale)
        await c.query("UPDATE web_sessions SET last_seen_at = now() WHERE tenant_id = $1 AND session_hash = $2", [
          this.tenantId,
          h,
        ]);
      return {
        account: getAddress(bufToHex(row.a)),
        level: row.level,
        provider: row.provider,
        ref: h.toString("hex").slice(0, 16),
      };
    });
  }

  /** Ends the session this cookie names (sign out on this device). */
  async revoke(token: string | undefined): Promise<void> {
    if (!token || !TOKEN.test(token)) return;
    await withTenantTx(this.pool, this.tenantId, (c) =>
      c.query(
        "UPDATE web_sessions SET revoked_at = now() WHERE tenant_id = $1 AND session_hash = $2 AND revoked_at IS NULL",
        [this.tenantId, hashOf(token)],
      ),
    );
  }

  /** Ends one of this wallet's sessions by its list ref. True when one was live. */
  async revokeRef(account: Address, ref: string): Promise<boolean> {
    if (!/^[0-9a-f]{16}$/.test(ref)) return false;
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query(
        `UPDATE web_sessions SET revoked_at = now()
          WHERE tenant_id = $1 AND smart_account = $2 AND substr(encode(session_hash, 'hex'), 1, 16) = $3
            AND revoked_at IS NULL AND expires_at > now()`,
        [this.tenantId, hexToBuf(getAddress(account)), ref],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  /** "Sign out everywhere": ends every live session of this wallet, or only those from one provider. */
  async revokeAll(account: Address, provider?: SessionProvider): Promise<number> {
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query(
        `UPDATE web_sessions SET revoked_at = now()
          WHERE tenant_id = $1 AND smart_account = $2 AND revoked_at IS NULL AND expires_at > now()
            AND ($3::text IS NULL OR provider = $3)`,
        [this.tenantId, hexToBuf(getAddress(account)), provider ?? null],
      );
      return r.rowCount ?? 0;
    });
  }

  /** The wallet's live sessions, newest first, for "Signed-in devices". */
  async list(account: Address, current: WebSession | null): Promise<SessionRow[]> {
    return withTenantTx(this.pool, this.tenantId, async (c) => {
      const r = await c.query<{
        h: Buffer;
        level: SessionLevel;
        provider: SessionProvider;
        device: string;
        created_at: Date;
        last_seen_at: Date;
      }>(
        `SELECT session_hash AS h, level, provider, device, created_at, last_seen_at FROM web_sessions
          WHERE tenant_id = $1 AND smart_account = $2 AND revoked_at IS NULL AND expires_at > now()
          ORDER BY created_at DESC LIMIT 50`,
        [this.tenantId, hexToBuf(getAddress(account))],
      );
      return r.rows.map((x) => {
        const ref = x.h.toString("hex").slice(0, 16);
        return {
          ref,
          level: x.level,
          provider: x.provider,
          device: x.device,
          createdAt: iso(x.created_at),
          lastSeenAt: iso(x.last_seen_at),
          current: ref === current?.ref,
        };
      });
    });
  }
}

export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) {
      try {
        return decodeURIComponent(v.join("="));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function meCookie(value: string, maxAge: number, secure: boolean): string {
  return [
    `${ME_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
