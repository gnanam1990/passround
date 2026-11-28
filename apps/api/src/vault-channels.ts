// DR-0010: which extra channels (WhatsApp, Discord, Slack, SMS) the configured vault accepts for vault payments.
// A channel is recorded in `vault_channels` only after the vault itself said so onchain (`supportsChannel`), and
// the preflight re-reads every recorded row onchain before the server starts. The V1 vault has no
// `supportsChannel`, so it can never be recorded. Switching the configured vault is refused while any vault
// payment on another vault is still open, because the workers and reconciler only watch the configured vault.
import type pg from "pg";
import type { Address, Hex } from "viem";
import { ClaimVaultArtifact } from "@passround/chain";
import { CHANNEL_CODES, hexToBuf, VAULT_CHANNEL_CODES, withAdminTx, type Channel } from "@passround/domain";

export const EXTRA_VAULT_CHANNELS = ["WHATSAPP", "DISCORD", "SLACK", "SMS"] as const satisfies readonly Channel[];
/** DR-0015: also accepted by ClaimVaultV3. Recorded only when the vault says so onchain; optional for a V2 vault. */
export const V3_VAULT_CHANNELS = ["MESSENGER", "INSTAGRAM"] as const satisfies readonly Channel[];
/**
 * DR-0035: channels a ClaimVaultV3 accepts only after its governance added them (proposeChannel, then
 * activateChannel after the 48-hour delay). The website (WB01) is one.
 */
export const GOVERNED_VAULT_CHANNELS = [
  "WEB",
  // DR-0053/DR-0054: held payments from these apps need the same governance step first.
  "GOOGLE_CHAT",
  "TEAMS",
  "LINE",
  "VIBER",
  "WECHAT",
  "RCS",
  "XMTP",
] as const satisfies readonly Channel[];
export type ExtraVaultChannel =
  (typeof EXTRA_VAULT_CHANNELS)[number] | (typeof V3_VAULT_CHANNELS)[number] | (typeof GOVERNED_VAULT_CHANNELS)[number];

/** States in which a vault payment has, or may still get, an effect on its vault. */
export const OPEN_VAULT_STATES = [
  "AUTHORIZED",
  "SUBMITTING",
  "SUBMITTED",
  "UNKNOWN",
  "CLAIMABLE",
  "REFUNDABLE",
  "RESERVED",
  "RELEASABLE",
] as const;

interface ContractReader {
  readContract(args: never): Promise<unknown>;
}

export interface VaultRef {
  tenantId: string;
  chainId: bigint;
  vault: Address;
}

/** Asks the vault onchain. Any failure (a V1 vault has no such function, or an RPC error) is a "no". */
export async function vaultAcceptsChannel(
  client: ContractReader,
  vault: Address,
  channel: Channel,
): Promise<{ ok: boolean; detail?: string }> {
  try {
    const r = await client.readContract({
      address: vault,
      abi: ClaimVaultArtifact.abi,
      functionName: "supportsChannel",
      args: [CHANNEL_CODES[channel]],
    } as never);
    return r === true ? { ok: true } : { ok: false, detail: "the vault says no" };
  } catch {
    return { ok: false, detail: "the vault has no supportsChannel (a V1 vault) or the RPC call failed" };
  }
}

export async function recordedVaultChannels(pool: pg.Pool, ref: VaultRef): Promise<ExtraVaultChannel[]> {
  const r = await withAdminTx(pool, (c) =>
    c.query<{ channel: ExtraVaultChannel }>(
      "SELECT channel FROM vault_channels WHERE tenant_id = $1 AND chain_id = $2 AND vault = $3 ORDER BY channel",
      [ref.tenantId, ref.chainId.toString(), hexToBuf(ref.vault)],
    ),
  );
  return r.rows.map((x) => x.channel);
}

/** The full channel-code set of the configured vault: the V1 codes plus every recorded extra channel. */
export function vaultChannelCodes(extra: readonly ExtraVaultChannel[]): Hex[] {
  return [...VAULT_CHANNEL_CODES, ...extra.map((c) => CHANNEL_CODES[c])] as Hex[];
}

/**
 * Records the extra channels after checking each one onchain. Writes nothing unless the vault accepts all of
 * them. Returns the channels the vault refused.
 */
export async function enableVaultChannels(
  pool: pg.Pool,
  client: ContractReader,
  ref: VaultRef,
  channels: readonly ExtraVaultChannel[] = EXTRA_VAULT_CHANNELS,
): Promise<{ refused: { channel: ExtraVaultChannel; detail: string }[] }> {
  const refused: { channel: ExtraVaultChannel; detail: string }[] = [];
  for (const ch of channels) {
    const r = await vaultAcceptsChannel(client, ref.vault, ch);
    if (!r.ok) refused.push({ channel: ch, detail: r.detail ?? "refused" });
  }
  if (refused.length) return { refused };
  await withAdminTx(pool, async (c) => {
    for (const ch of channels)
      await c.query(
        `INSERT INTO vault_channels (tenant_id, chain_id, vault, channel) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [ref.tenantId, ref.chainId.toString(), hexToBuf(ref.vault), ch],
      );
  });
  return { refused };
}

/** Open vault payments that belong to a vault other than the configured one. */
export async function openPaymentsOnOtherVaults(pool: pg.Pool, ref: VaultRef): Promise<{ vault: Hex; n: number }[]> {
  const r = await withAdminTx(pool, (c) =>
    c.query<{ vault: Buffer; n: number }>(
      `SELECT vault, count(*)::int AS n FROM payment_intents
       WHERE tenant_id = $1 AND mode IN (0, 1, 2) AND state = ANY($2::text[]) AND (chain_id <> $3 OR vault <> $4)
       GROUP BY vault ORDER BY vault`,
      [ref.tenantId, [...OPEN_VAULT_STATES], ref.chainId.toString(), hexToBuf(ref.vault)],
    ),
  );
  return r.rows.map((x) => ({ vault: `0x${x.vault.toString("hex")}` as Hex, n: x.n }));
}
