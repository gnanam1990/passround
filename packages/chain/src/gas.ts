// UserOperation gas and sponsorship fields. Every field is final before the passkey signs (TDD 8.1):
// the server prepares them, the user signs the userOpHash that commits to them, and the relay sends the
// byte-identical envelope.
//
// FIXED mode (local chain) uses DEFAULT_GAS exactly, so local envelopes and hashes are deterministic.
// CHAIN mode (Arc) quotes the fee from the chain at prepare time (base fee is fetched, never cached) and
// accepts a returned envelope only when its fees are within the deployment's caps and not below the
// current base fee. Gas limits and sponsorship fields stay canonical in both modes.
import type { Address, Hex } from "viem";
import type { ChainReader } from "./reader.ts";
import {
  DEFAULT_GAS,
  encodePaymasterAndData,
  nonCanonicalEnvelopeFields,
  packUint128Pair,
  unpackUint128Pair,
  type PackedUserOperation,
} from "./userop.ts";

export type GasPolicy =
  | { mode: "FIXED" }
  | {
      mode: "CHAIN";
      /** Highest maxFeePerGas an envelope may carry (native gas units, wei scale). */
      maxFeePerGasCap: bigint;
      /** Highest maxPriorityFeePerGas an envelope may carry. */
      maxPriorityFeePerGasCap: bigint;
    };

export const FIXED_GAS: GasPolicy = { mode: "FIXED" };

export class GasPriceAboveCapError extends Error {
  constructor(
    readonly baseFee: bigint,
    readonly cap: bigint,
  ) {
    super(`network base fee ${baseFee} is above the configured gas cap ${cap}`);
  }
}

export type EnvelopeGasFields = Pick<
  PackedUserOperation,
  "accountGasLimits" | "preVerificationGas" | "gasFees" | "paymasterAndData"
>;

function canonicalPaymaster(paymaster: Address | undefined): Hex {
  return paymaster
    ? encodePaymasterAndData(paymaster, DEFAULT_GAS.paymasterVerificationGas, DEFAULT_GAS.paymasterPostOpGas)
    : "0x";
}

/** Where a fee quote reads the chain: a ChainReader, or a public client through feeSourceOf. */
export interface FeeSource {
  baseFee(): Promise<bigint>;
  client: { estimateMaxPriorityFeePerGas(): Promise<bigint> };
}

/** A fee source over a plain public client (the latest block's base fee, else the gas price). */
export function feeSourceOf(client: {
  getBlock(): Promise<{ baseFeePerGas: bigint | null }>;
  getGasPrice(): Promise<bigint>;
  estimateMaxPriorityFeePerGas(): Promise<bigint>;
}): FeeSource {
  return {
    async baseFee() {
      const b = await client.getBlock();
      return b.baseFeePerGas ?? (await client.getGasPrice());
    },
    client,
  };
}

/** Fee quote for CHAIN mode: 2x the current base fee plus a capped priority fee, clamped to the cap. */
export async function quoteGasFees(
  reader: FeeSource,
  policy: Extract<GasPolicy, { mode: "CHAIN" }>,
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFee: bigint }> {
  const baseFee = await reader.baseFee();
  let priority: bigint;
  try {
    priority = await reader.client.estimateMaxPriorityFeePerGas();
  } catch {
    priority = policy.maxPriorityFeePerGasCap;
  }
  if (priority > policy.maxPriorityFeePerGasCap) priority = policy.maxPriorityFeePerGasCap;
  let maxFee = baseFee * 2n + priority;
  if (maxFee > policy.maxFeePerGasCap) {
    if (baseFee + priority > policy.maxFeePerGasCap) throw new GasPriceAboveCapError(baseFee, policy.maxFeePerGasCap);
    maxFee = policy.maxFeePerGasCap;
  }
  return { maxFeePerGas: maxFee, maxPriorityFeePerGas: priority, baseFee };
}

/** Prepares the gas and sponsorship fields of a new unsigned envelope. */
export async function prepareEnvelopeGas(
  reader: ChainReader,
  policy: GasPolicy,
  sponsorPaymaster: Address | undefined,
): Promise<EnvelopeGasFields> {
  const fees =
    policy.mode === "FIXED"
      ? { maxFeePerGas: DEFAULT_GAS.maxFeePerGas, maxPriorityFeePerGas: DEFAULT_GAS.maxPriorityFeePerGas }
      : await quoteGasFees(reader, policy);
  return {
    accountGasLimits: packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit),
    preVerificationGas: DEFAULT_GAS.preVerificationGas,
    gasFees: packUint128Pair(fees.maxPriorityFeePerGas, fees.maxFeePerGas),
    paymasterAndData: canonicalPaymaster(sponsorPaymaster),
  };
}

/**
 * Checks the gas and sponsorship fields of a returned envelope. Returns a reason, or null when they are
 * acceptable. `currentBaseFee` is required in CHAIN mode.
 */
export function checkEnvelopeGas(
  op: EnvelopeGasFields,
  policy: GasPolicy,
  opts: { paymaster?: Address; allowSponsored: boolean; currentBaseFee?: bigint },
): string | null {
  if (policy.mode === "FIXED") return nonCanonicalEnvelopeFields(op, opts);
  // Limits and sponsorship stay canonical; only the fee pair is quoted from the chain.
  const limitsAndSponsor = nonCanonicalEnvelopeFields(
    { ...op, gasFees: packUint128Pair(DEFAULT_GAS.maxPriorityFeePerGas, DEFAULT_GAS.maxFeePerGas) },
    opts,
  );
  if (limitsAndSponsor) return limitsAndSponsor;
  const [priority, maxFee] = unpackUint128Pair(op.gasFees);
  if (priority > policy.maxPriorityFeePerGasCap || maxFee > policy.maxFeePerGasCap)
    return "gas fees differ from the prepared envelope: above the deployment gas cap";
  if (priority > maxFee) return "gas fees differ from the prepared envelope: priority fee above max fee";
  if (opts.currentBaseFee === undefined) return "gas fees cannot be checked without the current base fee";
  if (maxFee < opts.currentBaseFee) return "gas fees differ from the prepared envelope: below the current base fee";
  return null;
}

/** The most this envelope can charge for gas (EntryPoint prefund), in native wei. */
export function maxGasCostWei(op: EnvelopeGasFields): bigint {
  const [verification, call] = unpackUint128Pair(op.accountGasLimits);
  const [, maxFee] = unpackUint128Pair(op.gasFees);
  const sponsoredGas =
    op.paymasterAndData !== "0x" ? DEFAULT_GAS.paymasterVerificationGas + DEFAULT_GAS.paymasterPostOpGas : 0n;
  return (verification + call + op.preVerificationGas + sponsoredGas) * maxFee;
}
