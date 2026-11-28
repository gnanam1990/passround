// Chat users and their passkey accounts (M06), and the gift details a chat adapter needs (never public).
import type { Address, Hex } from "viem";
import { withTenantTx } from "@passround/domain";
import { accountFor } from "./ops.ts";
import type { GiftChannel, GiftDeps, P256Key, SenderDirectory } from "./types.ts";

/** Links a chat user to the passkey account of `key` (replacing an earlier link). Returns the account. */
export async function linkGiftAccount(
  d: GiftDeps,
  channel: GiftChannel,
  platformUserId: string,
  key: P256Key,
): Promise<Address> {
  const { address } = await accountFor(d, key);
  await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `INSERT INTO gift_accounts (tenant_id, channel, platform_user_id, account, qx, qy) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant_id, channel, platform_user_id)
       DO UPDATE SET account = EXCLUDED.account, qx = EXCLUDED.qx, qy = EXCLUDED.qy, created_at = now()`,
      [d.tenantId, channel, platformUserId, address, key.qx, key.qy],
    ),
  );
  return address;
}

/** The sender directory backed by `gift_accounts`. */
export function dbSenderDirectory(d: Pick<GiftDeps, "pool" | "tenantId">): SenderDirectory {
  return {
    async accountFor(channel, platformUserId) {
      const r = await withTenantTx(d.pool, d.tenantId, (c) =>
        c.query<{ account: Address; qx: Hex; qy: Hex }>(
          `SELECT account, qx, qy FROM gift_accounts WHERE tenant_id = $1 AND channel = $2 AND platform_user_id = $3`,
          [d.tenantId, channel, platformUserId],
        ),
      );
      const row = r.rows[0];
      return row ? { account: row.account, key: { qx: row.qx, qy: row.qy } } : null;
    },
  };
}

export interface ChatGift {
  giftId: Hex;
  giftCode: string;
  senderRef: string | null;
  senderName: string | null;
  chatRef: string | null;
  audienceKind: "person" | "chat" | "link";
  channel: string;
  symbol: string;
  amountPerSlotRaw: bigint;
  slots: number;
  openSlots: number[];
  notBefore: Date;
  expiresAt: Date;
  message: string | null;
  status: string;
}

/** A funded (or closed) gift by its public code, with the chat details only adapters may see. */
export async function giftForChat(d: GiftDeps, code: string): Promise<ChatGift | null> {
  if (!/^[A-Za-z0-9_-]{10,32}$/.test(code) && !/^0x[0-9a-f]{64}$/.test(code)) return null;
  return withTenantTx(d.pool, d.tenantId, async (c) => {
    const g = await c.query(
      `SELECT gift_id, gift_code, sender_ref, sender_name, chat_ref, audience_kind, channel, asset_symbol, amount_per_slot_raw,
              slots, not_before, expires_at, message, status
         FROM gifts WHERE tenant_id = $1 AND (gift_code = $2 OR gift_id = $2) AND status IN ('FUNDED', 'CLOSED')`,
      [d.tenantId, code],
    );
    const row = g.rows[0];
    if (!row) return null;
    const open = await c.query<{ slot: number }>(
      `SELECT slot FROM gift_slots WHERE tenant_id = $1 AND gift_id = $2 AND state = 'OPEN' ORDER BY slot`,
      [d.tenantId, row.gift_id],
    );
    return {
      giftId: row.gift_id,
      giftCode: row.gift_code,
      senderRef: row.sender_ref,
      senderName: row.sender_name,
      chatRef: row.chat_ref,
      audienceKind: row.audience_kind,
      channel: row.channel,
      symbol: row.asset_symbol,
      amountPerSlotRaw: BigInt(row.amount_per_slot_raw),
      slots: row.slots,
      openSlots: open.rows.map((r) => r.slot),
      notBefore: row.not_before,
      expiresAt: row.expires_at,
      message: row.message,
      status: row.status,
    };
  });
}

/** The public code of a gift by its id (notices carry the id). */
export async function giftCodeOf(d: GiftDeps, giftId: Hex): Promise<string | null> {
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ gift_code: string }>(`SELECT gift_code FROM gifts WHERE tenant_id = $1 AND gift_id = $2`, [
      d.tenantId,
      giftId,
    ]),
  );
  return r.rows[0]?.gift_code ?? null;
}

/** The same lookup by gift id (notices carry the id). */
export function giftById(d: GiftDeps, giftId: Hex): Promise<ChatGift | null> {
  return giftForChat(d, giftId.toLowerCase());
}

/** A sender's funded gifts that still have open slots (for /gifts). */
export async function openGiftsOfSender(d: GiftDeps, senderRef: string): Promise<ChatGift[]> {
  const codes = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ gift_code: string }>(
      `SELECT gift_code FROM gifts WHERE tenant_id = $1 AND sender_ref = $2 AND status = 'FUNDED'
        ORDER BY created_at DESC LIMIT 20`,
      [d.tenantId, senderRef],
    ),
  );
  const out: ChatGift[] = [];
  for (const r of codes.rows) {
    const g = await giftForChat(d, r.gift_code);
    if (g && g.openSlots.length) out.push(g);
  }
  return out;
}

/** Where a gift's card was posted (so it can be edited in place). */
export async function giftCards(d: GiftDeps, giftId: Hex): Promise<{ chatRef: string; messageId: number }[]> {
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<{ chat_ref: string; message_id: string }>(
      `SELECT chat_ref, message_id FROM gift_cards WHERE tenant_id = $1 AND gift_id = $2`,
      [d.tenantId, giftId],
    ),
  );
  return r.rows.map((x) => ({ chatRef: x.chat_ref, messageId: Number(x.message_id) }));
}

export async function saveGiftCard(d: GiftDeps, giftId: Hex, chatRef: string, messageId: number): Promise<void> {
  await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `INSERT INTO gift_cards (tenant_id, gift_id, chat_ref, message_id) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, gift_id, chat_ref) DO UPDATE SET message_id = EXCLUDED.message_id`,
      [d.tenantId, giftId, chatRef, messageId],
    ),
  );
}
