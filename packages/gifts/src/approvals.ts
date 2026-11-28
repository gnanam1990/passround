// Approvals: the exact user operation a sender (FUND) or receiver (CLAIM) signs with their passkey. The server stores
// the unsigned operation; the passkey signs its EntryPoint hash; the server checks the passkey against the account's
// own key, simulates, and relays. Nothing in the stored operation can be changed by the client.
import type { Hex } from "viem";
import type { WebAuthnAssertion } from "@passround/chain";
import { withTenantTx } from "@passround/domain";
import { deserializeOp, ensureSponsored, relayUserOp, verifyOpPasskey, type StoredOp } from "./ops.ts";
import { GiftError, nowOf, type GiftDeps } from "./types.ts";

export interface ApprovalView {
  approvalId: string;
  giftId: Hex;
  kind: "FUND" | "CLAIM";
  state: string;
  userOpHash: Hex;
  expiresAt: string;
  txHash: string | null;
}

interface ApprovalRow {
  approval_id: string;
  gift_id: Hex;
  kind: "FUND" | "CLAIM";
  state: string;
  user_op: StoredOp;
  user_op_hash: Hex;
  expires_at: Date;
  tx_hash: string | null;
}

async function load(d: GiftDeps, approvalId: string): Promise<ApprovalRow> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(approvalId)) throw new GiftError("NOT_FOUND", "no such approval", 404);
  const r = await withTenantTx(d.pool, d.tenantId, (c) =>
    c.query<ApprovalRow>(
      `SELECT approval_id, gift_id, kind, state, user_op, user_op_hash, expires_at, tx_hash
         FROM gift_approvals WHERE tenant_id = $1 AND approval_id = $2`,
      [d.tenantId, approvalId],
    ),
  );
  const row = r.rows[0];
  if (!row) throw new GiftError("NOT_FOUND", "no such approval", 404);
  return row;
}

export async function getApproval(d: GiftDeps, approvalId: string): Promise<ApprovalView> {
  const row = await load(d, approvalId);
  return {
    approvalId: row.approval_id,
    giftId: row.gift_id,
    kind: row.kind,
    state: row.state,
    userOpHash: row.user_op_hash,
    expiresAt: row.expires_at.toISOString(),
    txHash: row.tx_hash,
  };
}

async function setState(d: GiftDeps, approvalId: string, from: string, to: string, tx: string | null) {
  return withTenantTx(d.pool, d.tenantId, (c) =>
    c.query(
      `UPDATE gift_approvals SET state = $4, tx_hash = COALESCE($5, tx_hash)
        WHERE tenant_id = $1 AND approval_id = $2 AND state = $3`,
      [d.tenantId, approvalId, from, to, tx],
    ),
  );
}

/** Verifies the passkey over the stored operation's hash, simulates and relays it. Returns the transaction hash. */
export async function submitApproval(d: GiftDeps, approvalId: string, assertion: WebAuthnAssertion): Promise<Hex> {
  const row = await load(d, approvalId);
  if (row.state !== "PENDING")
    throw new GiftError("NOT_OPEN", `this approval is already ${row.state.toLowerCase()}`, 409);
  if (row.expires_at.getTime() < nowOf(d).getTime()) {
    await setState(d, approvalId, "PENDING", "EXPIRED", null);
    throw new GiftError("APPROVAL_EXPIRED", "this approval has expired; start again", 410);
  }
  const op = deserializeOp(row.user_op);
  await verifyOpPasskey(d, op.sender, op.initCode, row.user_op_hash, assertion);
  // Claim the approval before relaying so two concurrent submissions cannot both relay it.
  const claimed = await setState(d, approvalId, "PENDING", "SUBMITTED", null);
  if (claimed.rowCount !== 1) throw new GiftError("NOT_OPEN", "this approval is already being submitted", 409);
  try {
    // Sponsorship costs the relayer a transaction, so a claimer's account is added only once they really submit.
    if (row.kind === "CLAIM") await ensureSponsored(d, op.sender);
    const tx = await relayUserOp(d, op, assertion);
    await setState(d, approvalId, "SUBMITTED", "CONFIRMED", tx);
    if (row.kind === "FUND")
      await withTenantTx(d.pool, d.tenantId, (c) =>
        c.query(`UPDATE gifts SET status = 'APPROVED' WHERE tenant_id = $1 AND gift_id = $2 AND status = 'DRAFT'`, [
          d.tenantId,
          row.gift_id,
        ]),
      );
    d.log?.("gift.approval.relayed", { approvalId, kind: row.kind, tx });
    return tx;
  } catch (e) {
    // A failed simulation sent nothing, so the same approval may be retried; a failed relay may not.
    const retryable = e instanceof GiftError && e.code === "SIMULATION_FAILED";
    await setState(d, approvalId, "SUBMITTED", retryable ? "PENDING" : "FAILED", null);
    throw e;
  }
}
