// Gift user operations pay the chain's fee, not a fixed one: 2x the current base fee plus the network priority fee,
// both held under the configured caps, so a fee spike cannot drain the paymaster deposit.
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { DEFAULT_GAS, unpackUint128Pair, type GasPolicy } from "@passround/chain";
import { buildUserOp, GiftError, type GiftDeps } from "../src/index.ts";

const SENDER = "0x00000000000000000000000000000000000000a1" as Address;
const CAPS: GasPolicy = { mode: "CHAIN", maxFeePerGasCap: 100_000_000n, maxPriorityFeePerGasCap: 10_000_000n };

function deps(baseFee: bigint, priority: bigint, gas?: GasPolicy): GiftDeps {
  const publicClient = {
    readContract: async () => 0n,
    getBlock: async () => ({ baseFeePerGas: baseFee }),
    getGasPrice: async () => baseFee,
    estimateMaxPriorityFeePerGas: async () => priority,
  };
  return {
    chainId: 84532n,
    publicClient,
    addresses: {
      entryPoint: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
      factory: "0x00000000000000000000000000000000000000f1",
      paymaster: "0x00000000000000000000000000000000000000f2",
      vault: "0x00000000000000000000000000000000000000f3",
    },
    ...(gas ? { gas } : {}),
  } as unknown as GiftDeps;
}

async function feesOf(d: GiftDeps): Promise<{ priority: bigint; maxFee: bigint }> {
  const { op } = await buildUserOp(d, SENDER, "0x", "0x" as Hex);
  const [priority, maxFee] = unpackUint128Pair(op.gasFees);
  return { priority, maxFee };
}

describe("gift user operation fees follow the chain", () => {
  it("uses 2x the base fee plus the priority fee from the RPC", async () => {
    // Base Sepolia on 28 Nov 2026: base fee about 0.005 gwei, priority 0.001 gwei.
    expect(await feesOf(deps(5_000_000n, 1_000_000n, CAPS))).toEqual({ priority: 1_000_000n, maxFee: 11_000_000n });
  });

  it("holds the priority fee and the max fee under the configured caps during a spike", async () => {
    expect(await feesOf(deps(5_000_000n, 50_000_000n, CAPS))).toEqual({ priority: 10_000_000n, maxFee: 20_000_000n });
    // 2x base + priority = 161M is above the 100M cap, but base + priority still fits: the cap is used.
    expect(await feesOf(deps(80_000_000n, 1_000_000n, CAPS))).toEqual({ priority: 1_000_000n, maxFee: 100_000_000n });
  });

  it("refuses to build an operation when the base fee alone is above the cap", async () => {
    const err = await buildUserOp(deps(150_000_000n, 1_000_000n, CAPS), SENDER, "0x", "0x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GiftError);
    expect(err).toMatchObject({ code: "GAS_PRICE_HIGH", status: 503 });
  });

  it("keeps the fixed local fees only without a chain gas policy (local chain)", async () => {
    expect(await feesOf(deps(5_000_000n, 1_000_000n))).toEqual({
      priority: DEFAULT_GAS.maxPriorityFeePerGas,
      maxFee: DEFAULT_GAS.maxFeePerGas,
    });
    expect(await feesOf(deps(5_000_000n, 1_000_000n, { mode: "FIXED" }))).toEqual({
      priority: DEFAULT_GAS.maxPriorityFeePerGas,
      maxFee: DEFAULT_GAS.maxFeePerGas,
    });
  });
});
