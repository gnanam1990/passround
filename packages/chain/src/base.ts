// Base networks (02-TDD.md 5, M04): chain ids, the canonical EntryPoint, public and sequencer endpoints, and the
// checked deployment file (`deployments/<network>.json`) the server and scripts read addresses from.
import { getAddress, isAddress, isHex, zeroAddress, type Address, type Chain, type Hex } from "viem";

/** Canonical ERC-4337 EntryPoint v0.8 (CREATE2). Code present on Base and Base Sepolia (M01, docs/SPIKES.md S2). */
const ENTRYPOINT_V08 = getAddress("0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108");

export const BASE_SEPOLIA = {
  name: "base-sepolia",
  label: "Base Sepolia",
  chainId: 84532n,
  entryPoint: ENTRYPOINT_V08,
  explorer: "https://sepolia.basescan.org",
  /** Rate-limited public endpoint: a fallback only (it refuses eth_getLogs under load, M01). */
  publicRpc: "https://sepolia.base.org",
  /** Sends transactions straight to the sequencer (no reads). */
  sequencerUrl: "https://sepolia-sequencer.base.org",
  /** Conservative log window; the provider's own limit may be larger. */
  maxLogRangeBlocks: 5_000n,
} as const;

export const BASE_MAINNET = {
  name: "base-mainnet",
  label: "Base",
  chainId: 8453n,
  entryPoint: ENTRYPOINT_V08,
  explorer: "https://basescan.org",
  publicRpc: "https://mainnet.base.org",
  sequencerUrl: "https://mainnet-sequencer.base.org",
  maxLogRangeBlocks: 5_000n,
} as const;

export type BaseNetwork = typeof BASE_SEPOLIA | typeof BASE_MAINNET;

export class BaseConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Base config: ${problems.join("; ")}`);
    this.name = "BaseConfigError";
  }
}

/** The Base network for a chain id, or null. */
export function baseNetwork(chainId: bigint): BaseNetwork | null {
  if (chainId === BASE_SEPOLIA.chainId) return BASE_SEPOLIA;
  if (chainId === BASE_MAINNET.chainId) return BASE_MAINNET;
  return null;
}

/** viem chain for a Base network. Gas is ETH (18 decimals). Unknown chain ids are refused. */
export function baseChain(chainId: bigint, rpcUrl: string): Chain {
  const network = baseNetwork(chainId);
  if (!network) throw new BaseConfigError([`chain id ${chainId} is not a Base chain`]);
  return {
    id: Number(chainId),
    name: network.label,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "BaseScan", url: network.explorer } },
  };
}

export interface DeployedAsset {
  symbol: string;
  address: Address;
}

/** `deployments/<network>.json`, written by `contracts/script/DeployBase.s.sol` and checked here before use. */
export interface BaseDeployment {
  chainId: bigint;
  network: BaseNetwork["name"];
  entryPoint: Address;
  factory: Address;
  paymaster: Address;
  vault: Address;
  assets: DeployedAsset[];
  deployedAt: string;
  txs: Record<string, Hex>;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Validates a parsed deployment file (untrusted input: every field is checked). */
export function parseDeployment(raw: unknown): BaseDeployment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new BaseConfigError(["deployment is not a JSON object"]);
  const r = raw as Record<string, unknown>;
  const problems: string[] = [];
  const address = (name: string, v: unknown): Address => {
    if (typeof v !== "string" || !isAddress(v, { strict: false }) || getAddress(v) === zeroAddress) {
      problems.push(`${name} must be a non-zero address`);
      return zeroAddress;
    }
    return getAddress(v);
  };
  const chainId = typeof r.chainId === "number" && Number.isSafeInteger(r.chainId) ? BigInt(r.chainId) : -1n;
  const network = baseNetwork(chainId);
  if (!network) problems.push(`chainId ${String(r.chainId)} is not a Base chain`);
  if (r.network !== "base-sepolia" && r.network !== "base-mainnet")
    problems.push("network must be base-sepolia or base-mainnet");
  else if (network && r.network !== network.name) problems.push(`network ${r.network} does not match chainId`);
  const entryPoint = address("entryPoint", r.entryPoint);
  if (entryPoint !== zeroAddress && entryPoint !== ENTRYPOINT_V08)
    problems.push(`entryPoint must be the canonical EntryPoint v0.8 ${ENTRYPOINT_V08}`);
  const factory = address("factory", r.factory);
  const paymaster = address("paymaster", r.paymaster);
  const vault = address("vault", r.vault);
  const assets: DeployedAsset[] = [];
  if (!Array.isArray(r.assets) || r.assets.length === 0) problems.push("assets must list at least one asset");
  else
    for (const [i, a] of r.assets.entries()) {
      const o = (a ?? {}) as Record<string, unknown>;
      if (typeof o.symbol !== "string" || !/^[A-Za-z0-9.]{1,16}$/.test(o.symbol))
        problems.push(`assets[${i}].symbol is invalid`);
      assets.push({ symbol: String(o.symbol), address: address(`assets[${i}].address`, o.address) });
    }
  if (typeof r.deployedAt !== "string" || !ISO_UTC.test(r.deployedAt))
    problems.push("deployedAt must be an ISO-8601 UTC time");
  const txs: Record<string, Hex> = {};
  if (r.txs !== undefined) {
    if (!r.txs || typeof r.txs !== "object") problems.push("txs must be an object");
    else
      for (const [k, v] of Object.entries(r.txs as Record<string, unknown>)) {
        if (typeof v !== "string" || !isHex(v) || v.length !== 66) problems.push(`txs.${k} is not a transaction hash`);
        else txs[k] = v;
      }
  }
  if (problems.length) throw new BaseConfigError(problems);
  return {
    chainId,
    network: network!.name,
    entryPoint,
    factory,
    paymaster,
    vault,
    assets,
    deployedAt: r.deployedAt as string,
    txs,
  };
}

export interface BaseConfigInput {
  chainId: bigint;
  rpcPrimary: string;
  /** A second, independent provider; the public endpoint is used when absent. */
  rpcSecondary?: string;
  deployment: BaseDeployment;
  /** Mainnet is refused unless the release is authorized (M09). */
  mainnetAuthorized?: boolean;
}

export interface BaseConfig {
  network: BaseNetwork;
  rpcUrls: [string, string];
  sequencerUrl: string;
  deployment: BaseDeployment;
}

/** Checks a chain config before anything relies on it; every problem is reported at once. */
export function loadBaseConfig(input: BaseConfigInput): BaseConfig {
  const problems: string[] = [];
  const network = baseNetwork(input.chainId);
  if (!network) problems.push(`chain id ${input.chainId} is not a Base chain`);
  if (network === BASE_MAINNET && !input.mainnetAuthorized)
    problems.push("Base mainnet is refused until the mainnet release is authorized");
  const https = (name: string, v: string | undefined, required: boolean) => {
    if (!v) {
      if (required) problems.push(`${name} is required`);
      return;
    }
    if (!/^https:\/\/\S+$/.test(v)) problems.push(`${name} must be an https URL`);
  };
  https("rpcPrimary", input.rpcPrimary, true);
  https("rpcSecondary", input.rpcSecondary, false);
  if (input.deployment.chainId !== input.chainId)
    problems.push(`the deployment is for ${input.deployment.chainId}, not ${input.chainId}`);
  if (problems.length) throw new BaseConfigError(problems);
  return {
    network: network!,
    rpcUrls: [input.rpcPrimary, input.rpcSecondary || network!.publicRpc],
    sequencerUrl: network!.sequencerUrl,
    deployment: input.deployment,
  };
}
