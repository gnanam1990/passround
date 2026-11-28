// M04 server config: Base names for the chain settings, and gas always sponsored on Base.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.ts";

const hexKey = () => `0x${randomBytes(32).toString("hex")}`;
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

function sepoliaEnv(over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    PASSROUND_ENVIRONMENT: "base-sepolia",
    PASSROUND_TENANT_ID: "11111111-2222-4333-8444-555555555555",
    BASE_CHAIN_ID: "84532",
    BASE_RPC_URL_PRIMARY: "https://base-sepolia.example-rpc.test",
    DATABASE_URL: "postgres://localhost/passround",
    OPERATOR_SESSION_SECRET: "x".repeat(40),
    ASSET_SYMBOL: "PRTST",
    USDC_ADDRESS: A(0xb2),
    ENTRYPOINT_ADDRESS: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    CLAIM_VAULT_ADDRESS: A(0xf3),
    BINDING_REGISTRY_ADDRESS: A(0xf4),
    ACCOUNT_FACTORY_ADDRESS: A(0xf1),
    PAYMASTER_ADDRESS: A(0xf2),
    SPONSOR_GAS: "true",
    RELAYER_KEY_REF: "env:TEST_RELAYER_KEY",
    TEST_RELAYER_KEY: hexKey(),
    BINDING_SIGNER_KEY_REF: "env:TEST_SIGNER_KEY",
    TEST_SIGNER_KEY: hexKey(),
    TENANT_KEY_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    IDENTITY_COMMITMENT_KEY: randomBytes(32).toString("base64"),
    APPROVAL_WEB_ORIGIN: "https://app.passround.test",
    WEBAUTHN_RP_ID: "passround.test",
    ...over,
  };
}

function problems(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
}

describe("server config on Base", () => {
  it("accepts a complete Base Sepolia env", () => {
    expect(problems(sepoliaEnv())).toEqual([]);
    const c = loadConfig(sepoliaEnv());
    expect(c.chainId).toBe(84532n);
    expect(c.sponsorship).toBe(true);
  });

  it("requires gas sponsorship on Base (the paymaster is always on)", () => {
    expect(problems(sepoliaEnv({ SPONSOR_GAS: "false" }))).toContain(
      "SPONSOR_GAS must be true on Base: gas is always sponsored",
    );
    expect(problems(sepoliaEnv({ SPONSOR_GAS: "true", PAYMASTER_ADDRESS: undefined }))).toContain(
      "SPONSOR_GAS=true needs PAYMASTER_ADDRESS",
    );
  });

  it("reads Base-named chain settings and refuses a wrong chain id", () => {
    expect(problems(sepoliaEnv({ BASE_CHAIN_ID: undefined }))).toContain("BASE_CHAIN_ID is required");
    expect(problems(sepoliaEnv({ BASE_CHAIN_ID: "8453" }))).toContain("BASE_CHAIN_ID must be 84532 for base-sepolia");
    expect(problems(sepoliaEnv({ BASE_RPC_URL_PRIMARY: undefined }))).toContain("BASE_RPC_URL_PRIMARY is required");
  });

  it("requires https RPC URLs on Base", () => {
    expect(problems(sepoliaEnv({ BASE_RPC_URL_PRIMARY: "http://plain.test" }))).toContain(
      "BASE_RPC_URL_PRIMARY must be https on Base",
    );
    expect(problems(sepoliaEnv({ BASE_RPC_URL_SECONDARY: "http://plain.test" }))).toContain(
      "BASE_RPC_URL_SECONDARY must be https on Base",
    );
  });

  it("refuses a non-canonical EntryPoint", () => {
    expect(problems(sepoliaEnv({ ENTRYPOINT_ADDRESS: A(0x99) }))).toEqual([
      expect.stringContaining("ENTRYPOINT_ADDRESS must be the canonical EntryPoint v0.8"),
    ]);
  });

  it("reads an optional Builder Code and refuses a malformed one", () => {
    expect(loadConfig(sepoliaEnv()).builderCode).toBeNull();
    expect(loadConfig(sepoliaEnv({ BUILDER_CODE: "bc_passround" })).builderCode).toBe("bc_passround");
    expect(problems(sepoliaEnv({ BUILDER_CODE: "bad code" }))).toContain(
      "BUILDER_CODE must be 1-64 letters, digits or underscores",
    );
  });

  it("has no gas-in-the-asset setting left", () => {
    expect(Object.keys(loadConfig(sepoliaEnv()))).not.toContain("nativeGasIsUsdc");
  });
});

describe("gift settings", () => {
  const gifts = (over: Record<string, string | undefined> = {}) =>
    sepoliaEnv({
      GIFT_VAULT_ADDRESS: A(0xf5),
      GIFT_ASSETS: `PRTST:${A(0xb2)}`,
      GIFT_VAULT_START_BLOCK: "123",
      COMPLIANCE_SIGNER_KEY_REF: "env:TEST_COMPLIANCE_KEY",
      TEST_COMPLIANCE_KEY: hexKey(),
      IDENTITY_SALT: hexKey(),
      GIFT_INTERNAL_TOKEN: "t".repeat(40),
      PUBLIC_BASE_URL: "https://app.passround.test/",
      EDGE_SHARED_SECRET: "e".repeat(40),
      ...over,
    });

  it("are off without a gift vault", () => {
    expect(loadConfig(sepoliaEnv()).gifts).toBeNull();
  });

  it("read the vault, assets, signer and rules", () => {
    const g = loadConfig(gifts()).gifts!;
    expect(g.vault.toLowerCase()).toBe(A(0xf5));
    expect(g.assets).toEqual([{ symbol: "PRTST", address: expect.stringMatching(/^0x/) }]);
    expect(g.startBlock).toBe(123n);
    expect(g.excludedCountries).toEqual(["US", "GB", "CU", "IR", "KP", "SY"]);
    expect(g.allowUnknownSignal).toBe(false);
    expect(g.countrySignal).toBe("cloudflare");
    expect(g.publicBaseUrl).toBe("https://app.passround.test");
    expect(g.challengeKey).toMatch(/^0x[0-9a-f]{64}$/);
    expect(g.challengeKey).not.toBe(g.identitySalt);
  });

  it.each([
    [{ GIFT_ASSETS: "PRTST" }, "GIFT_ASSETS must be SYMBOL:0xaddress pairs separated by commas"],
    [{ COMPLIANCE_SIGNER_KEY_REF: undefined }, "COMPLIANCE_SIGNER_KEY_REF is required for gifts"],
    [{ IDENTITY_SALT: "0x1234" }, "IDENTITY_SALT must be 32 random bytes as 0x-prefixed hex"],
    [{ GIFT_INTERNAL_TOKEN: "short" }, "GIFT_INTERNAL_TOKEN must be at least 32 characters"],
    [{ EXCLUDED_COUNTRIES: "US,XX" }, "EXCLUDED_COUNTRIES must be ISO 3166-1 alpha-2 codes separated by commas"],
    [{ ALLOW_UNKNOWN_SIGNAL: "maybe" }, "ALLOW_UNKNOWN_SIGNAL must be true or false"],
    [{ PUBLIC_BASE_URL: "http://plain.test" }, "PUBLIC_BASE_URL must be https on Base"],
    [
      { EDGE_SHARED_SECRET: undefined },
      "EDGE_SHARED_SECRET (32+ characters) is required with COUNTRY_SIGNAL_SOURCE=cloudflare",
    ],
  ])("refuse %j", (over, message) => {
    expect(problems(gifts(over))).toContain(message);
  });

  it("cap gas fees at Base levels by default, and let the env set the caps", () => {
    // Base base fee is about 0.005 gwei; the old Arc defaults (200 gwei) would let a spike drain the deposit.
    expect(loadConfig(gifts()).gas).toEqual({
      mode: "CHAIN",
      maxFeePerGasCap: 100_000_000n,
      maxPriorityFeePerGasCap: 10_000_000n,
    });
    expect(
      loadConfig(gifts({ GAS_MAX_FEE_PER_GAS_WEI: "50000000", GAS_MAX_PRIORITY_FEE_PER_GAS_WEI: "2000000" })).gas,
    ).toEqual({ mode: "CHAIN", maxFeePerGasCap: 50_000_000n, maxPriorityFeePerGasCap: 2_000_000n });
  });

  it("hand the server's gas policy to the gift services", async () => {
    const { buildGiftRuntime } = await import("../src/gift-runtime.ts");
    const c = loadConfig(gifts());
    const rt = buildGiftRuntime({
      config: c.gifts!,
      pool: {} as never,
      tenantId: c.tenantId,
      chain: { id: 84532 } as never,
      rpcUrl: "https://base-sepolia.example-rpc.test",
      chainId: 84532n,
      local: false,
      relayerKey: hexKey() as never,
      addresses: { entryPoint: A(0xe0) as never, factory: A(0xf1) as never, paymaster: A(0xf2) as never },
      rp: { origin: "https://app.passround.test", rpId: "passround.test" },
      builderCode: null,
      explorer: "https://sepolia.basescan.org",
      log: () => {},
      gas: c.gas,
    });
    expect(rt.deps.gas).toEqual(c.gas);
  });

  it("refuse a compliance signer that is the relayer key, without printing it", () => {
    const env = gifts();
    env.TEST_COMPLIANCE_KEY = env.TEST_RELAYER_KEY;
    const p = problems(env);
    expect(p).toContain("the compliance signer must be its own key (not the relayer or binding signer)");
    expect(JSON.stringify(p)).not.toContain(env.TEST_RELAYER_KEY!.slice(2));
  });
});

describe("claim principal header (M06)", () => {
  it("accepts only a token signed for the gift in the path", async () => {
    const { headerPrincipal } = await import("../src/gift-runtime.ts");
    const { signClaimPrincipal } = await import("@passround/gifts");
    const key = `0x${"3c".repeat(32)}` as const;
    const giftId = `0x${"ab".repeat(32)}` as const;
    const token = signClaimPrincipal(key, giftId, { channel: "telegram", platformUserId: "42", chatRef: "-1" }, 60);
    const resolve = headerPrincipal(key);
    const req = (t: string | undefined, id: string) =>
      ({ headers: t ? { "passround-claim": t } : {}, params: { giftId: id } }) as never;
    expect(await resolve(req(token, giftId))).toEqual({ channel: "telegram", platformUserId: "42", chatRef: "-1" });
    expect(await resolve(req(token, `0x${"cd".repeat(32)}`))).toBeNull();
    expect(await resolve(req(undefined, giftId))).toBeNull();
    expect(await resolve(req(`${token}x`, giftId))).toBeNull();
  });
});

describe("M08 gift channels", () => {
  it("are off by default and need their credentials when switched on", () => {
    expect(loadConfig(sepoliaEnv()).giftChannels).toEqual({ discord: null, line: null });
    const on = loadConfig(
      sepoliaEnv({
        GIFTS_DISCORD_ENABLED: "true",
        DISCORD_PUBLIC_KEY: "ab".repeat(32),
        DISCORD_BOT_TOKEN: "discord-bot-token",
        GIFTS_LINE_ENABLED: "true",
        LINE_CHANNEL_SECRET: "line-secret",
        LINE_CHANNEL_ACCESS_TOKEN: "line-token",
      }),
    ).giftChannels;
    expect(on.discord).toMatchObject({ publicKey: "ab".repeat(32), apiBase: "https://discord.com/api/v10" });
    expect(on.line).toMatchObject({ apiBase: "https://api.line.me" });
    expect(() => loadConfig(sepoliaEnv({ GIFTS_DISCORD_ENABLED: "true", DISCORD_PUBLIC_KEY: "nope" }))).toThrow(
      ConfigError,
    );
  });
});
