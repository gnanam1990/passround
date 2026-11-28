// M04 config tests: Base chain ids only, required addresses per environment, deployment files checked before use.
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import {
  BASE_MAINNET,
  BASE_SEPOLIA,
  BaseConfigError,
  baseChain,
  baseNetwork,
  loadBaseConfig,
  parseDeployment,
  type BaseConfigInput,
} from "../src/index.ts";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

const deployment = {
  chainId: 84532,
  network: "base-sepolia",
  entryPoint: BASE_SEPOLIA.entryPoint,
  factory: A(0xf1),
  paymaster: A(0xf2),
  vault: A(0xf3),
  assets: [{ symbol: "PRTST", address: A(0xb2) }],
  deployedAt: "2026-12-07T10:00:00Z",
  txs: { vault: `0x${"ab".repeat(32)}` },
};

const input = (over: Partial<BaseConfigInput> = {}): BaseConfigInput => ({
  chainId: 84532n,
  rpcPrimary: "https://base-sepolia.example-rpc.test/v1/key",
  rpcSecondary: "https://sepolia.base.org",
  deployment: parseDeployment(deployment),
  ...over,
});

describe("Base networks", () => {
  it("knows only Base mainnet and Base Sepolia", () => {
    expect(baseNetwork(8453n)).toBe(BASE_MAINNET);
    expect(baseNetwork(84532n)).toBe(BASE_SEPOLIA);
    expect(baseNetwork(1n)).toBeNull();
    expect(baseNetwork(10n)).toBeNull();
  });

  it("uses the canonical EntryPoint v0.8 on both", () => {
    expect(BASE_MAINNET.entryPoint).toBe("0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108");
    expect(BASE_SEPOLIA.entryPoint).toBe(BASE_MAINNET.entryPoint);
  });

  it("has public fallback RPCs and sequencer endpoints", () => {
    expect(BASE_SEPOLIA.publicRpc).toBe("https://sepolia.base.org");
    expect(BASE_MAINNET.publicRpc).toBe("https://mainnet.base.org");
    expect(BASE_SEPOLIA.sequencerUrl).toBe("https://sepolia-sequencer.base.org");
    expect(BASE_MAINNET.sequencerUrl).toBe("https://mainnet-sequencer.base.org");
  });

  it("baseChain pays gas in ETH and refuses unknown chains", () => {
    const c = baseChain(84532n, "https://sepolia.base.org");
    expect(c.nativeCurrency).toEqual({ name: "Ether", symbol: "ETH", decimals: 18 });
    expect(c.name).toBe("Base Sepolia");
    expect(() => baseChain(1n, "https://x.test")).toThrow(BaseConfigError);
  });
});

describe("parseDeployment", () => {
  it("accepts a well-formed file and checksums addresses", () => {
    const mixed = "0xb20000000000000000000078ee7ce2fe4908108c";
    const d = parseDeployment({ ...deployment, vault: mixed });
    expect(d.vault).toBe(getAddress(mixed));
    expect(d.vault).not.toBe(mixed);
    expect(d.assets[0]!.symbol).toBe("PRTST");
    expect(d.chainId).toBe(84532n);
  });

  it.each([
    ["chainId", { chainId: 1 }],
    ["network name", { network: "base-goerli" }],
    ["network that does not match the chain id", { network: "base-mainnet" }],
    ["vault", { vault: "0x1234" }],
    ["zero factory", { factory: A(0) }],
    ["missing paymaster", { paymaster: undefined }],
    ["entryPoint", { entryPoint: A(0x99) }],
    ["empty assets", { assets: [] }],
    ["asset symbol", { assets: [{ symbol: "bad symbol!", address: A(1) }] }],
    ["deployedAt", { deployedAt: "yesterday" }],
    ["tx hash", { txs: { vault: "0x12" } }],
  ])("refuses a bad %s", (_label, patch) => {
    expect(() => parseDeployment({ ...deployment, ...patch })).toThrow(BaseConfigError);
  });

  it("refuses non-objects", () => {
    expect(() => parseDeployment(null)).toThrow(BaseConfigError);
    expect(() => parseDeployment("{}")).toThrow(BaseConfigError);
  });
});

describe("loadBaseConfig", () => {
  it("builds a Sepolia config with the deployment", () => {
    const c = loadBaseConfig(input());
    expect(c.network).toBe(BASE_SEPOLIA);
    expect(c.rpcUrls).toEqual(["https://base-sepolia.example-rpc.test/v1/key", "https://sepolia.base.org"]);
    expect(c.sequencerUrl).toBe(BASE_SEPOLIA.sequencerUrl);
    expect(c.deployment.vault).toBe(getAddress(A(0xf3)));
  });

  it("falls back to the public RPC when there is no secondary", () => {
    expect(loadBaseConfig(input({ rpcSecondary: undefined })).rpcUrls[1]).toBe("https://sepolia.base.org");
  });

  it("refuses an unknown chain id", () => {
    expect(() => loadBaseConfig(input({ chainId: 1n }))).toThrow(/not a Base chain/);
  });

  it("refuses a deployment for another chain", () => {
    expect(() => loadBaseConfig(input({ chainId: 8453n, mainnetAuthorized: true }))).toThrow(/deployment is for 84532/);
  });

  it("refuses mainnet unless the release is authorized", () => {
    const main = parseDeployment({ ...deployment, chainId: 8453, network: "base-mainnet" });
    expect(() => loadBaseConfig(input({ chainId: 8453n, deployment: main }))).toThrow(/mainnet/);
    expect(loadBaseConfig(input({ chainId: 8453n, deployment: main, mainnetAuthorized: true })).network).toBe(
      BASE_MAINNET,
    );
  });

  it("requires https RPC URLs", () => {
    expect(() => loadBaseConfig(input({ rpcPrimary: "http://plain.test" }))).toThrow(/https/);
    expect(() => loadBaseConfig(input({ rpcPrimary: "" }))).toThrow(/rpcPrimary/);
  });

  it("collects every problem in one error", () => {
    try {
      loadBaseConfig(input({ chainId: 1n, rpcPrimary: "ftp://x" }));
      expect.unreachable();
    } catch (e) {
      expect((e as BaseConfigError).problems.length).toBeGreaterThanOrEqual(2);
    }
  });
});
