// The public gift card behind /g/:code: what anyone holding the link may see. Never the chat reference, the sender's
// chat identity, or anything about who claimed.
import type { Hex } from "viem";
import { withTenantTx } from "@passround/domain";
import type { GiftDeps } from "./types.ts";

export interface GiftCardView {
  giftId: Hex;
  symbol: string;
  amountPerSlotRaw: string;
  slots: { slot: number; state: string }[];
  notBefore: string;
  expiresAt: string;
  message: string | null;
  audienceKind: string;
  status: string;
}

export async function giftCard(d: GiftDeps, code: string): Promise<GiftCardView | null> {
  if (!/^[A-Za-z0-9_-]{10,32}$/.test(code)) return null;
  return withTenantTx(d.pool, d.tenantId, async (c) => {
    const g = await c.query<{
      gift_id: Hex;
      asset_symbol: string;
      amount_per_slot_raw: string;
      not_before: Date;
      expires_at: Date;
      message: string | null;
      audience_kind: string;
      status: string;
    }>(
      `SELECT gift_id, asset_symbol, amount_per_slot_raw, not_before, expires_at, message, audience_kind, status
         FROM gifts WHERE tenant_id = $1 AND gift_code = $2 AND status IN ('FUNDED', 'CLOSED')`,
      [d.tenantId, code],
    );
    const row = g.rows[0];
    if (!row) return null;
    const s = await c.query<{ slot: number; state: string }>(
      `SELECT slot, state FROM gift_slots WHERE tenant_id = $1 AND gift_id = $2 ORDER BY slot`,
      [d.tenantId, row.gift_id],
    );
    return {
      giftId: row.gift_id,
      symbol: row.asset_symbol,
      amountPerSlotRaw: String(row.amount_per_slot_raw),
      slots: s.rows,
      notBefore: row.not_before.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      message: row.message,
      audienceKind: row.audience_kind,
      status: row.status,
    };
  });
}
