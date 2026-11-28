// Chat history lines and the web activity feed. Lifted from the source repo's locale.ts, keeping only these
// sections (its command translations and local-currency display were left out).
// TODO(M05/M06): history and activity become gifts and slots in stock units.
import { getAddress, type Address, type Hex } from "viem";
import { bufToHex, hexToBuf, type Tx } from "./db.ts";
import { formatAsset, type AssetUnits } from "./money.ts";
import { displayUsername } from "./usernames.ts";

// ------------------------------------------------------------------ history

const DONE: Record<string, string> = {
  CONFIRMED: "done",
  CLAIMED: "claimed",
  REFUNDED: "refunded",
  CANCELLED: "cancelled",
  RESERVED: "held",
  CLAIMABLE: "waiting for claim",
  RELEASABLE: "ready to release",
  REFUNDABLE: "refund available",
  DRAFT: "draft",
  APPROVAL_REQUIRED: "needs approval",
  SUBMITTED: "sending",
  SUBMITTING: "sending",
  UNKNOWN: "checking",
  REJECTED: "not sent",
  FAILED: "not sent",
  REVERTED: "not sent",
  EXPIRED: "expired",
};

/**
 * States in which money really left the sender toward this wallet. Anyone can name any wallet as the
 * recipient of a draft, so a payment the sender never approved (or that never landed) is not shown on the
 * recipient's side: it would read as "Received" for money that never moved.
 */
const RECEIVED_STATES = ["CONFIRMED", "CLAIMED", "CLAIMABLE", "RESERVED", "RELEASABLE", "RELEASED"];

/** The wallet's last payments, newest first, as short chat lines (sent, and received once funded). */
export async function historyLines(
  c: Tx,
  tenantId: string,
  account: Address,
  asset: AssetUnits,
  limit = 5,
): Promise<string[]> {
  const me = hexToBuf(getAddress(account));
  const r = await c.query<{
    sender_wallet: Buffer;
    recipient_wallet: Buffer;
    amount_minor: string;
    state: string;
    created_at: Date;
  }>(
    `SELECT sender_wallet, recipient_wallet, amount_minor::text, state, created_at FROM payment_intents
     WHERE tenant_id = $1 AND (sender_wallet = $2 OR (recipient_wallet = $2 AND state = ANY($4)))
     ORDER BY created_at DESC LIMIT $3`,
    [tenantId, me, Math.min(Math.max(limit, 1), 20), RECEIVED_STATES],
  );
  const names = new Map<string, string>();
  const nameOf = async (w: Buffer) => {
    const hex = bufToHex(w);
    if (BigInt(hex) === 0n) return "someone without a wallet yet";
    if (!names.has(hex)) {
      const u = await c.query<{ handle: string }>(
        "SELECT handle FROM usernames WHERE tenant_id = $1 AND smart_account = $2",
        [tenantId, w],
      );
      names.set(hex, u.rows[0] ? displayUsername(u.rows[0].handle) : `${hex.slice(0, 6)}…${hex.slice(-4)}`);
    }
    return names.get(hex)!;
  };
  const lines: string[] = [];
  for (const x of r.rows) {
    const sent = x.sender_wallet.equals(me);
    const who = await nameOf(sent ? x.recipient_wallet : x.sender_wallet);
    const amt = formatAsset(BigInt(x.amount_minor), asset);
    const day = x.created_at.toISOString().slice(0, 10);
    lines.push(`${day} ${sent ? "Sent" : "Received"} ${amt} ${sent ? "→" : "←"} ${who} · ${DONE[x.state] ?? x.state}`);
  }
  return lines;
}

// ------------------------------------------------------------------ DR-0023 web activity

export interface ActivityItem {
  intentId: Hex;
  direction: "SENT" | "RECEIVED";
  amountMinor: string;
  /** "@name.arc", a short address, or "someone without a wallet yet". */
  counterparty: string;
  /** Short status words, the same as chat history ("done", "held", "refunded", …). */
  status: string;
  state: string;
  channel: string;
  createdAt: string;
  /** DR-0067: set for USDC that reached the wallet outside Passround (channel "CHAIN"); its Arc transaction. */
  txHash?: Hex;
}

/** DR-0067: transfers already listed as a Passround payment (same transaction) are left out, so nothing counts twice. */
const NOT_A_PASSROUND_PAYMENT = `NOT EXISTS (SELECT 1 FROM payment_intents p
  WHERE p.tenant_id = t.tenant_id AND p.settlement_tx_hash = t.tx_hash)`;

export type ActivityTab = "all" | "sent" | "received" | "pending";
export type ActivitySort = "latest" | "biggest" | "oldest";

/** States a payment can still change from (shown under "Pending"); everything else is final. */
const OPEN_STATES = [
  "DRAFT",
  "APPROVAL_REQUIRED",
  "AUTHORIZED",
  "SUBMITTING",
  "SUBMITTED",
  "UNKNOWN",
  "CLAIMABLE",
  "RESERVED",
  "RELEASABLE",
  "REFUNDABLE",
];

/** Money that really left this wallet (the sender side of the totals). */
const SENT_FUNDED_STATES = ["CONFIRMED", "CLAIMED", "CLAIMABLE", "RESERVED", "RELEASABLE", "RELEASED", "REFUNDABLE"];

async function nameResolver(c: Tx, tenantId: string) {
  const names = new Map<string, string>();
  return async (w: Buffer) => {
    const hex = bufToHex(w);
    if (BigInt(hex) === 0n) return "someone without a wallet yet";
    if (!names.has(hex)) {
      const u = await c.query<{ handle: string }>(
        "SELECT handle FROM usernames WHERE tenant_id = $1 AND smart_account = $2",
        [tenantId, w],
      );
      names.set(hex, u.rows[0] ? displayUsername(u.rows[0].handle) : `${hex.slice(0, 6)}…${hex.slice(-4)}`);
    }
    return names.get(hex)!;
  };
}

/**
 * The wallet's payments for its web activity page: everything it sent, and what it received once funded (the
 * same rule as `historyLines`, so a stranger's draft never shows as received). DR-0025 adds tabs, sorting, a
 * channel filter and offset paging; `before` still pages by time.
 */
export async function walletActivity(
  c: Tx,
  tenantId: string,
  account: Address,
  opts: {
    before?: Date;
    limit?: number;
    tab?: ActivityTab;
    sort?: ActivitySort;
    channel?: string;
    offset?: number;
    /**
     * Names a sent payment whose recipient wallet is not known yet (held or claim) by what the sender paid, for
     * example "the email address you paid". Without it, or when it returns null, the generic words are used.
     */
    recipientLabel?: (mappingId: string) => Promise<string | null>;
  } = {},
): Promise<{ items: ActivityItem[]; next: string | null }> {
  const me = hexToBuf(getAddress(account));
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const offset = Math.min(Math.max(Math.trunc(opts.offset ?? 0), 0), 10_000);
  const tab = opts.tab ?? "all";
  const side =
    tab === "sent"
      ? "sender_wallet = $2"
      : tab === "received"
        ? "(recipient_wallet = $2 AND state = ANY($4))"
        : "(sender_wallet = $2 OR (recipient_wallet = $2 AND state = ANY($4)))";
  const order =
    opts.sort === "biggest"
      ? "amount_minor DESC, created_at DESC"
      : opts.sort === "oldest"
        ? "created_at ASC"
        : "created_at DESC";
  const r = await c.query<{
    intent_id: Buffer;
    sender_wallet: Buffer;
    recipient_wallet: Buffer;
    recipient_mapping_id: string | null;
    amount_minor: string;
    state: string;
    channel: string;
    created_at: Date;
    chain: boolean;
  }>(
    `WITH items AS (
       SELECT intent_id, sender_wallet, recipient_wallet, recipient_mapping_id::text, amount_minor, state, channel,
              created_at, false AS chain
       FROM payment_intents WHERE tenant_id = $1 AND ${side} AND $4::text[] IS NOT NULL
       UNION ALL
       SELECT t.tx_hash, t.from_addr, t.wallet, NULL, t.amount_minor, 'CONFIRMED', 'CHAIN', t.block_time, true
       FROM wallet_chain_transfers t
       WHERE t.tenant_id = $1 AND t.wallet = $2 AND $10::boolean AND ${NOT_A_PASSROUND_PAYMENT}
     )
     SELECT intent_id, sender_wallet, recipient_wallet, recipient_mapping_id, amount_minor::text, state, channel,
            created_at, chain
     FROM items
     WHERE created_at < $5 AND ($6::text IS NULL OR channel = $6) AND ($7::boolean = false OR state = ANY($8::text[]))
     ORDER BY ${order} LIMIT $3 OFFSET $9`,
    [
      tenantId,
      me,
      limit + 1,
      RECEIVED_STATES,
      opts.before ?? new Date("9999-01-01T00:00:00Z"),
      opts.channel ?? null,
      tab === "pending",
      OPEN_STATES,
      offset,
      tab === "all" || tab === "received",
    ],
  );
  const nameOf = await nameResolver(c, tenantId);
  const rows = r.rows.slice(0, limit);
  const items: ActivityItem[] = [];
  for (const x of rows) {
    if (x.chain) {
      // DR-0067: a mint (from the zero address) is money added from another chain, by a bridge or Gateway.
      const mint = BigInt(bufToHex(x.sender_wallet)) === 0n;
      items.push({
        intentId: bufToHex(x.intent_id),
        direction: "RECEIVED",
        amountMinor: x.amount_minor,
        counterparty: mint ? "another chain" : await nameOf(x.sender_wallet), // shown as "From another chain"
        status: "on chain",
        state: x.state,
        channel: x.channel,
        createdAt: x.created_at.toISOString(),
        txHash: bufToHex(x.intent_id),
      });
      continue;
    }
    const sent = x.sender_wallet.equals(me);
    const unknownWallet = sent && BigInt(bufToHex(x.recipient_wallet)) === 0n;
    const paid =
      unknownWallet && opts.recipientLabel && x.recipient_mapping_id
        ? await opts.recipientLabel(x.recipient_mapping_id)
        : null;
    items.push({
      intentId: bufToHex(x.intent_id),
      direction: sent ? "SENT" : "RECEIVED",
      amountMinor: x.amount_minor,
      counterparty: paid ?? (await nameOf(sent ? x.recipient_wallet : x.sender_wallet)),
      status: DONE[x.state] ?? x.state.toLowerCase(),
      state: x.state,
      channel: x.channel,
      createdAt: x.created_at.toISOString(),
    });
  }
  return { items, next: r.rows.length > limit ? String(offset + limit) : null };
}

export interface WalletStats {
  sentMinor: string;
  receivedMinor: string;
  payments: number;
  pending: number;
  /** The last six calendar months (UTC), oldest first. */
  months: { month: string; sentMinor: string; receivedMinor: string }[];
}

/** Totals and a six-month series for the dashboard header and chart (DR-0025). Integer minor units only. */
export async function walletStats(c: Tx, tenantId: string, account: Address, now = new Date()): Promise<WalletStats> {
  const me = hexToBuf(getAddress(account));
  const t = await c.query<{ sent: string; received: string; payments: number; pending: number }>(
    `SELECT
       coalesce(sum(amount_minor) FILTER (WHERE sender_wallet = $2 AND state = ANY($3)), 0)::text AS sent,
       coalesce(sum(amount_minor) FILTER (WHERE recipient_wallet = $2 AND sender_wallet <> $2 AND state = ANY($4)), 0)::text AS received,
       count(*) FILTER (WHERE sender_wallet = $2 OR (recipient_wallet = $2 AND state = ANY($4)))::int AS payments,
       count(*) FILTER (WHERE (sender_wallet = $2 OR (recipient_wallet = $2 AND state = ANY($4))) AND state = ANY($5))::int AS pending
     FROM payment_intents WHERE tenant_id = $1 AND (sender_wallet = $2 OR recipient_wallet = $2)`,
    [tenantId, me, SENT_FUNDED_STATES, RECEIVED_STATES, OPEN_STATES],
  );
  // DR-0067: USDC that reached the wallet outside Passround counts as received too.
  const ext = await c.query<{ received: string; n: number }>(
    `SELECT coalesce(sum(amount_minor), 0)::text AS received, count(*)::int AS n FROM wallet_chain_transfers t
     WHERE t.tenant_id = $1 AND t.wallet = $2 AND ${NOT_A_PASSROUND_PAYMENT}`,
    [tenantId, me],
  );
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
  const m = await c.query<{ month: string; sent: string; received: string }>(
    `SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
       coalesce(sum(amount_minor) FILTER (WHERE sender_wallet = $2 AND state = ANY($3)), 0)::text AS sent,
       coalesce(sum(amount_minor) FILTER (WHERE recipient_wallet = $2 AND sender_wallet <> $2 AND state = ANY($4)), 0)::text AS received
     FROM payment_intents
     WHERE tenant_id = $1 AND (sender_wallet = $2 OR recipient_wallet = $2) AND created_at >= $5
     GROUP BY 1`,
    [tenantId, me, SENT_FUNDED_STATES, RECEIVED_STATES, start],
  );
  const extMonths = await c.query<{ month: string; received: string }>(
    `SELECT to_char(date_trunc('month', block_time AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
       sum(amount_minor)::text AS received
     FROM wallet_chain_transfers t
     WHERE t.tenant_id = $1 AND t.wallet = $2 AND t.block_time >= $3 AND ${NOT_A_PASSROUND_PAYMENT}
     GROUP BY 1`,
    [tenantId, me, start],
  );
  const extByMonth = new Map(extMonths.rows.map((x) => [x.month, BigInt(x.received)]));
  const byMonth = new Map(m.rows.map((x) => [x.month, x]));
  const months: WalletStats["months"] = [];
  for (let k = 0; k < 6; k++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + k, 1));
    const key = d.toISOString().slice(0, 7);
    const row = byMonth.get(key);
    const received = BigInt(row?.received ?? "0") + (extByMonth.get(key) ?? 0n);
    months.push({ month: key, sentMinor: row?.sent ?? "0", receivedMinor: received.toString() });
  }
  const row = t.rows[0]!;
  const extRow = ext.rows[0]!;
  return {
    sentMinor: row.sent,
    receivedMinor: (BigInt(row.received) + BigInt(extRow.received)).toString(),
    payments: row.payments + extRow.n,
    pending: row.pending,
    months,
  };
}

export interface PaymentDetail extends ActivityItem {
  mode: number;
  expiresAt: string;
  settlementTx: Hex | null;
  timeline: { state: string; at: string }[];
}

/** One payment of this wallet, with its state timeline; null if the wallet may not see it (DR-0025). */
export async function walletPayment(
  c: Tx,
  tenantId: string,
  account: Address,
  intentId: Hex,
): Promise<PaymentDetail | null> {
  const me = hexToBuf(getAddress(account));
  const r = await c.query<{
    sender_wallet: Buffer;
    recipient_wallet: Buffer;
    amount_minor: string;
    state: string;
    channel: string;
    mode: number;
    expires_at_unix: string;
    settlement_tx_hash: Buffer | null;
    created_at: Date;
  }>(
    `SELECT sender_wallet, recipient_wallet, amount_minor::text, state, channel, mode, expires_at_unix::text,
            settlement_tx_hash, created_at
     FROM payment_intents
     WHERE tenant_id = $1 AND intent_id = $2 AND (sender_wallet = $3 OR (recipient_wallet = $3 AND state = ANY($4)))`,
    [tenantId, hexToBuf(intentId), me, RECEIVED_STATES],
  );
  const x = r.rows[0];
  if (!x) return null;
  const ev = await c.query<{ to_state: string; created_at: Date }>(
    "SELECT to_state, created_at FROM intent_events WHERE tenant_id = $1 AND intent_id = $2 ORDER BY event_sequence",
    [tenantId, hexToBuf(intentId)],
  );
  const nameOf = await nameResolver(c, tenantId);
  const sent = x.sender_wallet.equals(me);
  return {
    intentId,
    direction: sent ? "SENT" : "RECEIVED",
    amountMinor: x.amount_minor,
    counterparty: await nameOf(sent ? x.recipient_wallet : x.sender_wallet),
    status: DONE[x.state] ?? x.state.toLowerCase(),
    state: x.state,
    channel: x.channel,
    createdAt: x.created_at.toISOString(),
    mode: x.mode,
    expiresAt: new Date(Number(x.expires_at_unix) * 1000).toISOString(),
    settlementTx: x.settlement_tx_hash ? bufToHex(x.settlement_tx_hash) : null,
    timeline: ev.rows.map((e) => ({ state: e.to_state, at: e.created_at.toISOString() })),
  };
}
