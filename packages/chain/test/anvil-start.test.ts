// startAnvil must give every caller its own chain. Parallel test files used to be able to share one
// anvil: a port picked by the harness could be taken before anvil bound it, the second anvil then
// exited with "Address already in use", and the readiness probe was answered by the first file's
// anvil. Found while chasing the T-029 flake (apps/api/test/privacy.test.ts): forcing two files onto
// one port made T-029 run on the other file's chain and fail when that file stopped its anvil.
import { createPublicClient, createTestClient, http } from "viem";
import { describe, expect, it } from "vitest";
import { startAnvil } from "../src/index.ts";

const blockNumber = (rpcUrl: string) =>
  createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }) }).getBlockNumber({ cacheTime: 0 });

describe("startAnvil", () => {
  it("rejects when its port is already taken instead of handing back the other process's chain", async () => {
    const owner = await startAnvil();
    try {
      const port = Number(new URL(owner.rpcUrl).port);
      await expect(startAnvil({ port })).rejects.toThrow(/exited before listening/);
      // The original chain is untouched and still answers.
      expect(await blockNumber(owner.rpcUrl)).toBe(0n);
    } finally {
      await owner.stop();
    }
  });

  it("parallel starts each get a distinct private chain", async () => {
    const anvils = await Promise.all(Array.from({ length: 8 }, () => startAnvil()));
    try {
      expect(new Set(anvils.map((a) => a.rpcUrl)).size).toBe(anvils.length);
      // Mine a different number of blocks on each; a shared chain would show the sum, not its own count.
      await Promise.all(
        anvils.map((a, i) => createTestClient({ mode: "anvil", transport: http(a.rpcUrl) }).mine({ blocks: i + 1 })),
      );
      for (const [i, a] of anvils.entries()) expect(await blockNumber(a.rpcUrl)).toBe(BigInt(i + 1));
    } finally {
      await Promise.all(anvils.map((a) => a.stop()));
    }
  });

  it("stop() waits for the process to exit, so the port no longer answers", async () => {
    const a = await startAnvil();
    await a.stop();
    await expect(blockNumber(a.rpcUrl)).rejects.toThrow();
    await a.stop(); // idempotent
  });
});
