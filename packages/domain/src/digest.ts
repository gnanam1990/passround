// Operation digest (TDD.md section 5). abi.encode (not packed) of the frozen typehash and tuple.
// The same bytes are recomputed independently in Solidity (ClaimVault), Python and Swift vectors.
import { encodeAbiParameters, getAddress, isAddress, isHex, keccak256, toBytes, type Address, type Hex } from "viem";
import { CHANNEL_CODES, DomainError, SCHEMA_VERSION, VAULT_CHANNEL_CODES, type VaultChannelOptions } from "./codes.ts";
import { UINT96_MAX } from "./money.ts";

export const OPERATION_TYPE_STRING =
  "PassroundOperation(uint32 version,uint256 chainId,address vault,address bindingRegistry,bytes32 tenantCommitment,bytes32 adapterAccountCommitment,bytes4 channelCode,bytes32 conversationHash,bytes32 sourceMessageIdHash,address sender,bytes32 recipientCommitment,uint64 recipientMappingVersion,address recipient,address asset,uint96 amount,bytes32 purposeDigest,uint8 mode,uint64 expiresAt,bytes32 nonce,bytes32 policyDigest)";

export const OPERATION_TYPEHASH: Hex = keccak256(toBytes(OPERATION_TYPE_STRING));

/** Economic terms exactly as the ClaimVault `EconomicTerms` struct, minus operationDigest. */
export interface OperationTerms {
  version: number;
  chainId: bigint;
  vault: Address;
  bindingRegistry: Address;
  tenantCommitment: Hex;
  adapterAccountCommitment: Hex;
  channelCode: Hex;
  conversationHash: Hex;
  sourceMessageIdHash: Hex;
  sender: Address;
  recipientCommitment: Hex;
  recipientMappingVersion: bigint;
  recipient: Address;
  asset: Address;
  amount: bigint;
  purposeDigest: Hex;
  mode: number;
  expiresAt: bigint;
  nonce: Hex;
  policyDigest: Hex;
}

const ABI_TYPES = [
  { type: "bytes32" },
  { type: "uint32" },
  { type: "uint256" },
  { type: "address" },
  { type: "address" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes4" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "address" },
  { type: "bytes32" },
  { type: "uint64" },
  { type: "address" },
  { type: "address" },
  { type: "uint96" },
  { type: "bytes32" },
  { type: "uint8" },
  { type: "uint64" },
  { type: "bytes32" },
  { type: "bytes32" },
] as const;

const UINT64_MAX = (1n << 64n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

function bytes32(name: string, v: Hex): Hex {
  if (!isHex(v, { strict: true }) || v.length !== 66)
    throw new DomainError("INVALID_REQUEST", `${name} must be bytes32`);
  return v.toLowerCase() as Hex;
}

function addr(name: string, v: Address, allowZero = false): Address {
  if (!isAddress(v, { strict: false })) throw new DomainError("INVALID_REQUEST", `${name} must be an address`);
  const a = getAddress(v);
  if (!allowZero && a === "0x0000000000000000000000000000000000000000") {
    throw new DomainError("INVALID_REQUEST", `${name} must be nonzero`);
  }
  return a;
}

/**
 * Validates every field exactly as the contract does and returns the normalized terms. The accepted channel set
 * depends on the vault (DR-0010): pass the configured vault's set; omitted means the V1 vault (TG01, IM01).
 */
export function validateTerms(t: OperationTerms, opts: VaultChannelOptions = {}): OperationTerms {
  if (t.version !== SCHEMA_VERSION)
    throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", `unsupported version ${t.version}`);
  // Mode 3 (TRANSFER, DR-0007) never reaches the vault: its digest is the offchain record of the exact payment.
  if (t.mode !== 0 && t.mode !== 1 && t.mode !== 2 && t.mode !== 3)
    throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", `unsupported mode code ${t.mode}`);
  const code = String(t.channelCode).toLowerCase();
  if (!Object.values(CHANNEL_CODES).includes(code as never)) {
    throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", `unknown channel code ${t.channelCode}`);
  }
  // DR-0009/DR-0010: the vault reverts on a channel code outside its set, so those channels build TRANSFER only.
  const vaultCodes = (opts.vaultChannelCodes ?? VAULT_CHANNEL_CODES).map((c) => c.toLowerCase());
  if (t.mode !== 3 && !vaultCodes.includes(code)) {
    throw new DomainError(
      "UNSUPPORTED_CHANNEL_ACTION",
      `unsupported channel ${t.channelCode} for vault payments (it can only pay a raw address)`,
    );
  }
  if (t.chainId <= 0n || t.chainId > UINT256_MAX) throw new DomainError("INVALID_REQUEST", "chainId out of range");
  if (t.amount <= 0n || t.amount > UINT96_MAX) throw new DomainError("INVALID_REQUEST", "amount out of uint96 range");
  if (t.mode === 2) {
    // DR-0003 reservation: no wallet and no binding version until the sender releases.
    if (t.recipientMappingVersion !== 0n || BigInt(t.recipient) !== 0n)
      throw new DomainError(
        "UNSUPPORTED_CHANNEL_ACTION",
        "unsupported mode 2 terms: a reservation names no wallet or binding version",
      );
  } else if (t.mode === 3) {
    // A direct transfer names the exact address and has no binding version.
    if (t.recipientMappingVersion !== 0n || BigInt(t.recipient) === 0n)
      throw new DomainError("UNSUPPORTED_CHANNEL_ACTION", "unsupported mode 3 terms: a transfer names an address");
  } else if (t.recipientMappingVersion < 1n || t.recipientMappingVersion > UINT64_MAX) {
    throw new DomainError("INVALID_REQUEST", "recipientMappingVersion out of range");
  }
  if (t.expiresAt <= 0n || t.expiresAt > UINT64_MAX) throw new DomainError("INVALID_REQUEST", "expiresAt out of range");
  return {
    version: t.version,
    chainId: t.chainId,
    vault: addr("vault", t.vault),
    bindingRegistry: addr("bindingRegistry", t.bindingRegistry),
    tenantCommitment: bytes32("tenantCommitment", t.tenantCommitment),
    adapterAccountCommitment: bytes32("adapterAccountCommitment", t.adapterAccountCommitment),
    channelCode: code as Hex,
    conversationHash: bytes32("conversationHash", t.conversationHash),
    sourceMessageIdHash: bytes32("sourceMessageIdHash", t.sourceMessageIdHash),
    sender: addr("sender", t.sender),
    recipientCommitment: bytes32("recipientCommitment", t.recipientCommitment),
    recipientMappingVersion: t.recipientMappingVersion,
    // A reservation (mode 2) has no wallet yet; every other mode must name one.
    recipient: addr("recipient", t.recipient, t.mode === 2),
    asset: addr("asset", t.asset),
    amount: t.amount,
    purposeDigest: bytes32("purposeDigest", t.purposeDigest),
    mode: t.mode,
    expiresAt: t.expiresAt,
    nonce: bytes32("nonce", t.nonce),
    policyDigest: bytes32("policyDigest", t.policyDigest),
  };
}

export function encodeOperation(terms: OperationTerms, opts: VaultChannelOptions = {}): Hex {
  const t = validateTerms(terms, opts);
  return encodeAbiParameters(ABI_TYPES, [
    OPERATION_TYPEHASH,
    t.version,
    t.chainId,
    t.vault,
    t.bindingRegistry,
    t.tenantCommitment,
    t.adapterAccountCommitment,
    t.channelCode,
    t.conversationHash,
    t.sourceMessageIdHash,
    t.sender,
    t.recipientCommitment,
    t.recipientMappingVersion,
    t.recipient,
    t.asset,
    t.amount,
    t.purposeDigest,
    t.mode,
    t.expiresAt,
    t.nonce,
    t.policyDigest,
  ]);
}

export function computeOperationDigest(terms: OperationTerms, opts: VaultChannelOptions = {}): Hex {
  return keccak256(encodeOperation(terms, opts));
}
