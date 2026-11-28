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
