// Deterministic exact call plan and its human-readable review (FR-02, INV-04).
// The review shown to the payer is decoded from the SAME calldata the passkey signs, and the
// operation digest is recomputed from the decoded terms, so display and authorization cannot diverge.
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { ClaimVaultArtifact, decodeAccountCalls, encodeExecuteBatch, type Call } from "@passround/chain";
import {
  computeOperationDigest,
  DomainError,
  formatAsset,
  type DeploymentConfig,
  type IntentRecord,
  type OperationTerms,
} from "@passround/domain";

export interface CallPlan {
  calls: Call[];
  callData: Hex;
  callPlanDigest: Hex;
}

function termsTuple(t: OperationTerms, digest: Hex) {
  return {
    version: t.version,
    operationDigest: digest,
    chainId: t.chainId,
    vault: t.vault,
    bindingRegistry: t.bindingRegistry,
    tenantCommitment: t.tenantCommitment,
    adapterAccountCommitment: t.adapterAccountCommitment,
    channelCode: t.channelCode,
    conversationHash: t.conversationHash,
    sourceMessageIdHash: t.sourceMessageIdHash,
    sender: t.sender,
    recipientCommitment: t.recipientCommitment,
    recipientMappingVersion: t.recipientMappingVersion,
    recipient: t.recipient,
    asset: t.asset,
    amount: t.amount,
    purposeDigest: t.purposeDigest,
    mode: t.mode,
    expiresAt: t.expiresAt,
    nonce: t.nonce,
    policyDigest: t.policyDigest,
  } as const;
}

const VAULT_FUNCTION = { DIRECT: "payDirect", CLAIM: "fundClaim", RESERVE: "reserve" } as const;

/**
 * Exact-amount USDC approval to the selected vault followed immediately by payDirect/fundClaim/reserve.
 * TRANSFER (DR-0007) is one plain USDC transfer to the address the sender typed: no vault, no binding.
 */
export function buildCallPlan(intent: IntentRecord): CallPlan {
  const t = intent.terms;
  if (intent.mode === "TRANSFER") {
    const calls: Call[] = [
      {
        target: t.asset,
        value: 0n,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [t.recipient, t.amount] }),
      },
    ];
    const callData = encodeExecuteBatch(calls);
    return { calls, callData, callPlanDigest: keccak256(callData) };
  }
  const calls: Call[] = [
    {
      target: t.asset,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [t.vault, t.amount] }),
    },
    {
      target: t.vault,
      value: 0n,
      data: encodeFunctionData({
        abi: ClaimVaultArtifact.abi,
        functionName: VAULT_FUNCTION[intent.mode as keyof typeof VAULT_FUNCTION],
        args: [termsTuple(t, intent.operationDigest)],
      }),
    },
  ];
  const callData = encodeExecuteBatch(calls);
  return { calls, callData, callPlanDigest: keccak256(callData) };
}

export interface ReviewSummary {
  mode: "DIRECT" | "CLAIM" | "RESERVE" | "TRANSFER";
  sender: Address;
  recipient: Address;
  recipientWalletFingerprint: string;
  recipientCommitment: Hex;
  recipientMappingVersion: string;
  amountMinor: string;
  amountDisplay: string;
  asset: string;
  assetAddress: Address;
  chainId: string;
  vault: Address;
  expiresAt: string;
  feeMinor: "0";
  refundRule: string;
  operationDigest: Hex;
}

export function walletFingerprint(a: Address): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

function mismatch(msg: string): never {
  throw new DomainError("APPROVAL_SNAPSHOT_STALE", `call plan rejected: ${msg}`);
}

/**
 * Strictly decodes account calldata into a review. Rejects anything except exactly
 * [approve(vault, amount) on USDC, payDirect|fundClaim(terms) on vault] with zero value.
 */
export function decodeReview(callData: Hex, deployment: DeploymentConfig, intent?: IntentRecord): ReviewSummary {
  let calls: Call[];
  try {
    calls = decodeAccountCalls(callData);
  } catch {
    mismatch("not an account executeBatch call");
  }
  if (calls.length === 1) return decodeTransferReview(callData, deployment, intent);
  if (calls.length !== 2) mismatch(`expected 2 calls, found ${calls.length}`);
  const [approveCall, vaultCall] = calls as [Call, Call];
  if (getAddress(approveCall.target) !== getAddress(deployment.usdc)) mismatch("first call target is not USDC");
  if (approveCall.value !== 0n || vaultCall.value !== 0n) mismatch("calls must carry zero native value");
  const ap = decodeFunctionData({ abi: erc20Abi, data: approveCall.data });
  if (ap.functionName !== "approve") mismatch("first call is not approve");
  const [spender, approved] = ap.args as readonly [Address, bigint];
  if (getAddress(spender) !== getAddress(deployment.vault)) mismatch("approval spender is not the vault");
  if (getAddress(vaultCall.target) !== getAddress(deployment.vault)) mismatch("second call target is not the vault");
  const vc = decodeFunctionData({ abi: ClaimVaultArtifact.abi, data: vaultCall.data });
  if (vc.functionName !== "payDirect" && vc.functionName !== "fundClaim" && vc.functionName !== "reserve")
    mismatch(`unexpected vault function ${vc.functionName}`);
  const t = (vc.args as readonly [Record<string, unknown>])[0] as ReturnType<typeof termsTuple> & {
    operationDigest: Hex;
  };
  if (approved !== t.amount) mismatch("approval amount is not exactly the payment amount");
  const terms: OperationTerms = {
    version: Number(t.version),
    chainId: t.chainId,
    vault: t.vault,
    bindingRegistry: t.bindingRegistry,
    tenantCommitment: t.tenantCommitment,
    adapterAccountCommitment: t.adapterAccountCommitment,
    channelCode: t.channelCode,
    conversationHash: t.conversationHash,
    sourceMessageIdHash: t.sourceMessageIdHash,
    sender: t.sender,
    recipientCommitment: t.recipientCommitment,
    recipientMappingVersion: t.recipientMappingVersion,
    recipient: t.recipient,
    asset: t.asset,
    amount: t.amount,
    purposeDigest: t.purposeDigest,
    mode: Number(t.mode),
    expiresAt: t.expiresAt,
    nonce: t.nonce,
    policyDigest: t.policyDigest,
  };
  const recomputed = computeOperationDigest(terms, { vaultChannelCodes: deployment.vaultChannelCodes });
  if (recomputed !== t.operationDigest) mismatch("embedded operation digest does not match the terms");
  const expectedFn =
    terms.mode === 0 ? "payDirect" : terms.mode === 1 ? "fundClaim" : terms.mode === 2 ? "reserve" : "";
  if (vc.functionName !== expectedFn) mismatch("vault function does not match mode");
  const reserve = terms.mode === 2;
  if (reserve && (getAddress(terms.recipient) !== zeroAddress || terms.recipientMappingVersion !== 0n))
    mismatch("a reservation must not name a wallet");
  if (terms.chainId !== deployment.chainId || getAddress(terms.vault) !== getAddress(deployment.vault))
    mismatch("wrong chain or vault");
  if (getAddress(terms.asset) !== getAddress(deployment.usdc)) mismatch("unsupported asset");
  return {
    mode: terms.mode === 0 ? "DIRECT" : reserve ? "RESERVE" : "CLAIM",
    sender: getAddress(terms.sender),
    recipient: getAddress(terms.recipient),
    recipientWalletFingerprint: reserve
      ? "not connected yet — you confirm their wallet before release"
      : walletFingerprint(getAddress(terms.recipient)),
    recipientCommitment: terms.recipientCommitment,
    recipientMappingVersion: terms.recipientMappingVersion.toString(),
    amountMinor: terms.amount.toString(),
    amountDisplay: formatAsset(terms.amount, deployment.asset),
    asset: deployment.asset.symbol,
    assetAddress: getAddress(terms.asset),
    chainId: terms.chainId.toString(),
    vault: getAddress(terms.vault),
    expiresAt: new Date(Number(terms.expiresAt) * 1000).toISOString(),
    feeMinor: "0",
    refundRule:
      terms.mode === 0
        ? "Direct payment settles immediately and cannot be refunded by Passround."
        : reserve
          ? "Held for the recipient. Only you can release it, to the wallet they connect, which you confirm. If you have not released it by expiry, only you can take it back."
          : "The recipient can claim until expiry. After expiry only you can refund. Early cancellation needs the recipient's consent.",
    operationDigest: recomputed,
  };
}

/**
 * DR-0007: a TRANSFER batch carries no terms, so it is checked against the intent instead: it must be exactly
 * the canonical plan (one zero-value USDC transfer of the exact amount to the exact address) for this chain.
 */
function decodeTransferReview(callData: Hex, deployment: DeploymentConfig, intent?: IntentRecord): ReviewSummary {
  if (!intent || intent.mode !== "TRANSFER") mismatch("a single-call batch is only valid for a direct transfer");
  const t = intent.terms;
  if (callData.toLowerCase() !== buildCallPlan(intent).callData.toLowerCase())
    mismatch("transfer differs from the canonical plan");
  if (t.chainId !== deployment.chainId || getAddress(t.asset) !== getAddress(deployment.usdc))
    mismatch("wrong chain or asset");
  if (getAddress(t.recipient) === zeroAddress || t.recipientMappingVersion !== 0n)
    mismatch("a transfer must name an address");
  return {
    mode: "TRANSFER",
    sender: getAddress(t.sender),
    recipient: getAddress(t.recipient),
    recipientWalletFingerprint: walletFingerprint(getAddress(t.recipient)),
    recipientCommitment: t.recipientCommitment,
    recipientMappingVersion: "0",
    amountMinor: t.amount.toString(),
    amountDisplay: formatAsset(t.amount, deployment.asset),
    asset: deployment.asset.symbol,
    assetAddress: getAddress(t.asset),
    chainId: t.chainId.toString(),
    vault: getAddress(t.vault),
    expiresAt: new Date(Number(t.expiresAt) * 1000).toISOString(),
    feeMinor: "0",
    refundRule:
      "Sent straight to this exact address. It cannot be reversed or refunded by Passround: check the address.",
    operationDigest: computeOperationDigest(t),
  };
}

export interface FieldChange {
  field: string;
  before: string;
  after: string;
}

/** IntentDiff: consequential field changes between two revisions, shown before a replacement approval. */
export function diffIntents(before: IntentRecord, after: IntentRecord): FieldChange[] {
  const fields: (keyof OperationTerms)[] = [
    "amount",
    "asset",
    "chainId",
    "vault",
    "bindingRegistry",
    "recipient",
    "recipientCommitment",
    "recipientMappingVersion",
    "mode",
    "expiresAt",
    "purposeDigest",
    "policyDigest",
    "sender",
  ];
  const out: FieldChange[] = [];
  for (const f of fields) {
    const a = String(before.terms[f]);
    const b = String(after.terms[f]);
    if (a.toLowerCase() !== b.toLowerCase()) out.push({ field: f, before: a, after: b });
  }
  return out;
}
