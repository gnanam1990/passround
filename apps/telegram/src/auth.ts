// Telegram authenticity (FR-13, NFR-03): webhook secret token and Mini App initData.
// Both are verified before anything is acknowledged or recorded.
import { createHmac, timingSafeEqual } from "node:crypto";

/** Per-adapter webhook secret derived from the deployment secret (never stored, never logged). */
export function webhookSecretFor(deploymentSecret: string, adapterAccountId: string): string {
  return createHmac("sha256", deploymentSecret).update(`passround/telegram-webhook/${adapterAccountId}`).digest("hex");
}

/** Constant-time check of the X-Telegram-Bot-Api-Secret-Token header. */
export function verifyWebhookSecret(header: string | string[] | undefined, expected: string): boolean {
  if (typeof header !== "string") return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
  language_code?: string;
}

export interface VerifiedInitData {
  user: TelegramUser;
  authDate: number;
  startParam: string | null;
  queryId: string | null;
}

export type InitDataFailure = "MISSING_HASH" | "BAD_HASH" | "STALE" | "MISSING_USER" | "MALFORMED";

/**
 * Validates Telegram Mini App initData: secret_key = HMAC_SHA256(key="WebAppData", bot_token);
 * hash = hex(HMAC_SHA256(secret_key, data_check_string)) with fields sorted, excluding `hash`.
 */
export function verifyInitData(
  initData: string,
  botToken: string,
  opts: { maxAgeSeconds: number; nowSeconds?: number },
): { ok: true; value: VerifiedInitData } | { ok: false; reason: InitDataFailure } {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { ok: false, reason: "MALFORMED" };
  }
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: "MISSING_HASH" };
  const pairs: string[] = [];
  for (const [k, v] of params) if (k !== "hash") pairs.push(`${k}=${v}`);
  pairs.sort();
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(hash))) return { ok: false, reason: "BAD_HASH" };
  const authDate = Number(params.get("auth_date"));
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(authDate) || now - authDate > opts.maxAgeSeconds || authDate - now > 60)
    return { ok: false, reason: "STALE" };
  let user: TelegramUser;
  try {
    user = JSON.parse(params.get("user") ?? "");
  } catch {
    return { ok: false, reason: "MISSING_USER" };
  }
  if (!user || typeof user.id !== "number") return { ok: false, reason: "MISSING_USER" };
  return {
    ok: true,
    value: { user, authDate, startParam: params.get("start_param"), queryId: params.get("query_id") },
  };
}

/** Builds a correctly signed initData string (simulator and tests only). */
export function signInitData(botToken: string, fields: Record<string, string>): string {
  const pairs = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort();
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  const p = new URLSearchParams(fields);
  p.set("hash", hash);
  return p.toString();
}

/** Platform-scoped aliases a verified Telegram user can prove. */
export function aliasesOf(user: TelegramUser): string[] {
  const out = [`tg:id:${user.id}`];
  if (user.username) out.push(`tg:@${user.username.toLowerCase()}`);
  return out;
}
