// A gifts-only server: with the gift config and none of the old payment contracts (ClaimVault, binding registry), the
// server loads, its preflight checks only what gifts use, the old payment routes are not served, and it still refuses
// to start when a gift check fails (vault, factory, paymaster owner and deposit, gas caps). Anvil + Postgres.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, getAddress, http, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ANVIL_KEYS,
  deployLocalStack,
  localChain,
  SponsorPaymasterArtifact,
  sponsorGasCaps,
  startAnvil,
  type Anvil,
  type LocalStack,
} from "@passround/chain";
import { keyMaterialFromEnv, provisionTenant } from "@passround/domain";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { buildRuntime } from "../src/runtime.ts";

const hexKey = () => `0x${randomBytes(32).toString("hex")}` as Hex;
const NO_CODE = "0x00000000000000000000000000000000000c0de0" as Address;

let anvil: Anvil;
let stack: LocalStack;
let db: TestDatabase;
const tenantId = randomUUID();
const secrets = {
  TENANT_KEY_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  IDENTITY_COMMITMENT_KEY: randomBytes(32).toString("base64"),
  TEST_COMPLIANCE_KEY: hexKey(),
  IDENTITY_SALT: hexKey(),
};

function giftsOnlyEnv(over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const a = stack.addresses;
  return {
    PASSROUND_ENVIRONMENT: "local",
    PASSROUND_TENANT_ID: tenantId,
    BASE_CHAIN_ID: String(stack.chainId),
    BASE_RPC_URL_PRIMARY: anvil.rpcUrl,
    DATABASE_URL: db.url,
    ENTRYPOINT_ADDRESS: a.entryPoint,
    ACCOUNT_FACTORY_ADDRESS: a.factory,
    PAYMASTER_ADDRESS: a.paymaster,
    SPONSOR_GAS: "true",
    RELAYER_KEY_REF: "env:TEST_RELAYER_KEY",
    TEST_RELAYER_KEY: ANVIL_KEYS.relayer,
    OPERATOR_SESSION_SECRET: "o".repeat(40),
    APPROVAL_WEB_ORIGIN: "http://localhost:8787",
    WEBAUTHN_RP_ID: "localhost",
    GIFT_VAULT_ADDRESS: a.giftVault,
    GIFT_ASSETS: `PRTST:${a.usdc}`,
    GIFT_VAULT_START_BLOCK: "0",
    COMPLIANCE_SIGNER_KEY_REF: "env:TEST_COMPLIANCE_KEY",
    GIFT_INTERNAL_TOKEN: "g".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:8787",
    COUNTRY_SIGNAL_SOURCE: "none",
    ...secrets,
    ...over,
  };
}

async function preflightOf(env: NodeJS.ProcessEnv) {
  const rt = buildRuntime(loadConfig(env));
  try {
    const pf = await rt.preflight();
    return { ...pf, failed: pf.checks.filter((c) => !c.ok && c.required).map((c) => c.check) };
  } finally {
    await rt.close();
  }
}

beforeAll(async () => {
  anvil = await startAnvil();
  stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment: keccak256(toHex("tenant")),
    bindingSigner: privateKeyToAccount(hexKey()).address,
  });
  // D-44: the relayer owns the paymaster (two-step).
  const relayer = createWalletClient({
    account: privateKeyToAccount(ANVIL_KEYS.relayer),
    chain: localChain(anvil.rpcUrl),
    transport: http(anvil.rpcUrl),
  });
  const offer = await stack.deployer.writeContract({
    address: stack.addresses.paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "transferOwnership",
    args: [relayer.account.address],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: offer });
  const accept = await relayer.writeContract({
    address: stack.addresses.paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "acceptOwnership",
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: accept });
  db = await createTestDatabase();
  await provisionTenant(db.pool, keyMaterialFromEnv(secrets), "Passround gifts", tenantId);
}, 180_000);
afterAll(async () => {
  await db?.drop();
  anvil?.stop();
});

describe("gifts-only server config", () => {
  it("loads with only the gift config and marks the old payment flow off", () => {
    const c = loadConfig(giftsOnlyEnv());
    expect(c.payments).toBe(false);
    expect(c.gifts?.vault.toLowerCase()).toBe(stack.addresses.giftVault.toLowerCase());
  });

  it("refuses half of the old payment contracts, and needs them when gifts are off", () => {
    const err = (env: NodeJS.ProcessEnv) => {
      try {
        loadConfig(env);
        return [];
      } catch (e) {
        if (e instanceof ConfigError) return e.problems;
        throw e;
      }
    };
    expect(err(giftsOnlyEnv({ CLAIM_VAULT_ADDRESS: stack.addresses.vault }))).toContain(
      "set both CLAIM_VAULT_ADDRESS and BINDING_REGISTRY_ADDRESS, or neither for a gifts-only server",
    );
    expect(err(giftsOnlyEnv({ GIFT_VAULT_ADDRESS: undefined }))).toEqual(
      expect.arrayContaining([expect.stringContaining("CLAIM_VAULT_ADDRESS")]),
    );
  });
});

describe("gifts-only preflight", () => {
  it("passes with the gift contracts only and checks none of the old payment contracts", async () => {
    const pf = await preflightOf(giftsOnlyEnv());
    expect(pf.failed).toEqual([]);
    expect(pf.ok).toBe(true);
    const names = pf.checks.map((c) => c.check).join("\n");
    expect(names).not.toMatch(/ClaimVault|RecipientBindingRegistry|binding signer|payment policy|USDC/);
    expect(names).toContain("gift vault has code");
    expect(names).toContain("paymaster sponsors calls to the gift vault");
  });

  it("does not serve the old payment routes, and still serves gifts and health", async () => {
    const rt = buildRuntime(loadConfig(giftsOnlyEnv()));
    try {
      const get = async (url: string) => (await rt.app.inject({ method: "GET", url })).statusCode;
      expect(await get("/v1/intents/00000000-0000-4000-8000-000000000000")).toBe(404);
      expect(await get("/wallet")).toBe(404);
      expect(await get("/healthz")).toBe(200);
      expect(await get("/v1/public/stats")).toBe(200);
    } finally {
      await rt.close();
    }
  });

  it.each([
    ["the gift vault has no code", { GIFT_VAULT_ADDRESS: NO_CODE }, "gift vault has code"],
    [
      "the factory has no code",
      { ACCOUNT_FACTORY_ADDRESS: NO_CODE },
      `PasskeyAccountFactory has code at ${getAddress(NO_CODE)}`,
    ],
    [
      "the paymaster is not owned by the relayer",
      { TEST_RELAYER_KEY: ANVIL_KEYS.guardian },
      "paymaster is owned by the relayer",
    ],
  ])("refuses to start when %s", async (_why, over, check) => {
    const pf = await preflightOf(giftsOnlyEnv(over));
    expect(pf.ok).toBe(false);
    expect(pf.failed).toContain(check);
  });

  it("refuses to start when the paymaster's gas caps are below what the server prepares", async () => {
    const low = await stack.deployer.deployContract({
      abi: SponsorPaymasterArtifact.abi,
      bytecode: SponsorPaymasterArtifact.bytecode as Hex,
      args: [stack.addresses.entryPoint, sponsorGasCaps({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })],
    });
    const r = await stack.publicClient.waitForTransactionReceipt({ hash: low });
    const pf = await preflightOf(giftsOnlyEnv({ PAYMASTER_ADDRESS: r.contractAddress! }));
    expect(pf.ok).toBe(false);
    expect(pf.failed).toContain("paymaster gas caps cover the envelopes this server prepares");
  });

  it("hands Telegram updates to the gift bot only, after the webhook secret check", async () => {
    const { setupTenant } = await import("../src/setup-tenant.ts");
    const { webhookSecretFor } = await import("@passround/telegram");
    const { telegramAdapterId } = await setupTenant(db.pool, keyMaterialFromEnv(secrets), {
      tenantId,
      displayName: "Passround gifts",
      telegram: true,
    });
    const secret = "w".repeat(40);
    const env = giftsOnlyEnv({
      TELEGRAM_BOT_TOKEN: "123456:test-token",
      TELEGRAM_BOT_USERNAME: "passround_test_bot",
      TELEGRAM_WEBHOOK_SECRET: secret,
      TELEGRAM_API_BASE: "http://127.0.0.1:9",
    });
    const rt = buildRuntime(loadConfig(env));
    try {
      const url = `/v1/channel-events/telegram/${telegramAdapterId}`;
      const update = {
        update_id: 1,
        message: { message_id: 1, date: 0, chat: { id: 5, type: "private" }, from: { id: 5 }, text: "/pay 5 @bob" },
      };
      const bad = await rt.app.inject({ method: "POST", url, payload: update });
      expect(bad.statusCode).toBe(401);
      const ok = await rt.app.inject({
        method: "POST",
        url,
        payload: update,
        headers: { "x-telegram-bot-api-secret-token": webhookSecretFor(secret, telegramAdapterId!) },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ outcome: "IGNORED" }); // the old payment command is not acted on
    } finally {
      await rt.close();
    }
  });

  it("refuses to start when the paymaster has no EntryPoint deposit", async () => {
    // Last: the relayer (the owner) withdraws the whole deposit.
    const relayer = createWalletClient({
      account: privateKeyToAccount(ANVIL_KEYS.relayer),
      chain: localChain(anvil.rpcUrl),
      transport: http(anvil.rpcUrl),
    });
    const deposit = (await stack.publicClient.readContract({
      address: stack.addresses.paymaster,
      abi: SponsorPaymasterArtifact.abi,
      functionName: "getDeposit",
    })) as bigint;
    const w = await relayer.writeContract({
      address: stack.addresses.paymaster,
      abi: SponsorPaymasterArtifact.abi,
      functionName: "withdrawTo",
      args: [relayer.account.address, deposit],
    });
    await stack.publicClient.waitForTransactionReceipt({ hash: w });
    const pf = await preflightOf(giftsOnlyEnv());
    expect(pf.ok).toBe(false);
    expect(pf.failed).toContain("paymaster has an EntryPoint deposit");
  });
});
