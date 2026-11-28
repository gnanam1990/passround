// DR-0032: who a payment command names. `@ravi`, `@ravi.arc` and `ravi@arc` are the Passround username `ravi`.
// Another app's username carries that app's tag (`@ravi.tg`, `@ravi.dc`, `@ravi.ig`), and a person without a
// username is named by phone number (`+919876543210`). A tagged name or a phone number is always paid as a
// reservation the sender releases (DR-0003), never straight to a wallet: the server never decides who owns a
// name in another app (INV-10).
import { getAddress, type Address, type Hex } from "viem";
import { ALIAS_PREFIX, CHANNEL_CODES, type Channel } from "./codes.ts";
import { channelOfCode } from "./codes.ts";
import { bufToHex, hexToBuf, type Tx } from "./db.ts";
import { aliasLookupDigest, readIdentity, storeIdentity } from "./identity.ts";
import type { TenantKeys } from "./keys.ts";
import { usernameRef } from "./usernames.ts";

/** The apps whose usernames can be paid with a tag, and how each tag is written. */
export type TagApp = "TELEGRAM" | "DISCORD" | "INSTAGRAM" | "X";
export const TAGS: Record<string, TagApp> = { tg: "TELEGRAM", dc: "DISCORD", ig: "INSTAGRAM", x: "X" };
export const TAG_OF: Record<TagApp, string> = { TELEGRAM: "tg", DISCORD: "dc", INSTAGRAM: "ig", X: "x" };
/** Tags that create a reservation. X usernames are proven by X's own DM API (DR-0034). */
export const LIVE_TAGS: ReadonlySet<TagApp> = new Set(["TELEGRAM", "DISCORD", "INSTAGRAM", "X"]);
/** Suffixes an Passround username may not end with, so `@name.tg` can never also be somebody's username. */
export const TAG_SUFFIXES: readonly string[] = ["tg", "dc", "ig", "x", "wa", "arc"];

/** Each app's own username rules (lower-cased). */
const TAG_NAME: Record<TagApp, RegExp> = {
  TELEGRAM: /^[a-z][a-z0-9_]{3,30}[a-z0-9]$/,
  DISCORD: /^(?!.*\.\.)[a-z0-9_.]{2,32}$/,
  INSTAGRAM: /^(?!.*\.\.)[a-z0-9._]{1,30}$/,
  X: /^[a-z0-9_]{1,15}$/,
};
const ALIAS_APP: Record<TagApp, Channel> = { TELEGRAM: "TELEGRAM", DISCORD: "DISCORD", INSTAGRAM: "INSTAGRAM", X: "X" };

export const APP_NAME: Record<TagApp, string> = {
  TELEGRAM: "Telegram",
  DISCORD: "Discord",
  INSTAGRAM: "Instagram",
  X: "X",
};

export type RecipientRef =
  | { kind: "USERNAME"; handle: string }
  | { kind: "TAG"; app: TagApp; name: string; alias: string }
  | { kind: "PHONE"; digits: string }
  | { kind: "ADDRESS"; address: string }
  /** DR-0051: an email address; always held, and the address's owner proves it with the link Passround emails them. */
  | { kind: "EMAIL"; address: string }
  /** Looks like a recipient but cannot be one; `hint` is a whole sentence for the reply. */
  | { kind: "BAD"; hint: string };

/** The alias a tagged username is stored under: `tg:@ravi`, `dc:@ravi`, `ig:@ravi`, `xc:@ravi`. */
export function tagAlias(app: TagApp, name: string): string {
  return `${ALIAS_PREFIX[ALIAS_APP[app]]}:@${name}`;
}

/** Any token that could be meant as a recipient: `@x`, `@x.tg`, `x.arc`, `x@arc`, `+91…`, `0x…`. */
export const RECIPIENT_TOKEN =
  /(?:@[A-Za-z0-9._]{1,40}|[A-Za-z0-9._]{3,20}(?:\.arc|@arc)|\+\d[\d-]{5,22}|0x[0-9a-fA-F]{40})/;

/**
 * Reads one recipient token. Never consults the database: an unknown username is refused later, when the
 * payment is accepted, with no intent created.
 */
export function parseRecipient(token: string): RecipientRef | null {
  const t = String(token ?? "").trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(t)) return { kind: "ADDRESS", address: t };
  if (t.startsWith("+")) {
    const digits = t.slice(1).replace(/-/g, "");
    // E.164: a country code that does not start with 0, at most 15 digits in all.
    if (!/^[1-9]\d{6,14}$/.test(digits))
      return { kind: "BAD", hint: "Write the phone number with its country code and no spaces, like +919876543210." };
    return { kind: "PHONE", digits };
  }
  const tagged = /^@([A-Za-z0-9._]{1,40})\.(tg|dc|ig|x|wa)$/i.exec(t);
  if (tagged) {
    const name = tagged[1]!.toLowerCase();
    const tag = tagged[2]!.toLowerCase();
    if (tag === "wa")
      return { kind: "BAD", hint: "Pay a WhatsApp user by phone number, like +919876543210, in a private chat." };
    const app = TAGS[tag]!;
    if (!TAG_NAME[app].test(name)) return { kind: "BAD", hint: `That is not a valid ${APP_NAME[app]} username.` };
    if (!LIVE_TAGS.has(app)) return { kind: "BAD", hint: `Paying ${APP_NAME[app]} usernames is not available yet.` };
    return { kind: "TAG", app, name, alias: tagAlias(app, name) };
  }
  const handle = usernameRef(t) ?? (/^@[A-Za-z0-9._]+$/.test(t) ? usernameRef(`${t}.arc`) : null);
  if (handle) return { kind: "USERNAME", handle };
  if (/^@[A-Za-z0-9._]+$/.test(t))
    return { kind: "BAD", hint: `No Passround user ${t}. ${tagHint(t.slice(1).toLowerCase())}` };
  // DR-0051: after the username forms, so `name@arc` stays a username.
  const email = t.includes("@") && !t.startsWith("@") ? normalizeEmail(t) : null;
  if (email) return { kind: "EMAIL", address: email };
  return null;
}

/** The reply part that tells a sender how to pay someone in another app. */
export function tagHint(name: string): string {
  const n = name.replace(/\.arc$/, "");
  return `To pay someone in another app, add its tag: @${n}.tg (Telegram), @${n}.dc (Discord) or @${n}.ig (Instagram).`;
}

/** How a recipient is shown in a reply. A phone number is always masked: `+91••••••3210`. */
export function maskPhone(digits: string): string {
  return `+${digits.slice(0, 2)}${"•".repeat(Math.max(digits.length - 6, 2))}${digits.slice(-4)}`;
}

/**
 * The opaque, tenant-keyed platform id of a chat account: `<prefix>_<32 hex>` (INV-05). A WhatsApp sender and a
 * phone-number recipient use the same function, so paying a number is paying that number's WhatsApp identity.
 */
export function channelPlatformId(keys: TenantKeys, channel: Channel, rawId: string): string {
  const h = keys.commit("Passround.ChannelSender.v1", CHANNEL_CODES[channel], rawId);
  return `${ALIAS_PREFIX[channel]}_${h.slice(2, 34)}`;
}

/** The alias a phone number is paid under: the WhatsApp identity of that number (`wa:id:wa_<hash>`). */
export function phoneAlias(keys: TenantKeys, digits: string): string {
  return `${ALIAS_PREFIX.WHATSAPP}:id:${channelPlatformId(keys, "WHATSAPP", digits)}`;
}

/**
 * DR-0051: the alias an email address is paid under: a tenant-keyed digest of the address (`wb:em:em_<hash>`), so
 * the address itself is never an alias, a lookup key or a commitment input in the clear.
 */
export function emailAlias(keys: TenantKeys, address: string): string {
  const h = keys.commit("Passround.EmailRecipient.v1", address);
  return `${ALIAS_PREFIX.WEB}:em:em_${h.slice(2, 34)}`;
}

/** Aliases that are always reserved, never paid straight: another app's username, a phone number or an email. */
export const ALWAYS_RESERVED_ALIAS =
  /^(?:(?:tg|dc|ig|xc):@[a-z0-9._]{1,40}|wa:id:wa_[0-9a-f]{32}|wb:em:em_[0-9a-f]{32})$/;

// ------------------------------------------------------------------ section 4: proven usernames

/** Commitment to the chat account that proved a username, so a renamed account drops its old name. */
export function provenPlatformDigest(keys: TenantKeys, platformKey: string): Hex {
  return keys.commit("Passround.ProvenPlatform.v1", platformKey);
}

/**
 * Records that `wallet`'s chat account (`platformKey`, e.g. `TELEGRAM:<user id>`) holds `alias` now, proven by
 * that app's own authentication. A name proven by another account moves to it; a name this account held
 * before is dropped. Stores only keyed digests, never the name.
 */
export async function recordProvenUsername(
  c: Tx,
  keys: TenantKeys,
  p: { alias: string; platformKey: string; wallet: Address },
): Promise<void> {
  const digest = hexToBuf(aliasLookupDigest(keys, p.alias));
  const platform = hexToBuf(provenPlatformDigest(keys, p.platformKey));
  await c.query(
    "DELETE FROM proven_usernames WHERE tenant_id = $1 AND platform_digest = $2 AND alias_lookup_digest <> $3",
    [keys.tenantId, platform, digest],
  );
  await c.query(
    `INSERT INTO proven_usernames (tenant_id, alias_lookup_digest, platform_digest, smart_account, proven_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (tenant_id, alias_lookup_digest) DO UPDATE
       SET platform_digest = $3, smart_account = $4, proven_at = now()
       WHERE proven_usernames.platform_digest <> $3 OR proven_usernames.smart_account <> $4
          OR proven_usernames.proven_at < now() - interval '1 hour'`,
    [keys.tenantId, digest, platform, hexToBuf(getAddress(p.wallet))],
  );
}

/** The wallet whose chat account last proved `alias`, and when; null if none did. */
export async function provenOwnerOf(
  c: Tx,
  keys: TenantKeys,
  alias: string,
): Promise<{ wallet: Address; provenAt: Date } | null> {
  const r = await c.query<{ smart_account: Buffer; proven_at: Date }>(
    "SELECT smart_account, proven_at FROM proven_usernames WHERE tenant_id = $1 AND alias_lookup_digest = $2",
    [keys.tenantId, hexToBuf(aliasLookupDigest(keys, alias))],
  );
  const row = r.rows[0];
  return row ? { wallet: getAddress(`0x${row.smart_account.toString("hex")}`), provenAt: row.proven_at } : null;
}

// ------------------------------------------------------------------ section 4: who connected, for the release step

const CHANNEL_APP: Partial<Record<Channel, string>> = {
  TELEGRAM: "Telegram",
  DISCORD: "Discord",
  INSTAGRAM: "Instagram",
  WHATSAPP: "WhatsApp",
  X: "X",
  IMESSAGE: "iMessage",
  SLACK: "Slack",
  SMS: "SMS",
  MESSENGER: "Messenger",
  REDDIT: "Reddit",
  WEB: "the website",
  GOOGLE_CHAT: "Google Chat",
  TEAMS: "Microsoft Teams",
  LINE: "LINE",
  VIBER: "Viber",
  WECHAT: "WeChat",
  RCS: "RCS",
  XMTP: "XMTP",
};

/** How a stored recipient alias is shown to the sender who paid it. A number is never shown, even masked. */
export function aliasLabel(alias: string): string | null {
  const tagged = /^(tg|dc|ig|xc):@(.+)$/.exec(alias);
  if (tagged) return `@${tagged[2]}.${tagged[1] === "xc" ? "x" : tagged[1]}`;
  if (/^wa:id:wa_[0-9a-f]{32}$/.test(alias)) return "the phone number you paid";
  if (/^wb:em:em_[0-9a-f]{32}$/.test(alias)) return "the email address you paid";
  return null;
}

/**
 * What the sender paid, for a held or claim payment whose wallet is not known yet: "@friend.tg", "the email
 * address you paid" or "the phone number you paid". Null when the mapping has no stored alias. Read-only.
 */
export async function recipientAliasLabel(c: Tx, keys: TenantKeys, mappingId: string): Promise<string | null> {
  const r = await c.query<{ alias_identity_id: string | null }>(
    "SELECT alias_identity_id FROM recipients WHERE tenant_id = $1 AND mapping_id = $2",
    [keys.tenantId, mappingId],
  );
  const id = r.rows[0]?.alias_identity_id;
  if (!id) return null;
  const alias = await readIdentity(c, keys, BigInt(id));
  return alias ? aliasLabel(alias) : null;
}

/**
 * DR-0032: what the sender's release step shows about the recipient: the app that proved the identity, the name the
 * sender paid (when stored), and when its wallet binding was confirmed. Read-only.
 */
export async function connectedRecipient(
  c: Tx,
  keys: TenantKeys,
  mappingId: string,
): Promise<{ app: string; name: string | null; connectedAt: string | null }> {
  const r = await c.query<{ channel_code: Buffer; alias_identity_id: string | null }>(
    "SELECT channel_code, alias_identity_id FROM recipients WHERE tenant_id = $1 AND mapping_id = $2",
    [keys.tenantId, mappingId],
  );
  const row = r.rows[0];
  if (!row) return { app: "", name: null, connectedAt: null };
  const alias = row.alias_identity_id ? await readIdentity(c, keys, BigInt(row.alias_identity_id)) : null;
  const b = await c.query<{ at: Date | null }>(
    `SELECT max(updated_at) AS at FROM binding_updates
      WHERE tenant_id = $1 AND mapping_id = $2 AND kind = 'BIND' AND state = 'CONFIRMED'`,
    [keys.tenantId, mappingId],
  );
  return {
    app: CHANNEL_APP[channelOfCode(bufToHex(row.channel_code))] ?? "",
    name: alias ? aliasLabel(alias) : null,
    connectedAt: b.rows[0]?.at ? b.rows[0].at.toISOString().replace(/\.\d{3}Z$/, "Z") : null,
  };
}

// ------------------------------------------------------------------ DR-0034: Passround tells a paid number itself

/** DR-0051: how an email recipient is shown: `pr•••@example.com`. */
export function maskEmail(address: string): string {
  const [local, domain] = address.split("@") as [string, string];
  return `${local.slice(0, 2)}${"•".repeat(3)}@${domain}`;
}

/**
 * DR-0051: queues the email that tells an address a payment is waiting for it. The address is stored only encrypted;
 * the worker sends once the sender's passkey has funded the reservation, with a one-time link that proves the inbox.
 */
export async function queueEmailInvite(c: Tx, keys: TenantKeys, invitationId: string, address: string): Promise<void> {
  const email = normalizeEmail(address);
  if (!email) return;
  const target = await storeIdentity(c, keys, "DELIVERY_TARGET", `EMAIL_INVITE:${email}`);
  await c.query(
    `INSERT INTO email_invites (tenant_id, invitation_id, target_identity_id) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, invitation_id) DO NOTHING`,
    [keys.tenantId, invitationId, target.toString()],
  );
}

/**
 * Queues a WhatsApp invitation to the number a reservation was made for. The number is stored only encrypted; the
 * worker sends it once the sender's passkey has funded the reservation and only if a Meta-approved template is set.
 */
export async function queuePhoneInvite(c: Tx, keys: TenantKeys, invitationId: string, digits: string): Promise<void> {
  if (!/^[1-9]\d{6,14}$/.test(digits)) return;
  const target = await storeIdentity(c, keys, "DELIVERY_TARGET", `WHATSAPP_INVITE:${digits}`);
  await c.query(
    `INSERT INTO phone_invites (tenant_id, invitation_id, target_identity_id) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, invitation_id) DO NOTHING`,
    [keys.tenantId, invitationId, target.toString()],
  );
}

/** Lowercased, trimmed email address, or null when it is not a plausible address (lifted helper). */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 6 || e.length > 254) return null;
  if (
    !/^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(e)
  )
    return null;
  return e;
}
