// Authoritative Arc evidence decoding (FR-08, INV-03). Provider responses are observations; only a
// canonical receipt carrying the exact EntryPoint UserOperationEvent, the exact ClaimVault event and
// the exact token transfer counts as evidence. A raw token transfer or App Kit transfer that bypasses
// ClaimVault is never settlement evidence for an intent.
import {
  erc20Abi,
  getAddress,
  zeroAddress,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
  type Log,
  type TransactionReceipt,
} from "viem";
import { ClaimVaultArtifact, EntryPointArtifact, type ChainReader } from "@passround/chain";
import { providerErrorSummary, type IntentRecord } from "@passround/domain";

/**
 * The two parts of the lifted small-payment allowance contract this observer reads. Passround deploys no allowance
 * contract, so this path never runs; it stays until the reconciler is reworked for gifts.
 * TODO(M05): remove the allowance route from the reconciler and this observer.
 */
const ALLOWANCE_ABI = parseAbi([
  "function usedIntent(address owner, bytes32 intentId) view returns (bool)",
  "event AllowancePaid(address indexed owner, address indexed to, uint96 amount, bytes32 indexed intentId, uint32 sessionId)",
]);

export type Verdict =
  | "CONFIRMED_DIRECT"
  | "CONFIRMED_TRANSFER"
  /** DR-0008: paid by AllowanceSpender.pay from a session signature (no UserOperation). */
  | "CONFIRMED_ALLOWANCE"
  | "FUNDED_CLAIM"
  | "FUNDED_RESERVE"
  | "ACTION_CONFIRMED"
  | "REVERTED"
  | "NOT_FOUND"
  | "MISMATCH"
  | "ERROR";

export interface ObservationResult {
  reader: string;
  verdict: Verdict;
  txHash: Hex | null;
  blockNumber: bigint | null;
  receiptStatus: "success" | "reverted" | "absent" | "error";
  decoded: Record<string, unknown>;
}

const STATUS = {
  NONE: 0,
  FUNDED: 1,
  SETTLED: 2,
  CLAIMED: 3,
  REFUNDED: 4,
  CANCELLED: 5,
  RESERVED: 6,
  RELEASED: 7,
} as const;

/** Bounded, chunked search for the exact UserOperationEvent (provider log-range limits respected). */
async function findUserOp(reader: ChainReader, userOpHash: Hex, fromBlock: bigint): Promise<Log | null> {
  const evs = await reader.scanEvents({
    address: reader.addresses.entryPoint,
    abi: EntryPointArtifact.abi,
    eventName: "UserOperationEvent",
    args: { userOpHash },
    fromBlock,
  });
  return evs[0] ?? null;
}

function transfers(logs: Log[], token: Address) {
  return parseEventLogs({ abi: erc20Abi, logs, eventName: "Transfer", strict: false }).filter(
    (l) => getAddress(l.address) === getAddress(token),
  ) as unknown as { args: { from: Address; to: Address; value: bigint } }[];
}

function vaultEvents(logs: Log[], vault: Address) {
  return parseEventLogs({ abi: ClaimVaultArtifact.abi, logs, strict: false }).filter(
    (l) => getAddress(l.address) === getAddress(vault),
  ) as unknown as {
    eventName: string;
    args: Record<string, unknown>;
  }[];
}

async function receiptOf(reader: ChainReader, hash: Hex): Promise<TransactionReceipt | null> {
  try {
    return await reader.client.getTransactionReceipt({ hash });
  } catch (e) {
    if (/could not be found|not found/i.test((e as Error).message)) return null;
    throw e;
  }
}

function carriesUserOp(receipt: TransactionReceipt, userOpHash: Hex, entryPoint: Address): boolean {
  return parseEventLogs({
    abi: EntryPointArtifact.abi,
    logs: receipt.logs,
    eventName: "UserOperationEvent",
    strict: false,
  })
    .map((l) => l as unknown as { address: Address; args: { userOpHash: Hex } })
    .some((l) => l.args.userOpHash === userOpHash && getAddress(l.address) === getAddress(entryPoint));
}

/**
 * Finds the receipt that carries this UserOperation. A transaction hash known from the relay is read
 * first (one call, no log scan); only when it is unknown, not mined, or does not carry the operation is
 * the chain searched for the exact UserOperationEvent within the bounded scan window.
 */
async function receiptFor(reader: ChainReader, userOpHash: Hex, knownTx: Hex | null, fromBlock: bigint) {
  const known = knownTx ? await receiptOf(reader, knownTx) : null;
  if (known && carriesUserOp(known, userOpHash, reader.addresses.entryPoint)) {
    return { txHash: knownTx, receipt: known, opEvent: true };
  }
  const opEvent = await findUserOp(reader, userOpHash, fromBlock);
  if (opEvent?.transactionHash) {
    return { txHash: opEvent.transactionHash, receipt: await receiptOf(reader, opEvent.transactionHash), opEvent };
  }
  return { txHash: knownTx, receipt: known, opEvent: null };
}

/** Observes the initial funding (payDirect / fundClaim) for an intent through one reader. */
export async function observeFunding(
  reader: ChainReader,
  intent: IntentRecord,
  attempt: { userOpHash: Hex; txHash: Hex | null; fromBlock: bigint },
): Promise<ObservationResult> {
  const base = { reader: reader.label, txHash: attempt.txHash, blockNumber: null as bigint | null };
  try {
    const { txHash, receipt, opEvent } = await receiptFor(
      reader,
      attempt.userOpHash,
      attempt.txHash,
      attempt.fromBlock,
    );
    const used = (await reader.client.readContract({
      address: reader.addresses.vault,
      abi: ClaimVaultArtifact.abi,
      functionName: "isOperationUsed",
      args: [intent.operationDigest],
    })) as boolean;
    if (!receipt) {
      return {
        ...base,
        txHash,
        verdict: "NOT_FOUND",
        receiptStatus: "absent",
        decoded: { digestUsed: used, userOpEvent: Boolean(opEvent) },
      };
    }
    const blockNumber = receipt.blockNumber;
    const opLogs = parseEventLogs({
      abi: EntryPointArtifact.abi,
      logs: receipt.logs,
      eventName: "UserOperationEvent",
      strict: false,
    }) as unknown as {
      address: Address;
      args: { userOpHash: Hex; sender: Address; success: boolean; nonce: bigint };
    }[];
    const op = opLogs.find(
      (l) =>
        l.args.userOpHash === attempt.userOpHash && getAddress(l.address) === getAddress(reader.addresses.entryPoint),
    );
    if (receipt.status !== "success" || !op) {
      // Security scan 2026-11-26 F30: this transaction did not carry the operation, so its EntryPoint nonce was not
      // used and the signed operation can still be sent. That is no evidence of anything: NOT_FOUND, and the intent
      // is closed only by the same proofs of non-occurrence as any other (expiry seen by every reader).
      return {
        ...base,
        txHash,
        blockNumber,
        verdict: used ? "MISMATCH" : "NOT_FOUND",
        receiptStatus: receipt.status,
        decoded: { digestUsed: used, userOpFound: Boolean(op), relayReverted: true },
      };
    }
    if (!op.args.success) {
      // The operation was mined but its call batch reverted: no economic effect (vault digest unused).
      return {
        ...base,
        txHash,
        blockNumber,
        verdict: used ? "MISMATCH" : "REVERTED",
        receiptStatus: "success",
        decoded: { userOpSuccess: false, digestUsed: used },
      };
    }
    const t = intent.terms;
    if (intent.mode === "TRANSFER") {
      const moved = transfers(receipt.logs, reader.addresses.usdc).filter(
        (x) =>
          getAddress(x.args.from) === getAddress(t.sender) &&
          getAddress(x.args.to) === getAddress(t.recipient) &&
          x.args.value === t.amount,
      );
      return {
        ...base,
        txHash,
        blockNumber,
        // Exactly one matching transfer: anything else is not this payment.
        verdict: moved.length === 1 && !used ? "CONFIRMED_TRANSFER" : "MISMATCH",
        receiptStatus: "success",
        decoded: { userOpSuccess: true, transferMatched: moved.length, digestUsed: used },
      };
    }
    const vev = vaultEvents(receipt.logs, reader.addresses.vault);
    const funded = vev.find((e) => e.eventName === "IntentFunded" && e.args.intentId === intent.intentId);
    const decoded: Record<string, unknown> = {
      userOpSuccess: true,
      digestUsed: used,
      vaultEvents: vev.map((e) => e.eventName),
    };
    const fundedOk =
      funded &&
      funded.args.operationDigest === intent.operationDigest &&
      getAddress(funded.args.sender as Address) === getAddress(t.sender) &&
      getAddress(funded.args.recipient as Address) === getAddress(t.recipient) &&
      getAddress(funded.args.asset as Address) === getAddress(t.asset) &&
      funded.args.amount === t.amount &&
      funded.args.recipientCommitment === t.recipientCommitment &&
      funded.args.recipientMappingVersion === t.recipientMappingVersion &&
      funded.args.expiresAt === t.expiresAt &&
      Number(funded.args.mode) === t.mode;
    const tx = transfers(receipt.logs, reader.addresses.usdc);
    const vaultIntent = await reader.vaultIntent(intent.intentId);
    decoded.vaultStatus = vaultIntent.status;
    if (t.mode === 0) {
      const settled = vev.find((e) => e.eventName === "IntentSettled" && e.args.intentId === intent.intentId);
      const moved = tx.some(
        (x) =>
          getAddress(x.args.from) === getAddress(t.sender) &&
          getAddress(x.args.to) === getAddress(t.recipient) &&
          x.args.value === t.amount,
      );
      const ok =
        fundedOk &&
        settled &&
        settled.args.amount === t.amount &&
        moved &&
        used &&
        vaultIntent.status === STATUS.SETTLED;
      return {
        ...base,
        txHash,
        blockNumber,
        verdict: ok ? "CONFIRMED_DIRECT" : "MISMATCH",
        receiptStatus: "success",
        decoded: { ...decoded, transferMatched: moved },
      };
    }
    const moved = tx.some(
      (x) =>
        getAddress(x.args.from) === getAddress(t.sender) &&
        getAddress(x.args.to) === getAddress(t.vault) &&
        x.args.value === t.amount,
    );
    const reserve = t.mode === 2;
    const ok =
      fundedOk &&
      moved &&
      used &&
      vaultIntent.status !== STATUS.NONE &&
      // A reservation must be held with no wallet chosen; a claim escrow must not be a reservation.
      (reserve
        ? getAddress(funded!.args.recipient as Address) === getAddress(zeroAddress)
        : vaultIntent.status !== STATUS.RESERVED);
    return {
      ...base,
      txHash,
      blockNumber,
      verdict: ok ? (reserve ? "FUNDED_RESERVE" : "FUNDED_CLAIM") : "MISMATCH",
      receiptStatus: "success",
      decoded: { ...decoded, transferMatched: moved },
    };
  } catch (e) {
    return {
      ...base,
      verdict: "ERROR",
      receiptStatus: "error",
      decoded: { error: providerErrorSummary(e) },
    };
  }
}

export type ActionType = "CLAIM" | "REFUND" | "CANCEL" | "RELEASE";

/** Observes a post-funding economic action (claim / refund / consented cancellation). */
export async function observeAction(
  reader: ChainReader,
  intent: IntentRecord,
  action: { type: ActionType; userOpHash: Hex; txHash: Hex | null; fromBlock: bigint; releaseTo?: Address | null },
): Promise<ObservationResult> {
  const base = { reader: reader.label, txHash: action.txHash, blockNumber: null as bigint | null };
  try {
    const { txHash, receipt } = await receiptFor(reader, action.userOpHash, action.txHash, action.fromBlock);
    const vaultIntent = await reader.vaultIntent(intent.intentId);
    if (!receipt)
      return {
        ...base,
        txHash,
        verdict: "NOT_FOUND",
        receiptStatus: "absent",
        decoded: { vaultStatus: vaultIntent.status },
      };
    const opLogs = parseEventLogs({
      abi: EntryPointArtifact.abi,
      logs: receipt.logs,
      eventName: "UserOperationEvent",
      strict: false,
    }) as unknown as {
      args: { userOpHash: Hex; success: boolean };
    }[];
    const op = opLogs.find((l) => l.args.userOpHash === action.userOpHash);
    if (receipt.status !== "success" || !op || !op.args.success) {
      return {
        ...base,
        txHash,
        blockNumber: receipt.blockNumber,
        verdict: "REVERTED",
        receiptStatus: receipt.status,
        decoded: { userOpSuccess: op?.args.success ?? null, vaultStatus: vaultIntent.status },
      };
    }
    const t = intent.terms;
    const vev = vaultEvents(receipt.logs, reader.addresses.vault);
    const tx = transfers(receipt.logs, reader.addresses.usdc);
    if (action.type === "RELEASE" && !action.releaseTo) throw new Error("release target unknown");
    const expected = {
      CLAIM: { event: "IntentClaimed", to: t.recipient, status: STATUS.CLAIMED },
      REFUND: { event: "IntentRefunded", to: t.sender, status: STATUS.REFUNDED },
      CANCEL: { event: "IntentCancelled", to: t.sender, status: STATUS.CANCELLED },
      RELEASE: { event: "IntentReleased", to: action.releaseTo ?? t.recipient, status: STATUS.RELEASED },
    }[action.type];
    const ev = vev.find((e) => e.eventName === expected.event && e.args.intentId === intent.intentId);
    const evOk =
      ev &&
      (action.type === "CANCEL"
        ? getAddress(ev.args.sender as Address) === getAddress(t.sender)
        : action.type === "RELEASE"
          ? ev.args.amount === t.amount && getAddress(ev.args.recipient as Address) === getAddress(expected.to)
          : ev.args.amount === t.amount);
    const moved = tx.some(
      (x) =>
        getAddress(x.args.from) === getAddress(t.vault) &&
        getAddress(x.args.to) === getAddress(expected.to) &&
        x.args.value === t.amount,
    );
    const ok = evOk && moved && vaultIntent.status === expected.status;
    return {
      ...base,
      txHash,
      blockNumber: receipt.blockNumber,
      verdict: ok ? "ACTION_CONFIRMED" : "MISMATCH",
      receiptStatus: "success",
      decoded: { event: ev?.eventName ?? null, transferMatched: moved, vaultStatus: vaultIntent.status },
    };
  } catch (e) {
    return {
      ...base,
      verdict: "ERROR",
      receiptStatus: "error",
      decoded: { error: providerErrorSummary(e) },
    };
  }
}

/** Every reader must return the same terminal verdict; anything else is ambiguous (INV-06). */
export function agree(results: ObservationResult[]): Verdict | "DISAGREE" {
  const v = new Set(results.map((r) => r.verdict));
  if (v.size !== 1) return "DISAGREE";
  return results[0]!.verdict;
}

/** Where an allowance payment (DR-0008) was sent: no UserOperation, a plain AllowanceSpender.pay call. */
export interface AllowanceAttempt {
  spender: Address;
  owner: Address;
  txHash: Hex | null;
  fromBlock: bigint;
}

/**
 * Observes a DR-0008 allowance payment through one reader. The spender's usedIntent flag says whether the
 * intent was paid at all (by this or any other submission of the same signature); the AllowancePaid event
 * names the transaction. CONFIRMED_ALLOWANCE needs exactly one matching AllowancePaid from the spender and
 * exactly one matching USDC Transfer owner -> recipient in a successful receipt (INV-03).
 */
export async function observeAllowance(
  reader: ChainReader,
  intent: IntentRecord,
  a: AllowanceAttempt,
): Promise<ObservationResult> {
  const t = intent.terms;
  const base = { reader: reader.label, txHash: a.txHash, blockNumber: null as bigint | null };
  try {
    const used = (await reader.client.readContract({
      address: a.spender,
      abi: ALLOWANCE_ABI,
      functionName: "usedIntent",
      args: [a.owner, intent.intentId],
    })) as boolean;
    let txHash = a.txHash;
    let receipt = txHash ? await receiptOf(reader, txHash) : null;
    if (used && receipt?.status !== "success") {
      const ev = await reader.scanEvents({
        address: a.spender,
        abi: ALLOWANCE_ABI as never,
        eventName: "AllowancePaid",
        args: { owner: a.owner, intentId: intent.intentId },
        fromBlock: a.fromBlock,
      });
      const h = (ev[0]?.transactionHash as Hex | undefined) ?? null;
      if (h) {
        txHash = h;
        receipt = await receiptOf(reader, h);
      }
    }
    if (!receipt) {
      return { ...base, txHash, verdict: "NOT_FOUND", receiptStatus: "absent", decoded: { digestUsed: used } };
    }
    const blockNumber = receipt.blockNumber;
    if (receipt.status !== "success") {
      // F30: a reverted call left the allowance payment unused, so it could still run before its deadline.
      return {
        ...base,
        txHash,
        blockNumber,
        verdict: used ? "MISMATCH" : "NOT_FOUND",
        receiptStatus: "reverted",
        decoded: { digestUsed: used, relayReverted: true },
      };
    }
    const paid = (
      parseEventLogs({
        abi: ALLOWANCE_ABI,
        logs: receipt.logs,
        eventName: "AllowancePaid",
        strict: false,
      }) as unknown as { address: Address; args: { owner: Address; to: Address; amount: bigint; intentId: Hex } }[]
    ).filter(
      (p) =>
        getAddress(p.address) === getAddress(a.spender) &&
        p.args.intentId === intent.intentId &&
        getAddress(p.args.owner) === getAddress(t.sender) &&
        getAddress(p.args.to) === getAddress(t.recipient) &&
        p.args.amount === t.amount,
    );
    const moved = transfers(receipt.logs, reader.addresses.usdc).filter(
      (x) =>
        getAddress(x.args.from) === getAddress(t.sender) &&
        getAddress(x.args.to) === getAddress(t.recipient) &&
        x.args.value === t.amount,
    );
    const ok = used && getAddress(a.owner) === getAddress(t.sender) && paid.length === 1 && moved.length === 1;
    return {
      ...base,
      txHash,
      blockNumber,
      verdict: ok ? "CONFIRMED_ALLOWANCE" : "MISMATCH",
      receiptStatus: "success",
      decoded: { digestUsed: used, allowancePaid: paid.length, transferMatched: moved.length },
    };
  } catch (e) {
    return { ...base, verdict: "ERROR", receiptStatus: "error", decoded: { error: providerErrorSummary(e) } };
  }
}
