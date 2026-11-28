// The Sepolia runner refuses a bad environment or a deployment for another network before touching the chain,
// and never puts a key value in an error message.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDeployment } from "../src/index.ts";
import { checkDeploymentOnChain, loadRunEnv, loadSepoliaDeployment, redact } from "./sepolia-gift-run-lib.ts";

const key = () => `0x${randomBytes(32).toString("hex")}`;
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

const env = (over: Record<string, string | undefined> = {}) => ({
  BASE_SEPOLIA_RPC_URL: "https://base-sepolia.example-rpc.test",
  SEPOLIA_DEPLOYER_PRIVATE_KEY: key(),
  RELAYER_PRIVATE_KEY: key(),
  COMPLIANCE_SIGNER_PRIVATE_KEY: key(),
  ...over,
});

describe("sepolia gift run environment", () => {
  it("accepts three distinct keys and an https RPC", () => {
    const e = loadRunEnv(env({ BUILDER_CODE: "bc_passround" }));
    expect(e.builderCode).toBe("bc_passround");
    expect(loadRunEnv(env()).builderCode).toBeNull();
  });

  it("refuses missing or malformed keys and never echoes a value", () => {
    const bad = "0xnot-a-key-but-a-secret-looking-value";
    let message = "";
    try {
      loadRunEnv(env({ RELAYER_PRIVATE_KEY: bad, SEPOLIA_DEPLOYER_PRIVATE_KEY: undefined }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/RELAYER_PRIVATE_KEY/);
    expect(message).toMatch(/SEPOLIA_DEPLOYER_PRIVATE_KEY/);
    expect(message).not.toContain(bad);
  });

  it("refuses a reused key", () => {
    const k = key();
    expect(() => loadRunEnv(env({ RELAYER_PRIVATE_KEY: k, COMPLIANCE_SIGNER_PRIVATE_KEY: k }))).toThrow(/different/);
  });

  it("refuses a plain-http RPC and a bad Builder Code", () => {
    expect(() => loadRunEnv(env({ BASE_SEPOLIA_RPC_URL: "http://x.test" }))).toThrow(/https/);
    expect(() => loadRunEnv(env({ BUILDER_CODE: "no spaces" }))).toThrow(/BUILDER_CODE/);
  });
});

describe("sepolia deployment file", () => {
  function root(doc: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "passround-deploy-"));
    mkdirSync(join(dir, "deployments"));
    writeFileSync(join(dir, "deployments", "base-sepolia.json"), JSON.stringify(doc));
    return dir;
  }
  const doc = {
    chainId: 84532,
    network: "base-sepolia",
    entryPoint: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    factory: A(0xf1),
    paymaster: A(0xf2),
    vault: A(0xf3),
    assets: [{ symbol: "PRTST", address: A(0xb2) }],
    deployedAt: "2026-12-07T10:00:00Z",
  };

  it("loads a Base Sepolia deployment", () => {
    expect(loadSepoliaDeployment(root(doc)).vault.toLowerCase()).toBe(A(0xf3));
  });

  it("refuses a mainnet deployment saved under the Sepolia name", () => {
    expect(() => loadSepoliaDeployment(root({ ...doc, chainId: 8453, network: "base-mainnet" }))).toThrow(
      /not for Base Sepolia/,
    );
  });
});

describe("error redaction", () => {
  it("removes the RPC URL (and its provider key) from error text", () => {
    const url = "https://base-sepolia.example-rpc.test/v2/SECRETKEY123";
    const msg = `HTTP request failed. URL: ${url} Status: 429`;
    expect(redact(msg, [url])).toBe("HTTP request failed. URL: [redacted] Status: 429");
    expect(redact(msg, [""])).toBe(msg);
  });
});

describe("on-chain deployment check", () => {
  const d = parseDeployment({
    chainId: 84532,
    network: "base-sepolia",
    entryPoint: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    factory: A(0xf1),
    paymaster: A(0xf2),
    vault: A(0xf3),
    assets: [{ symbol: "PRTST", address: A(0xb2) }],
    deployedAt: "2026-12-07T10:00:00Z",
  });
  const deployer = A(0xde) as `0x${string}`;
  const reader = (over: { noCode?: string; owner?: string; target?: boolean; token?: boolean } = {}) => ({
    async getCode({ address }: { address: string }) {
      return address.toLowerCase() === over.noCode ? ("0x" as const) : ("0x6000" as const);
    },
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === "owner") return over.owner ?? deployer;
      if (functionName === "callTargets") return over.target ?? true;
      if (functionName === "approveTokens") return over.token ?? true;
      throw new Error(functionName);
    },
  });

  it("passes for a wired deployment owned by the deployer", async () => {
    await expect(checkDeploymentOnChain(reader(), d, deployer)).resolves.toBeUndefined();
  });

  it.each([
    [{ noCode: A(0xf3) }, /vault .* has no code/],
    [{ owner: A(0x99) }, /not owned by the deployer/],
    [{ target: false }, /calls to the vault/],
    [{ token: false }, /approve on the stock/],
  ])("refuses %j", async (over, re) => {
    await expect(checkDeploymentOnChain(reader(over), d, deployer)).rejects.toThrow(re);
  });
});
