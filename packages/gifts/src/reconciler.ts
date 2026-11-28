// Reconciler (M05 step 3): reads the vault's own events from a cursor, in bounded chunks up to a safe block, and
// moves gifts and slots to what the chain says. Idempotent: replaying a range changes nothing. Notices are queued
// once per event through the gift outbox.
import type { Hex, Log } from "viem";
import { PassroundVaultArtifact } from "@passround/chain";
import { withTenantTx, type Tx } from "@passround/domain";
import type { GiftDeps } from "./types.ts";

export interface ReconcileOptions {
  /** First block to read when there is no cursor yet (the vault's deployment block). */
  startBlock?: bigint;
  /** Blocks behind the head treated as not yet final. */
  confirmations?: bigint;
  /** Largest block range per `eth_getLogs` call. */
  chunk?: bigint;
}

export interface ReconcileResult {
  fromBlock: bigint;
  toBlock: bigint;
  applied: number;
}

const REFUND_STATES: Record<number, string> = { 3: "REFUNDED_EXPIRED", 4: "REFUNDED_INELIGIBLE", 5: "CANCELLED" };

type VaultLog = Log & { eventName: string; args: Record<string, unknown> };

const cursorName = (d: GiftDeps) => `gifts:${d.tenantId}:${d.addresses.vault.toLowerCase()}`;

async function notice(c: Tx, d: GiftDeps, giftId: Hex, kind: string, dedupe: string, payload: object) {
  await c.query(
    `INSERT INTO gift_notices (tenant_id, gift_id, kind, dedupe_key, payload) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
    [d.tenantId, giftId, kind, dedupe, JSON.stringify(payload)],
  );
}

async function applyLog(c: Tx, d: GiftDeps, log: VaultLog): Promise<boolean> {
  const giftId = String(log.args.giftId).toLowerCase() as Hex;
  const tx = log.transactionHash;
  switch (log.eventName) {
    case "GiftFunded": {
      const r = await c.query<{ slots: number }>(
        `UPDATE gifts SET status = 'FUNDED', fund_tx = $3
          WHERE tenant_id = $1 AND gift_id = $2 AND status IN ('DRAFT', 'APPROVED') RETURNING slots`,
        [d.tenantId, giftId, tx],
      );
      const slots = r.rows[0]?.slots;
      if (slots === undefined) return false;
      await c.query(
        `INSERT INTO gift_slots (tenant_id, gift_id, slot, state)
         SELECT $1, $2, s, 'OPEN' FROM generate_series(0, $3 - 1) s ON CONFLICT DO NOTHING`,
        [d.tenantId, giftId, slots],
      );
      await notice(c, d, giftId, "FUNDED", `funded:${giftId}`, { giftId, tx });
      return true;
    }
    case "SlotClaimed": {
      const slot = Number(log.args.slot);
      const r = await c.query(
        `UPDATE gift_slots SET state = 'CLAIMED', recipient_account = $4, identity_commitment = $5, tx_hash = $6,
                updated_at = now()
          WHERE tenant_id = $1 AND gift_id = $2 AND slot = $3 AND state = 'OPEN'`,
        [d.tenantId, giftId, slot, String(log.args.recipient), String(log.args.identity).toLowerCase(), tx],
      );
      if (r.rowCount !== 1) return false;
      await c.query(
        `UPDATE tickets SET used_tx = $4 WHERE tenant_id = $1 AND gift_id = $2 AND slot = $3 AND used_tx IS NULL
            AND lower(recipient_account) = lower($5)`,
        [d.tenantId, giftId, slot, tx, String(log.args.recipient)],
      );
      await notice(c, d, giftId, "CLAIMED", `claimed:${giftId}:${slot}`, { giftId, slot, tx });
      return true;
    }
    case "SlotRefunded": {
      const slot = Number(log.args.slot);
      const state = REFUND_STATES[Number(log.args.reason)];
      if (!state) return false;
      const r = await c.query(
        `UPDATE gift_slots SET state = $4, tx_hash = $5, updated_at = now()
          WHERE tenant_id = $1 AND gift_id = $2 AND slot = $3 AND state = 'OPEN'`,
        [d.tenantId, giftId, slot, state, tx],
      );
      if (r.rowCount !== 1) return false;
      await notice(c, d, giftId, state, `${state.toLowerCase()}:${giftId}:${slot}`, { giftId, slot, tx });
      return true;
    }
    default:
      return false;
  }
}

async function closeSettledGifts(c: Tx, d: GiftDeps) {
  await c.query(
    `UPDATE gifts g SET status = 'CLOSED', closed_at = now()
      WHERE g.tenant_id = $1 AND g.status = 'FUNDED'
        AND NOT EXISTS (SELECT 1 FROM gift_slots s
                         WHERE s.tenant_id = g.tenant_id AND s.gift_id = g.gift_id AND s.state = 'OPEN')`,
    [d.tenantId],
  );
}

/** Reads one chunk of vault events after the cursor and applies them. Call repeatedly; it never skips a block. */
export async function reconcileGifts(d: GiftDeps, opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  const confirmations = opts.confirmations ?? 0n;
  const chunk = opts.chunk ?? 5_000n;
  const head = await d.publicClient.getBlockNumber({ cacheTime: 0 });
  const safe = head > confirmations ? head - confirmations : 0n;
  const cursor = await d.pool.query<{ next_block: string }>("SELECT next_block FROM chain_cursors WHERE name = $1", [
    cursorName(d),
  ]);
  const fromBlock = cursor.rows[0] ? BigInt(cursor.rows[0].next_block) : (opts.startBlock ?? 0n);
  if (fromBlock > safe) return { fromBlock, toBlock: fromBlock - 1n, applied: 0 };
  const toBlock = fromBlock + chunk - 1n < safe ? fromBlock + chunk - 1n : safe;
  const logs = (await d.publicClient.getContractEvents({
    address: d.addresses.vault,
    abi: PassroundVaultArtifact.abi,
    fromBlock,
    toBlock,
  })) as unknown as VaultLog[];
  let applied = 0;
  await withTenantTx(d.pool, d.tenantId, async (c) => {
    for (const log of logs) if (await applyLog(c, d, log)) applied++;
    await closeSettledGifts(c, d);
  });
  await d.pool.query(
    `INSERT INTO chain_cursors (name, chain_id, contract, next_block) VALUES ($1, $2, $3, $4)
     ON CONFLICT (name) DO UPDATE SET next_block = EXCLUDED.next_block, updated_at = now()`,
    [cursorName(d), d.chainId.toString(), d.addresses.vault.toLowerCase(), (toBlock + 1n).toString()],
  );
  if (applied) d.log?.("gift.reconciled", { fromBlock: fromBlock.toString(), toBlock: toBlock.toString(), applied });
  return { fromBlock, toBlock, applied };
}

/** Reconciles until the cursor reaches the safe head. */
export async function reconcileAll(d: GiftDeps, opts: ReconcileOptions = {}): Promise<number> {
  let total = 0;
  for (;;) {
    const r = await reconcileGifts(d, opts);
    total += r.applied;
    if (r.toBlock < r.fromBlock) return total;
    const head = await d.publicClient.getBlockNumber({ cacheTime: 0 });
    if (r.toBlock + (opts.confirmations ?? 0n) >= head) return total;
  }
}
