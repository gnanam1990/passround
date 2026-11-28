// Workers (M05 step 5 and 6): expiry refunds, corporate-action notices, the stock catalog, the gift notice outbox,
// and the 30-day eligibility purge. Each is safe to run again after a crash: the chain or the database decides
// what is still to do.
import type { Address, Hex } from "viem";
import { PassroundVaultArtifact, refundExpiredData } from "@passround/chain";
import {
  corporateActions,
  fetchCorporateAction,
  Registry,
  type CorporateActionClient,
  type FetchLike,
  type StockRecord,
} from "@passround/stocks";
import { withTenantTx } from "@passround/domain";
import { relayCall, shortError } from "./ops.ts";
import { nowOf, type GiftDeps } from "./types.ts";

const OPEN = 1;
const BATCH = 20;

// ------------------------------------------------------------------ expiry refunds

/** Refunds every open slot of every expired gift, at most 20 slots per transaction. */
export async function refundExpiredGifts(d: GiftDeps): Promise<{ txs: Hex[]; slots: number }> {
  const chainNow = (await d.publicClient.getBlock()).timestamp;
  const due = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ gift_id: Hex; slots: number[] }>(
      `SELECT g.gift_id, array_agg(s.slot ORDER BY s.slot) AS slots
         FROM gifts g JOIN gift_slots s ON s.tenant_id = g.tenant_id AND s.gift_id = g.gift_id
        WHERE g.tenant_id = $1 AND g.status = 'FUNDED' AND s.state = 'OPEN' AND g.expires_at < to_timestamp($2)
        GROUP BY g.gift_id`,
      [d.tenantId, Number(chainNow)],
    ),
  );
  const txs: Hex[] = [];
  let slots = 0;
  for (const row of due.rows) {
    // The chain decides: a slot refunded by an earlier run that is not reconciled yet is skipped.
    const open: number[] = [];
    try {
      for (const s of row.slots) {
        const state = await d.publicClient.readContract({
          address: d.addresses.vault,
          abi: PassroundVaultArtifact.abi,
          functionName: "slotState",
          args: [row.gift_id, s],
        });
        if (Number(state) === OPEN) open.push(s);
      }
    } catch (e) {
      d.log?.("gift.expiry.failed", { giftId: row.gift_id, error: shortError(e) });
      continue; // one gift's read error never stops the others
    }
    for (let i = 0; i < open.length; i += BATCH) {
      const batch = open.slice(i, i + BATCH);
      try {
        txs.push(await relayCall(d, refundExpiredData(row.gift_id, batch, d.builderCode)));
        slots += batch.length;
      } catch (e) {
        d.log?.("gift.expiry.failed", { giftId: row.gift_id, slots: batch.length, error: shortError(e) });
      }
    }
  }
  if (slots) d.log?.("gift.expiry.refunded", { slots, txs: txs.length });
  return { txs, slots };
}

// ------------------------------------------------------------------ corporate actions

export interface CorporateActionSources {
  logs: CorporateActionClient;
  fetch: FetchLike;
  fromBlock: bigint;
  apiBase?: string;
}

/** Records new corporate actions for stocks with open gifts and queues one notice per open gift. */
export async function watchCorporateActions(d: GiftDeps, src: CorporateActionSources): Promise<number> {
  const assets = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ asset: Address }>(`SELECT DISTINCT asset FROM gifts WHERE tenant_id = $1 AND status = 'FUNDED'`, [
      d.tenantId,
    ]),
  );
  let queued = 0;
  for (const { asset } of assets.rows) {
    const entry = d.assets.byAddress(asset);
    const events = await corporateActions(src.logs, asset, src.fromBlock);
    for (const ev of events) {
      const action = await fetchCorporateAction(src.fetch, ev.actionId, { baseUrl: src.apiBase });
      const multiplier = entry ? await entry.multiplier() : null;
      await d.pool.query(
        `INSERT INTO corporate_actions (asset, action_id, status, multiplier_after) VALUES ($1, $2, $3, $4)
         ON CONFLICT (asset, action_id) DO UPDATE SET status = EXCLUDED.status`,
        [asset.toLowerCase(), action.id, action.status, multiplier?.toString() ?? null],
      );
      const r = await withTenantTx(d.pool, d.tenantId, (c) =>
        c.query(
          `INSERT INTO gift_notices (tenant_id, gift_id, kind, dedupe_key, payload)
           SELECT tenant_id, gift_id, 'CORPORATE_ACTION', 'ca:' || $3 || ':' || gift_id,
                  jsonb_build_object('giftId', gift_id, 'actionId', $3::text, 'status', $4::text,
                                     'description', $5::text, 'multiplier', $6::text)
             FROM gifts WHERE tenant_id = $1 AND status = 'FUNDED' AND lower(asset) = lower($2)
           ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
          [d.tenantId, asset, action.id, action.status, ev.description, multiplier?.toString() ?? null],
        ),
      );
      queued += r.rowCount ?? 0;
    }
  }
  if (queued) d.log?.("gift.corporate_action.queued", { notices: queued });
  return queued;
}

// ------------------------------------------------------------------ stock catalog

/** The cached Tokenized Stocks registry (refreshed daily; served at /v1/public/stocks). */
export class StockCatalog {
  private records: StockRecord[] = [];
  private refreshedAt: Date | null = null;

  constructor(
    private readonly fetch: FetchLike,
    private readonly opts: { baseUrl?: string } = {},
  ) {}

  async refresh(): Promise<number> {
    const r = await Registry.load(this.fetch, { baseUrl: this.opts.baseUrl });
    this.records = r.all();
    this.refreshedAt = new Date();
    return this.records.length;
  }

  list(): { refreshedAt: string | null; stocks: StockRecord[] } {
    return { refreshedAt: this.refreshedAt?.toISOString() ?? null, stocks: [...this.records] };
  }
}

// ------------------------------------------------------------------ notices

export interface GiftNotice {
  noticeId: number;
  giftId: Hex;
  kind: string;
  payload: Record<string, unknown>;
}

const MAX_ATTEMPTS = 8;
const SEND_TIMEOUT_MS = 15_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Delivers due notices through `send`; failures back off (1, 2, 4 … minutes) and give up after 8 attempts. */
export async function dispatchGiftNotices(
  d: GiftDeps,
  send: (n: GiftNotice) => Promise<void>,
  limit = 50,
): Promise<{ delivered: number; failed: number }> {
  const due = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ notice_id: string; gift_id: Hex; kind: string; payload: Record<string, unknown>; attempt_count: number }>(
      `SELECT notice_id, gift_id, kind, payload, attempt_count FROM gift_notices
        WHERE tenant_id = $1 AND state = 'PENDING' AND next_attempt_at <= $2
        ORDER BY notice_id LIMIT $3`,
      [d.tenantId, nowOf(d), limit],
    ),
  );
  let delivered = 0;
  let failed = 0;
  for (const n of due.rows) {
    try {
      await withTimeout(
        send({ noticeId: Number(n.notice_id), giftId: n.gift_id, kind: n.kind, payload: n.payload }),
        SEND_TIMEOUT_MS,
      );
      await withTenantTx(d.pool, d.tenantId, (c) =>
        c.query(`UPDATE gift_notices SET state = 'DELIVERED' WHERE tenant_id = $1 AND notice_id = $2`, [
          d.tenantId,
          n.notice_id,
        ]),
      );
      delivered++;
    } catch (e) {
      failed++;
      const attempts = n.attempt_count + 1;
      await withTenantTx(d.pool, d.tenantId, (c) =>
        c.query(
          `UPDATE gift_notices SET attempt_count = $3, state = $4,
                  next_attempt_at = $5::timestamptz + make_interval(mins => $6)
            WHERE tenant_id = $1 AND notice_id = $2`,
          [
            d.tenantId,
            n.notice_id,
            attempts,
            attempts >= MAX_ATTEMPTS ? "DEAD" : "PENDING",
            nowOf(d),
            2 ** (attempts - 1),
          ],
        ),
      );
      d.log?.("gift.notice.failed", { noticeId: n.notice_id, attempts, error: shortError(e) });
    }
  }
  return { delivered, failed };
}

// ------------------------------------------------------------------ privacy

/** Deletes eligibility rows 30 days after their gift closed (02-TDD.md 9: personal data). */
export async function purgeEligibility(d: GiftDeps, days = 30): Promise<number> {
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `DELETE FROM eligibility_checks e USING gifts g
        WHERE e.tenant_id = $1 AND g.tenant_id = e.tenant_id AND g.gift_id = e.gift_id
          AND g.status = 'CLOSED' AND g.closed_at < $2::timestamptz - make_interval(days => $3)`,
      [d.tenantId, nowOf(d), days],
    ),
  );
  return r.rowCount ?? 0;
}
