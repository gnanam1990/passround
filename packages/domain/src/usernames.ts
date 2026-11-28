// DR-0012 Passround usernames. One username per passkey wallet and one wallet per username, claimed with that
// wallet's passkey (packages/policy wallet.ts). A payment to a username pays the wallet its owner proved, so
// every chat channel can pay it as a DR-0007 direct transfer, with no vault and no channel-code limit.
//
// Handles are ASCII only (no homoglyph of another name can exist), 3-20 characters, letters, digits, "." and
// "_", with no leading, trailing or repeated separator. They are shown as `@name.arc`; `name@arc` is accepted too.
import { getAddress, type Address } from "viem";
import { ALIAS_PREFIXES_RE } from "./codes.ts";
import { bufToHex, hexToBuf, type Tx } from "./db.ts";

export const USERNAME_SUFFIX = ".arc";
const HANDLE = /^[a-z0-9][a-z0-9._]{1,18}[a-z0-9]$/;

/** Names nobody may claim: they would impersonate the service, Arc, Circle or a system word. */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  "arc",
  "passround",
  "arc.relay",
  "arc_relay",
  "relay",
  "admin",
  "administrator",
  "support",
  "help",
  "helpdesk",
  "security",
  "official",
  "team",
  "staff",
  "root",
  "system",
  "circle",
  "usdc",
  "eurc",
  "wallet",
  "pay",
  "payments",
  "refund",
  "claim",
  "null",
  "undefined",
  "me",
  "you",
  "everyone",
  "all",
]);

function wellFormed(h: string): boolean {
  return HANDLE.test(h) && !/[._]{2}/.test(h) && !/^0x[0-9a-f]*$/.test(h);
}

/** The handle a person may claim from what they typed (`dewi`, `@dewi.arc`, `dewi@arc`), or null. */
export function claimableHandle(input: string): string | null {
  let h = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  if (h.endsWith(USERNAME_SUFFIX)) h = h.slice(0, -USERNAME_SUFFIX.length);
  else if (h.endsWith("@arc")) h = h.slice(0, -4);
  if (!wellFormed(h) || RESERVED_USERNAMES.has(h)) return null;
  // DR-0032: `@name.tg`, `@name.dc` and the like name another app's user, so no username may end that way.
  if (/\.(?:tg|dc|ig|x|wa|arc)$/.test(h)) return null;
  return h;
}

/**
 * A username inside a payment command written with its suffix: `@name.arc`, `name.arc` or `name@arc`
 * (case-insensitive). A bare `@name` is read by parseRecipient (recipients.ts), which treats it the same way
 * (DR-0032).
 */
export function usernameRef(token: string): string | null {
  const t = String(token ?? "").trim();
  const m = /^@?([A-Za-z0-9._]{3,20})\.arc$/i.exec(t) ?? /^([A-Za-z0-9._]{3,20})@arc$/i.exec(t);
  if (!m) return null;
  const h = m[1]!.toLowerCase();
  return wellFormed(h) ? h : null;
}

export const displayUsername = (handle: string): string => `@${handle}${USERNAME_SUFFIX}`;

/** Alias form a channel command uses for a username recipient: `<channel prefix>:u:<handle>`. */
export const USERNAME_ALIAS = new RegExp(`^(${ALIAS_PREFIXES_RE}):u:([a-z0-9._]{3,20})$`);

/** DR-0041: how many recorded wallet moves a lookup follows (one per domain move; a small bound keeps it cheap). */
const MAX_MOVES = 8;

/**
 * The wallet a username pays. DR-0041: when the wallet it was claimed with has moved (proven by both passkeys and
 * recorded in wallet_moves), the name follows to the wallet it moved to. The usernames row never changes.
 */
export async function walletOfUsername(c: Tx, tenantId: string, handle: string): Promise<Address | null> {
  const r = await c.query<{ w: Buffer }>(
    `WITH RECURSIVE m(w, depth) AS (
       SELECT smart_account, 0 FROM usernames WHERE tenant_id = $1 AND handle = $2
       UNION ALL
       SELECT x.to_wallet, m.depth + 1 FROM wallet_moves x JOIN m ON x.from_wallet = m.w
       WHERE x.tenant_id = $1 AND m.depth < $3
     )
     SELECT w FROM m ORDER BY depth DESC LIMIT 1`,
    [tenantId, handle, MAX_MOVES],
  );
  return r.rows[0] ? getAddress(bufToHex(r.rows[0].w)) : null;
}

/** The username that pays this wallet: its own, or (DR-0041) one claimed by a wallet that moved to it. */
export async function usernameOfWallet(c: Tx, tenantId: string, account: Address): Promise<string | null> {
  const r = await c.query<{ handle: string }>(
    `WITH RECURSIVE m(w, depth) AS (
       SELECT $2::bytea, 0
       UNION ALL
       SELECT x.from_wallet, m.depth + 1 FROM wallet_moves x JOIN m ON x.to_wallet = m.w
       WHERE x.tenant_id = $1 AND m.depth < $3
     )
     SELECT u.handle FROM usernames u JOIN m ON u.smart_account = m.w
     WHERE u.tenant_id = $1
       AND NOT EXISTS (SELECT 1 FROM wallet_moves y WHERE y.tenant_id = $1 AND y.from_wallet = $2)
     ORDER BY m.depth LIMIT 1`,
    [tenantId, hexToBuf(getAddress(account)), MAX_MOVES],
  );
  return r.rows[0]?.handle ?? null;
}

/** DR-0041: the wallet this one moved to (following later moves too), or null when it never moved. */
export async function movedWalletOf(c: Tx, tenantId: string, account: Address): Promise<Address | null> {
  const r = await c.query<{ w: Buffer; depth: number }>(
    `WITH RECURSIVE m(w, depth) AS (
       SELECT $2::bytea, 0
       UNION ALL
       SELECT x.to_wallet, m.depth + 1 FROM wallet_moves x JOIN m ON x.from_wallet = m.w
       WHERE x.tenant_id = $1 AND m.depth < $3
     )
     SELECT w, depth FROM m ORDER BY depth DESC LIMIT 1`,
    [tenantId, hexToBuf(getAddress(account)), MAX_MOVES],
  );
  const last = r.rows[0];
  return last && last.depth > 0 ? getAddress(bufToHex(last.w)) : null;
}

// ------------------------------------------------------------------ DR-0025 wallet profiles

export interface WalletPublicProfile {
  displayName: string;
  bio: string;
}

/** Trims, collapses whitespace and drops control characters; length limits match the table checks. */
export function cleanProfileText(raw: unknown, max: number): string {
  return (
    String(raw ?? "")
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max)
  );
}

export async function walletProfileText(c: Tx, tenantId: string, account: Address): Promise<WalletPublicProfile> {
  const r = await c.query<{ display_name: string; bio: string }>(
    "SELECT display_name, bio FROM wallet_profiles WHERE tenant_id = $1 AND smart_account = $2",
    [tenantId, hexToBuf(getAddress(account))],
  );
  return { displayName: r.rows[0]?.display_name ?? "", bio: r.rows[0]?.bio ?? "" };
}

export async function setWalletProfileText(
  c: Tx,
  tenantId: string,
  account: Address,
  input: { displayName: unknown; bio: unknown },
): Promise<WalletPublicProfile> {
  const displayName = cleanProfileText(input.displayName, 40);
  const bio = cleanProfileText(input.bio, 160);
  await c.query(
    `INSERT INTO wallet_profiles (tenant_id, smart_account, display_name, bio) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, smart_account) DO UPDATE SET display_name = $3, bio = $4, updated_at = now()`,
    [tenantId, hexToBuf(getAddress(account)), displayName, bio],
  );
  return { displayName, bio };
}

// ------------------------------------------------------------------ DR-0027 profile picture and banner

export type WalletImageKind = "avatar" | "banner";
export const WALLET_IMAGE_KINDS: readonly WalletImageKind[] = ["avatar", "banner"];
/** Largest accepted file per kind. The web app crops and re-encodes well below these before uploading. */
export const WALLET_IMAGE_MAX_BYTES: Record<WalletImageKind, number> = { avatar: 512 * 1024, banner: 1536 * 1024 };
export type WalletImageType = "image/png" | "image/jpeg" | "image/webp";

/**
 * The image type from the file's own leading bytes (PNG, JPEG or WebP), or null for anything else. What the
 * browser claims is not trusted: an SVG, HTML page or script renamed as an image is refused here.
 */
export function sniffImage(bytes: Uint8Array): WalletImageType | null {
  const at = (i: number, sig: number[]) => sig.every((b, k) => bytes[i + k] === b);
  if (bytes.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (bytes.length >= 3 && at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytes.length >= 12 && at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp";
  return null;
}

export interface WalletImage {
  contentType: WalletImageType;
  bytes: Buffer;
  /** First 16 hex characters of the SHA-256: a cache-busting version and an ETag. */
  version: string;
}

export async function walletImage(
  c: Tx,
  tenantId: string,
  account: Address,
  kind: WalletImageKind,
): Promise<WalletImage | null> {
  const r = await c.query<{ content_type: WalletImageType; bytes: Buffer; sha256: Buffer }>(
    "SELECT content_type, bytes, sha256 FROM wallet_images WHERE tenant_id = $1 AND smart_account = $2 AND kind = $3",
    [tenantId, hexToBuf(getAddress(account)), kind],
  );
  const row = r.rows[0];
  return row
    ? { contentType: row.content_type, bytes: row.bytes, version: row.sha256.toString("hex").slice(0, 16) }
    : null;
}

/** The current version of each image (null when none is set), for building cache-busting URLs. */
export async function walletImageVersions(
  c: Tx,
  tenantId: string,
  account: Address,
): Promise<Record<WalletImageKind, string | null>> {
  const r = await c.query<{ kind: WalletImageKind; sha256: Buffer }>(
    "SELECT kind, sha256 FROM wallet_images WHERE tenant_id = $1 AND smart_account = $2",
    [tenantId, hexToBuf(getAddress(account))],
  );
  const out: Record<WalletImageKind, string | null> = { avatar: null, banner: null };
  for (const row of r.rows) out[row.kind] = row.sha256.toString("hex").slice(0, 16);
  return out;
}

export async function setWalletImage(
  c: Tx,
  tenantId: string,
  account: Address,
  kind: WalletImageKind,
  contentType: WalletImageType,
  bytes: Buffer,
  sha256: Buffer,
): Promise<void> {
  await c.query(
    `INSERT INTO wallet_images (tenant_id, smart_account, kind, content_type, bytes, sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, smart_account, kind)
     DO UPDATE SET content_type = $4, bytes = $5, sha256 = $6, updated_at = now()`,
    [tenantId, hexToBuf(getAddress(account)), kind, contentType, bytes, sha256],
  );
}

export async function deleteWalletImage(c: Tx, tenantId: string, account: Address, kind: WalletImageKind) {
  await c.query("DELETE FROM wallet_images WHERE tenant_id = $1 AND smart_account = $2 AND kind = $3", [
    tenantId,
    hexToBuf(getAddress(account)),
    kind,
  ]);
}
