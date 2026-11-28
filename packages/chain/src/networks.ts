// Base network constants. M00 placeholders only: M04 wires and verifies them against the live chains
// (eth_chainId, eth_getCode on the EntryPoint) before anything relies on them.
import { getAddress, type Chain } from "viem";

/** Canonical ERC-4337 EntryPoint v0.8 (CREATE2). Code present on Base and Base Sepolia (checked in M01, docs/SPIKES.md S2). */
const ENTRYPOINT_V08 = getAddress("0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108");

export const BASE_SEPOLIA = {
  chainId: 84532n,
  entryPoint: ENTRYPOINT_V08,
  explorer: "https://sepolia.basescan.org",
  /** Conservative log window; M04 sets it from the chosen RPC provider's limit. */
  maxLogRangeBlocks: 5_000n,
} as const;

export const BASE_MAINNET = {
  chainId: 8453n,
  entryPoint: ENTRYPOINT_V08,
  explorer: "https://basescan.org",
  maxLogRangeBlocks: 5_000n,
} as const;

export type BaseNetwork = typeof BASE_SEPOLIA | typeof BASE_MAINNET;

/** The Base network for a chain id, or null. */
export function baseNetwork(chainId: bigint): BaseNetwork | null {
  if (chainId === BASE_SEPOLIA.chainId) return BASE_SEPOLIA;
  if (chainId === BASE_MAINNET.chainId) return BASE_MAINNET;
  return null;
}

/** viem chain for a Base environment. Gas is ETH (18 decimals). */
export function baseChain(chainId: bigint, rpcUrl: string): Chain {
  const name =
    chainId === BASE_MAINNET.chainId ? "Base" : chainId === BASE_SEPOLIA.chainId ? "Base Sepolia" : `Chain ${chainId}`;
  return {
    id: Number(chainId),
    name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  };
}

/**
 * Lifted helper: native (18-decimal) gas converted to 6-decimal token minor units, rounding up.
 * TODO(M02): Base gas is ETH and Passround always sponsors gas, so the "charge gas in the token" path in
 * packages/policy/src/approval.ts goes away; remove this helper with it.
 */
export function nativeWeiToUsdcMinorCeil(wei: bigint): bigint {
  const unit = 1_000_000_000_000n;
  return (wei + unit - 1n) / unit;
}
