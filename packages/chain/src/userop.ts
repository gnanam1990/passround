// ERC-4337 EntryPoint v0.8 PackedUserOperation construction and independent hashing.
// The hash is recomputed locally (EIP-712 domain "ERC4337"/"1") so the approval client and the
// control plane never have to trust a provider to say what the passkey is signing.
import {
  concat,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  hashTypedData,
  keccak256,
  pad,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { PasskeyAccountArtifact } from "./generated/contracts.ts";

export interface PackedUserOperation {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
}

export interface Call {
  target: Address;
  value: bigint;
  data: Hex;
}

export const USEROP_TUPLE = {
  type: "tuple",
  components: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
    { name: "signature", type: "bytes" },
  ],
} as const;

export function packUint128Pair(high: bigint, low: bigint): Hex {
  if (high >= 1n << 128n || low >= 1n << 128n) throw new Error("uint128 overflow");
  return pad(toHex((high << 128n) | low), { size: 32 });
}

export function unpackUint128Pair(packed: Hex): [bigint, bigint] {
  const v = BigInt(packed);
  return [v >> 128n, v & ((1n << 128n) - 1n)];
}

export function encodePaymasterAndData(
  paymaster: Address,
  verificationGas: bigint,
  postOpGas: bigint,
  data: Hex = "0x",
): Hex {
  return concat([paymaster, pad(toHex(verificationGas), { size: 16 }), pad(toHex(postOpGas), { size: 16 }), data]);
}

export function encodeExecuteBatch(calls: Call[]): Hex {
  return encodeFunctionData({ abi: PasskeyAccountArtifact.abi, functionName: "executeBatch", args: [calls] });
}

export function encodeExecute(call: Call): Hex {
  return encodeFunctionData({
    abi: PasskeyAccountArtifact.abi,
    functionName: "execute",
    args: [call.target, call.value, call.data],
  });
}

/** Decodes account calldata back into the exact call list (single execute or executeBatch). */
export function decodeAccountCalls(callData: Hex): Call[] {
  const d = decodeFunctionData({ abi: PasskeyAccountArtifact.abi, data: callData });
  if (d.functionName === "executeBatch") {
    const calls = d.args[0] as readonly { target: Address; value: bigint; data: Hex }[];
    return calls.map((c) => ({ target: c.target, value: c.value, data: c.data }));
  }
  if (d.functionName === "execute") {
    const [target, value, data] = d.args as readonly [Address, bigint, Hex];
    return [{ target, value, data }];
  }
  throw new Error(`unsupported account function ${d.functionName}`);
}

/** EntryPoint v0.8 getUserOpHash, recomputed locally (no EIP-7702 initCode override). */
export function userOpHash(op: PackedUserOperation, entryPoint: Address, chainId: bigint): Hex {
  return hashTypedData({
    domain: { name: "ERC4337", version: "1", chainId, verifyingContract: entryPoint },
    types: {
      PackedUserOperation: [
        { name: "sender", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "initCode", type: "bytes" },
        { name: "callData", type: "bytes" },
        { name: "accountGasLimits", type: "bytes32" },
        { name: "preVerificationGas", type: "uint256" },
        { name: "gasFees", type: "bytes32" },
        { name: "paymasterAndData", type: "bytes" },
      ],
    },
    primaryType: "PackedUserOperation",
    message: {
      sender: op.sender,
      nonce: op.nonce,
      initCode: op.initCode,
      callData: op.callData,
      accountGasLimits: op.accountGasLimits,
      preVerificationGas: op.preVerificationGas,
      gasFees: op.gasFees,
      paymasterAndData: op.paymasterAndData,
    },
  });
}

/** Canonical byte encoding of the complete signed envelope (persisted and relayed byte-identically). */
export function encodeUserOp(op: PackedUserOperation): Hex {
  return encodeAbiParameters([USEROP_TUPLE], [op]);
}

export function decodeUserOp(bytes: Hex): PackedUserOperation {
  const [op] = decodeAbiParameters([USEROP_TUPLE], bytes);
  return { ...op };
}

export function envelopeDigest(op: PackedUserOperation): Hex {
  return keccak256(encodeUserOp(op));
}

export const DEFAULT_GAS = {
  verificationGasLimit: 3_000_000n,
  callGasLimit: 1_500_000n,
  preVerificationGas: 100_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  maxFeePerGas: 2_000_000_000n,
  paymasterVerificationGas: 300_000n,
  paymasterPostOpGas: 50_000n,
} as const;

/** Fee caps the API uses on Arc testnet unless GAS_MAX_FEE_PER_GAS_WEI / GAS_MAX_PRIORITY_FEE_PER_GAS_WEI say otherwise. */
export const DEFAULT_FEE_CAPS = { maxFeePerGas: 200_000_000_000n, maxPriorityFeePerGas: 10_000_000_000n } as const;

/** SponsorPaymaster.GasCaps (DR-0020): the prepared envelope's gas limits plus the deployment's fee caps. */
export type SponsorGasCaps = {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  preVerificationGas: bigint;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
};

export function sponsorGasCaps(
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } = DEFAULT_FEE_CAPS,
): SponsorGasCaps {
  return {
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    verificationGasLimit: DEFAULT_GAS.verificationGasLimit,
    callGasLimit: DEFAULT_GAS.callGasLimit,
    preVerificationGas: DEFAULT_GAS.preVerificationGas,
    paymasterVerificationGasLimit: DEFAULT_GAS.paymasterVerificationGas,
    paymasterPostOpGasLimit: DEFAULT_GAS.paymasterPostOpGas,
  };
}

/**
 * Returns why onchain paymaster caps would refuse an envelope Passround prepares, or null when every prepared
 * field fits. `fees` are the highest fees the API may quote (the CHAIN caps, or DEFAULT_GAS in FIXED mode).
 */
export function sponsorCapsShortfall(
  onchain: SponsorGasCaps,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
): string | null {
  const need = sponsorGasCaps(fees);
  for (const k of Object.keys(need) as (keyof SponsorGasCaps)[])
    if (onchain[k] < need[k]) return `paymaster cap ${k} ${onchain[k]} is below the prepared ${need[k]}`;
  return null;
}

/**
 * The gas and sponsorship fields Passround prepares are fixed (DEFAULT_GAS; paymaster either absent or
 * the deployment's own paymaster with fixed limits). A returned envelope with any other value is
 * refused, so nobody can sign or relay an envelope whose fees or sponsor differ from the reviewed one.
 * Returns a reason, or null when the fields are canonical.
 */
export function nonCanonicalEnvelopeFields(
  op: Pick<PackedUserOperation, "accountGasLimits" | "preVerificationGas" | "gasFees" | "paymasterAndData">,
  opts: { paymaster?: Address; allowSponsored: boolean },
): string | null {
  if (op.accountGasLimits.toLowerCase() !== packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit))
    return "gas limits differ from the prepared envelope";
  if (op.preVerificationGas !== DEFAULT_GAS.preVerificationGas)
    return "preVerificationGas differs from the prepared envelope";
  if (op.gasFees.toLowerCase() !== packUint128Pair(DEFAULT_GAS.maxPriorityFeePerGas, DEFAULT_GAS.maxFeePerGas))
    return "gas fees differ from the prepared envelope";
  const pm = op.paymasterAndData.toLowerCase();
  if (pm === "0x") return null;
  if (
    opts.allowSponsored &&
    opts.paymaster &&
    pm ===
      encodePaymasterAndData(
        opts.paymaster,
        DEFAULT_GAS.paymasterVerificationGas,
        DEFAULT_GAS.paymasterPostOpGas,
      ).toLowerCase()
  )
    return null;
  return "paymaster fields differ from the prepared envelope";
}
