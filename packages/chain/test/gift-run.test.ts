// M04 DoD, local half: the scripted gift run (two passkey accounts, mint, 2-slot gift, ticket claim, expiry refund,
// Builder Code on every transaction) passes end to end on anvil. The Base Sepolia half is an INTEGRATION.md step.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ANVIL_KEYS,
  DevTokenArtifact,
  deployLocalStack,
  increaseTime,
  runGiftScenario,
  SponsorPaymasterArtifact,
  startAnvil,
  type Anvil,
  type GiftRunHarness,
  type GiftRunReport,
  type LocalStack,
} from "../src/index.ts";

let anvil: Anvil;
let stack: LocalStack;
let report: GiftRunReport;
const lines: string[] = [];

function harness(builderCode: string | null): GiftRunHarness {
  return {
    chainId: stack.chainId,
    publicClient: stack.publicClient,
    relayer: stack.relayer,
    complianceSigner: privateKeyToAccount(ANVIL_KEYS.compliance),
    addresses: {
      entryPoint: stack.addresses.entryPoint,
      factory: stack.addresses.factory,
      paymaster: stack.addresses.paymaster,
      vault: stack.addresses.giftVault,
      stock: stack.addresses.usdc,
    },
    builderCode,
    async mint(to, amount) {
      const hash = await stack.deployer.writeContract({
        address: stack.addresses.usdc,
        abi: DevTokenArtifact.abi,
        functionName: "mint",
        args: [to, amount],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash });
      return hash;
    },
    async sponsor(account) {
      const hash = await stack.deployer.writeContract({
        address: stack.addresses.paymaster,
        abi: SponsorPaymasterArtifact.abi,
        functionName: "setSponsored",
        args: [account, true],
      });
      await stack.publicClient.waitForTransactionReceipt({ hash });
    },
    async waitUntil(ts) {
      const now = (await stack.publicClient.getBlock()).timestamp;
      if (now <= ts) await increaseTime(stack, Number(ts - now) + 1);
    },
    log: (l) => lines.push(l),
  };
}

beforeAll(async () => {
  anvil = await startAnvil();
  stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment: keccak256(toHex("tenant")),
    bindingSigner: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
  });
  report = await runGiftScenario(harness("bc_passround_test"));
}, 120_000);
afterAll(() => anvil.stop());

describe("M04 scripted gift run (local chain)", () => {
  it("creates two passkey accounts through the factory in their first user operation", async () => {
    for (const a of [report.accounts.a, report.accounts.b]) {
      expect((await stack.publicClient.getCode({ address: a }))?.length ?? 0).toBeGreaterThan(2);
    }
  });

  it("A funded 2 slots, B claimed slot 0 and slot 1 went back to A after expiry", () => {
    expect(report.balances.b).toBe(report.perSlot);
    expect(report.balances.a).toBe(report.perSlot);
    expect(report.balances.vault).toBe(0n);
  });

  it("records every transaction hash", () => {
    for (const h of Object.values(report.txs)) expect(h).toMatch(/^0x[0-9a-f]{64}$/);
    expect(lines.join("\n")).toMatch(/fund: 0x/);
  });

  it("the Builder Code decodes from the fund, claim and refund transactions", () => {
    expect(report.decodedBuilderCodes).toEqual({
      fund: "bc_passround_test",
      claim: "bc_passround_test",
      refund: "bc_passround_test",
    });
  });

  it("gas was paid by the paymaster, not by the accounts", async () => {
    expect(await stack.publicClient.getBalance({ address: report.accounts.a })).toBe(0n);
    expect(await stack.publicClient.getBalance({ address: report.accounts.b })).toBe(0n);
  });

  it("runs without a Builder Code too (before the owner registers one)", async () => {
    const r = await runGiftScenario(harness(null));
    expect(r.decodedBuilderCodes).toEqual({ fund: null, claim: null, refund: null });
    expect(r.balances.vault).toBe(0n);
  }, 120_000);
});
