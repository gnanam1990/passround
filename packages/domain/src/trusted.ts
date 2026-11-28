// DR-0033 trusted people. A sender who released a reservation with the passkey may trust that exact wallet. A later
// payment to the same identity (another app's username or a phone number, DR-0032) is then DIRECT while the
// identity's binding still names that wallet at that version; any binding change ends the trust by itself.
import { getAddress, type Address } from "viem";
import { bufToHex, hexToBuf, type Tx } from "./db.ts";
import type { RecipientMapping } from "./identity.ts";

/** Records (or renews) trust in `wallet` at binding `version` for the identity `mappingId`. */
export async function trustRecipient(
  c: Tx,
  tenantId: string,
  p: { sender: Address; mappingId: string; wallet: Address; version: bigint },
): Promise<void> {
  if (getAddress(p.sender) === getAddress(p.wallet)) return;
  await c.query(
    `INSERT INTO trusted_recipients (tenant_id, sender_wallet, mapping_id, wallet, binding_version)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, sender_wallet, mapping_id) DO UPDATE
       SET wallet = $4, binding_version = $5, trusted_at = now(), removed_at = NULL`,
    [tenantId, hexToBuf(getAddress(p.sender)), p.mappingId, hexToBuf(getAddress(p.wallet)), p.version.toString()],
  );
}

/**
 * True when `sender` trusts this identity's current wallet: either this identity at its current binding version
 * (trusted at a release), or the wallet itself (trusted on the website by username or address). Either way the
 * payment can only go to the wallet the registry binding names now, and the sender chose that wallet.
 */
export async function isTrusted(c: Tx, tenantId: string, sender: Address, m: RecipientMapping): Promise<boolean> {
  if (m.status !== "ACTIVE" || !m.wallet) return false;
  const r = await c.query(
    `SELECT 1 FROM trusted_recipients
      WHERE tenant_id = $1 AND sender_wallet = $2 AND mapping_id = $3 AND removed_at IS NULL
        AND wallet = $4 AND binding_version = $5
     UNION ALL
     SELECT 1 FROM trusted_wallets
      WHERE tenant_id = $1 AND sender_wallet = $2 AND wallet = $4 AND removed_at IS NULL`,
    [tenantId, hexToBuf(getAddress(sender)), m.mappingId, hexToBuf(getAddress(m.wallet)), m.version.toString()],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Trusts a wallet that already has Passround (website, signed with the sender's passkey). */
export async function trustWallet(c: Tx, tenantId: string, p: { sender: Address; wallet: Address }): Promise<void> {
  if (getAddress(p.sender) === getAddress(p.wallet)) return;
  await c.query(
    `INSERT INTO trusted_wallets (tenant_id, sender_wallet, wallet) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, sender_wallet, wallet) DO UPDATE SET trusted_at = now(), removed_at = NULL`,
    [tenantId, hexToBuf(getAddress(p.sender)), hexToBuf(getAddress(p.wallet))],
  );
}

/** The wallets the sender trusted on the website, newest first. */
export async function trustedWalletsOf(
  c: Tx,
  tenantId: string,
  sender: Address,
): Promise<{ wallet: Address; trustedAt: string }[]> {
  const r = await c.query<{ wallet: Buffer; trusted_at: Date }>(
    `SELECT wallet, trusted_at FROM trusted_wallets
      WHERE tenant_id = $1 AND sender_wallet = $2 AND removed_at IS NULL ORDER BY trusted_at DESC LIMIT 100`,
    [tenantId, hexToBuf(getAddress(sender))],
  );
  return r.rows.map((x) => ({
    wallet: getAddress(bufToHex(x.wallet)),
    trustedAt: x.trusted_at.toISOString().replace(/\.\d{3}Z$/, "Z"),
  }));
}

export async function untrustWallet(c: Tx, tenantId: string, sender: Address, wallet: Address): Promise<boolean> {
  const r = await c.query(
    `UPDATE trusted_wallets SET removed_at = now()
      WHERE tenant_id = $1 AND sender_wallet = $2 AND wallet = $3 AND removed_at IS NULL`,
    [tenantId, hexToBuf(getAddress(sender)), hexToBuf(getAddress(wallet))],
  );
  return (r.rowCount ?? 0) > 0;
}

/** True when the address is an Passround wallet: it has a username or a linked chat. */
export async function isPassroundWallet(c: Tx, tenantId: string, wallet: Address): Promise<boolean> {
  const w = hexToBuf(getAddress(wallet));
  const r = await c.query(
    `SELECT 1 FROM usernames WHERE tenant_id = $1 AND smart_account = $2
     UNION ALL
     SELECT 1 FROM wallet_identities WHERE tenant_id = $1 AND smart_account = $2 AND unlinked_at IS NULL
     LIMIT 1`,
    [tenantId, w],
  );
  return (r.rowCount ?? 0) > 0;
}

export interface TrustedEntry {
  mappingId: string;
  wallet: Address;
  bindingVersion: string;
  trustedAt: string;
}

/** The sender's trusted people, newest first. */
export async function trustedOf(c: Tx, tenantId: string, sender: Address): Promise<TrustedEntry[]> {
  const r = await c.query<{ mapping_id: string; wallet: Buffer; binding_version: string; trusted_at: Date }>(
    `SELECT mapping_id, wallet, binding_version::text, trusted_at FROM trusted_recipients
      WHERE tenant_id = $1 AND sender_wallet = $2 AND removed_at IS NULL ORDER BY trusted_at DESC LIMIT 100`,
    [tenantId, hexToBuf(getAddress(sender))],
  );
  return r.rows.map((x) => ({
    mappingId: x.mapping_id,
    wallet: getAddress(bufToHex(x.wallet)),
    bindingVersion: x.binding_version,
    trustedAt: x.trusted_at.toISOString().replace(/\.\d{3}Z$/, "Z"),
  }));
}

/** Removes trust; later payments to that identity are reserved again. Returns false if there was none. */
export async function untrustRecipient(c: Tx, tenantId: string, sender: Address, mappingId: string): Promise<boolean> {
  const r = await c.query(
    `UPDATE trusted_recipients SET removed_at = now()
      WHERE tenant_id = $1 AND sender_wallet = $2 AND mapping_id = $3 AND removed_at IS NULL`,
    [tenantId, hexToBuf(getAddress(sender)), mappingId],
  );
  return (r.rowCount ?? 0) > 0;
}
