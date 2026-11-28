// Gift call data (02-TDD.md 5, M04). A gift is one user operation that batches approve(vault, total) and
// vault.fund(terms); a claim is one user operation calling vault.claim; refunds are relayer transactions.
// Every user operation and relayer transaction carries the ERC-8021 Builder Code suffix when one is configured.
import { Attribution } from "ox/erc8021";
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, type Address, type Hex } from "viem";
import { PassroundVaultArtifact } from "./generated/contracts.ts";
import { encodeExecute, encodeExecuteBatch, type Call } from "./userop.ts";

/** `IPassroundVault.GiftTerms`, field for field. */
export interface GiftTerms {
  asset: Address;
  amountPerSlot: bigint;
  slots: number;
  notBefore: bigint;
  expiresAt: bigint;
  audience: Hex;
  messageHash: Hex;
  salt: Hex;
  channel: number;
}

export interface ClaimTicketArgs {
  giftId: Hex;
  slot: number;
  recipient: Address;
  identity: Hex;
  validUntil: bigint;
  nonce: Hex;
}

export interface IneligibleVerdictArgs {
  giftId: Hex;
  slot: number;
  identity: Hex;
  reason: Hex;
  issuedAt: bigint;
}

export const GIFT_TERMS_ABI = {
  type: "tuple",
  components: [
    { name: "asset", type: "address" },
    { name: "amountPerSlot", type: "uint96" },
    { name: "slots", type: "uint16" },
    { name: "notBefore", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "audience", type: "bytes32" },
    { name: "messageHash", type: "bytes32" },
    { name: "salt", type: "bytes32" },
    { name: "channel", type: "uint8" },
  ],
} as const;

const ERC20_APPROVE = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
const UINT96_MAX = (1n << 96n) - 1n;

export class BuilderCodeError extends Error {
  constructor(code: string) {
    super(`invalid Builder Code ${JSON.stringify(code)}: use 1-64 letters, digits or underscores`);
    this.name = "BuilderCodeError";
  }
}

/** Appends the ERC-8021 Builder Code suffix; returns the data unchanged when no code is configured. */
export function withBuilderCode(data: Hex, code: string | null): Hex {
  if (code === null) return data;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(code)) throw new BuilderCodeError(code);
  return `${data}${Attribution.toDataSuffix({ codes: [code] }).slice(2)}` as Hex;
}

/** Removes a trailing ERC-8021 suffix (to decode the ABI data underneath); data without one is returned as is. */
export function stripBuilderCode(data: Hex): Hex {
  const a = Attribution.fromData(data);
  if (!a) return data;
  const suffix = Attribution.toDataSuffix(a as Parameters<typeof Attribution.toDataSuffix>[0]).slice(2);
  return data.toLowerCase().endsWith(suffix.toLowerCase()) ? (data.slice(0, data.length - suffix.length) as Hex) : data;
}

/** `keccak256(abi.encode(block.chainid, address(vault), sender, terms))`, as the vault computes it. */
export function giftId(chainId: bigint, vault: Address, sender: Address, terms: GiftTerms): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }, GIFT_TERMS_ABI],
      [chainId, vault, sender, terms],
    ),
  );
}

function checkTerms(t: GiftTerms): bigint {
  if (!Number.isInteger(t.slots) || t.slots < 1 || t.slots > 50) throw new Error("slots must be 1 to 50");
  if (t.amountPerSlot < 1n || t.amountPerSlot > UINT96_MAX) throw new Error("amountPerSlot must be 1 to uint96 max");
  return t.amountPerSlot * BigInt(t.slots);
}

/** approve(vault, amountPerSlot × slots) on the asset, then vault.fund(terms). No ETH value. */
export function giftFundingCalls(vault: Address, terms: GiftTerms): Call[] {
  const total = checkTerms(terms);
  return [
    {
      target: terms.asset,
      value: 0n,
      data: encodeFunctionData({ abi: ERC20_APPROVE, functionName: "approve", args: [vault, total] }),
    },
    {
      target: vault,
      value: 0n,
      data: encodeFunctionData({ abi: PassroundVaultArtifact.abi, functionName: "fund", args: [terms] }),
    },
  ];
}

/** The sender account's executeBatch call data for a gift, with the Builder Code suffix. */
export function giftFundingCallData(vault: Address, terms: GiftTerms, builderCode: string | null): Hex {
  return withBuilderCode(encodeExecuteBatch(giftFundingCalls(vault, terms)), builderCode);
}

/** The receiver account's execute call data for a claim, with the Builder Code suffix. */
export function claimCallData(
  vault: Address,
  ticket: ClaimTicketArgs,
  signerSig: Hex,
  builderCode: string | null,
): Hex {
  const data = encodeFunctionData({
    abi: PassroundVaultArtifact.abi,
    functionName: "claim",
    args: [ticket, signerSig],
  });
  return withBuilderCode(encodeExecute({ target: vault, value: 0n, data }), builderCode);
}

/** Relayer transaction data: refund open slots after expiry. */
export function refundExpiredData(id: Hex, slots: number[], builderCode: string | null): Hex {
  const data = encodeFunctionData({
    abi: PassroundVaultArtifact.abi,
    functionName: "refundExpired",
    args: [id, slots],
  });
  return withBuilderCode(data, builderCode);
}

/** Relayer transaction data: refund one slot with a signed "not eligible" verdict. */
export function refundIneligibleData(verdict: IneligibleVerdictArgs, signerSig: Hex, builderCode: string | null): Hex {
  const data = encodeFunctionData({
    abi: PassroundVaultArtifact.abi,
    functionName: "refundIneligible",
    args: [verdict, signerSig],
  });
  return withBuilderCode(data, builderCode);
}
