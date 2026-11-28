// Encrypted offchain identity storage and recipient mapping history (FR-03, FR-15, INV-11).
import { getAddress, type Address, type Hex } from "viem";
import { ALIAS_PREFIX, CHANNEL_CODES, CHANNELS, DomainError, channelOfCode, type Channel } from "./codes.ts";
import { bufToHex, hexToBuf, type Tx } from "./db.ts";
import { DOMAINS, type TenantKeys } from "./keys.ts";
import { UNEXECUTED_STATES } from "./state-machine.ts";

export type IdentityKind = "CONVERSATION" | "SOURCE_MESSAGE" | "SENDER" | "RECIPIENT_ALIAS" | "DELIVERY_TARGET";

export function subjectDigest(keys: TenantKeys, kind: IdentityKind, raw: string): Hex {
  return keys.commit(`Passround.Identity.${kind}.v1`, raw);
}

/** Stores the raw identifier encrypted; idempotent per (tenant, kind, subject). Returns identity_id. */
export async function storeIdentity(c: Tx, keys: TenantKeys, kind: IdentityKind, raw: string): Promise<bigint> {
  const digest = subjectDigest(keys, kind, raw);
  const sealed = keys.encrypt(raw, `${kind}|${digest}`);
  const ins = await c.query<{ identity_id: string }>(
    `INSERT INTO encrypted_identities (tenant_id, kind, subject_digest, key_version, nonce, ciphertext)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, kind, subject_digest) DO NOTHING RETURNING identity_id`,
    [keys.tenantId, kind, hexToBuf(digest), sealed.keyVersion, sealed.nonce, sealed.ciphertext],
  );
  if (ins.rows[0]) return BigInt(ins.rows[0].identity_id);
  const sel = await c.query<{ identity_id: string }>(
    "SELECT identity_id FROM encrypted_identities WHERE tenant_id = $1 AND kind = $2 AND subject_digest = $3",
    [keys.tenantId, kind, hexToBuf(digest)],
  );
  return BigInt(sel.rows[0]!.identity_id);
}

export async function readIdentity(c: Tx, keys: TenantKeys, identityId: bigint): Promise<string | null> {
  const r = await c.query<{ kind: IdentityKind; subject_digest: Buffer; nonce: Buffer; ciphertext: Buffer }>(
    "SELECT kind, subject_digest, nonce, ciphertext FROM encrypted_identities WHERE tenant_id = $1 AND identity_id = $2",
    [keys.tenantId, identityId.toString()],
  );
  const row = r.rows[0];
  if (!row) return null;
  return keys.decrypt(row.nonce, row.ciphertext, `${row.kind}|${bufToHex(row.subject_digest)}`);
}

// ------------------------------------------------------------- mappings

export type MappingStatus = "UNLINKED" | "ACTIVE" | "REVOKED";

export interface RecipientMapping {
  mappingId: string;
  channel: Channel;
  recipientCommitment: Hex;
  version: bigint;
  status: MappingStatus;
  wallet: Address | null;
}

export function aliasChannel(alias: string): Channel {
  const ch = CHANNELS.find((c) => alias.startsWith(`${ALIAS_PREFIX[c]}:`));
  if (ch) return ch;
  throw new DomainError("MAPPING_UNVERIFIED", "alias must be platform-scoped (tg:, im:, wa:, dc:, sl: or sm:)");
}

/** Recipient commitment: tenant-salted, domain-separated, nonidentifying (INV-05). */
export function recipientCommitmentFor(keys: TenantKeys, alias: string): Hex {
  return keys.commit(DOMAINS.recipient, CHANNEL_CODES[aliasChannel(alias)], alias);
}

export function aliasLookupDigest(keys: TenantKeys, alias: string): Hex {
  return keys.commit(DOMAINS.aliasLookup, alias);
}

async function currentVersion(c: Tx, tenantId: string, mappingId: string) {
  const r = await c.query<{ version: string; status: MappingStatus; wallet: Buffer | null }>(
    `SELECT version, status, wallet FROM recipient_mapping_versions
     WHERE tenant_id = $1 AND mapping_id = $2 ORDER BY version DESC LIMIT 1`,
    [tenantId, mappingId],
  );
  return r.rows[0];
}

/** Registers a platform-scoped party at version 1 (idempotent on alias). */
export async function registerParty(
  c: Tx,
  keys: TenantKeys,
  alias: string,
  initial: { status: MappingStatus; wallet?: Address; reason: string },
): Promise<RecipientMapping> {
  const existing = await resolveAlias(c, keys, alias);
  if (existing) return existing;
  const channel = aliasChannel(alias);
  const mappingId = crypto.randomUUID();
  const commitment = recipientCommitmentFor(keys, alias);
  const aliasIdentityId = await storeIdentity(c, keys, "RECIPIENT_ALIAS", alias);
  await c.query(
    `INSERT INTO recipients (tenant_id, mapping_id, channel_code, alias_lookup_digest, recipient_commitment, alias_identity_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      keys.tenantId,
      mappingId,
      hexToBuf(CHANNEL_CODES[channel]),
      hexToBuf(aliasLookupDigest(keys, alias)),
      hexToBuf(commitment),
      aliasIdentityId.toString(),
    ],
  );
  // Version 0 = no onchain binding yet. ACTIVE registration at version 1 only seeds a party whose
  // registry binding version 1 already exists (fixtures or migration of known state).
  const version = initial.status === "UNLINKED" ? 0n : 1n;
  await c.query(
    `INSERT INTO recipient_mapping_versions (tenant_id, mapping_id, version, status, wallet, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      keys.tenantId,
      mappingId,
      version.toString(),
      initial.status,
      initial.wallet ? hexToBuf(getAddress(initial.wallet)) : null,
      initial.reason,
    ],
  );
  return {
    mappingId,
    channel,
    recipientCommitment: commitment,
    version,
    status: initial.status,
    wallet: initial.wallet ? getAddress(initial.wallet) : null,
  };
}

export async function resolveAlias(c: Tx, keys: TenantKeys, alias: string): Promise<RecipientMapping | null> {
  const r = await c.query<{ mapping_id: string; channel_code: Buffer; recipient_commitment: Buffer }>(
    "SELECT mapping_id, channel_code, recipient_commitment FROM recipients WHERE tenant_id = $1 AND alias_lookup_digest = $2",
    [keys.tenantId, hexToBuf(aliasLookupDigest(keys, alias))],
  );
  const row = r.rows[0];
  if (!row) return null;
  return getMapping(c, keys.tenantId, row.mapping_id);
}

export async function getMapping(c: Tx, tenantId: string, mappingId: string): Promise<RecipientMapping | null> {
  const r = await c.query<{ channel_code: Buffer; recipient_commitment: Buffer }>(
    "SELECT channel_code, recipient_commitment FROM recipients WHERE tenant_id = $1 AND mapping_id = $2",
    [tenantId, mappingId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const v = await currentVersion(c, tenantId, mappingId);
  if (!v) return null;
  return {
    mappingId,
    channel: channelOfCode(bufToHex(row.channel_code)),
    recipientCommitment: bufToHex(row.recipient_commitment),
    version: BigInt(v.version),
    status: v.status,
    wallet: v.wallet ? getAddress(bufToHex(v.wallet)) : null,
  };
}

export interface MappingChangeResult {
  mapping: RecipientMapping;
  invalidatedIntentIds: Hex[];
}

/**
 * Appends the next mapping version (never rewrites history) and, in the same transaction,
 * rejects every unexecuted intent bound to an older version (INV-11). Executed intents are
 * untouched: their economic outcome is owned by the chain and reconciliation.
 */
export async function appendMappingVersion(
  c: Tx,
  keys: TenantKeys,
  mappingId: string,
  next: { status: MappingStatus; wallet?: Address | null; reason: string; expectedVersion?: bigint },
  invalidate: (c: Tx, intentId: Hex, reason: string) => Promise<void>,
): Promise<MappingChangeResult> {
  // Serialize writers per mapping without granting UPDATE on the immutable recipients table.
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [`mapping:${keys.tenantId}:${mappingId}`]);
  const cur = await currentVersion(c, keys.tenantId, mappingId);
  if (!cur) throw new DomainError("NOT_FOUND", "mapping not found");
  const curVersion = BigInt(cur.version);
  if (next.expectedVersion !== undefined && next.expectedVersion !== curVersion) {
    throw new DomainError("VERSION_CONFLICT", `mapping is at version ${curVersion}, expected ${next.expectedVersion}`);
  }
  const version = curVersion + 1n;
  const wallet = next.status === "ACTIVE" ? getAddress(next.wallet!) : null;
  await c.query(
    `INSERT INTO recipient_mapping_versions (tenant_id, mapping_id, version, status, wallet, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [keys.tenantId, mappingId, version.toString(), next.status, wallet ? hexToBuf(wallet) : null, next.reason],
  );
  const stale = await c.query<{ intent_id: Buffer }>(
    `SELECT intent_id FROM payment_intents
     WHERE tenant_id = $1 AND recipient_mapping_id = $2 AND recipient_mapping_version < $3 AND state = ANY($4)
       AND mode <> 2 -- a reserved payment names no wallet; its release is checked against the binding then
     ORDER BY created_at FOR UPDATE`,
    [keys.tenantId, mappingId, version.toString(), [...UNEXECUTED_STATES]],
  );
  const invalidated: Hex[] = [];
  for (const row of stale.rows) {
    const id = bufToHex(row.intent_id);
    await invalidate(c, id, "APPROVAL_SNAPSHOT_STALE");
    invalidated.push(id);
  }
  const mapping = await getMapping(c, keys.tenantId, mappingId);
  return { mapping: mapping!, invalidatedIntentIds: invalidated };
}
