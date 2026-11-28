// LOCAL chain harness: pinned anvil process, deterministic deployment of the Passround stack,
// passkey smart accounts and a fault-injectable bundler/relayer. Everything here is local
// development evidence only; it is never Base Sepolia or mainnet evidence.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  custom,
  getAddress,
  http,
  parseEther,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  type Account,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ClaimVaultArtifact,
  ClaimVaultV3Artifact,
  DevTokenArtifact,
  EntryPointArtifact,
  PasskeyAccountArtifact,
  PasskeyAccountFactoryArtifact,
  PassroundVaultArtifact,
  RecipientBindingRegistryArtifact,
  SponsorPaymasterArtifact,
} from "./generated/contracts.ts";
import { sponsorGasCaps, USEROP_TUPLE, userOpHash, type PackedUserOperation } from "./userop.ts";
import type { PasskeyPublicKey } from "./webauthn.ts";

/** Anvil's published development keys (test values only; they hold no real funds anywhere). */
export const ANVIL_KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  governance: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  guardian: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  relayer: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  /** Signs gift claim tickets and verdicts on the local chain (M04). */
  compliance: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
} as const satisfies Record<string, Hex>;

export const LOCAL_CHAIN_ID = 31337;

export function localChain(rpcUrl: string): Chain {
  return {
    id: LOCAL_CHAIN_ID,
    name: "anvil-local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  };
}

export interface Anvil {
  rpcUrl: string;
  stop(): Promise<void>;
}

/**
 * Starts a private anvil chain. Anvil binds the port itself (`--port 0` by default) and the RPC URL is
 * read from that process's own "Listening on" line, so the URL can only ever point at the chain this
 * call started. The previous approach (pick a free port, close it, spawn anvil on it, then probe the
 * port) had two defects that let parallel test files share one chain: two files could be handed the
 * same port, and when the second anvil then failed to bind ("Address already in use") the readiness
 * probe was answered by the first file's anvil. The second file then ran silently on the first file's
 * chain and failed with "HTTP request failed" as soon as that file stopped its anvil.
 *
 * `port` is for tests of this function: an explicit port that is already taken must reject, never
 * hand back someone else's chain.
 *
 * `timestamp` (unix seconds) starts the chain clock there instead of now. `pnpm dev:local` starts it in
 * the past so a later governance time jump lands the chain back on the real clock the server signs with.
 */
export async function startAnvil(opts: { port?: number; timestamp?: number } = {}): Promise<Anvil> {
  const exe = join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    ".tools",
    "foundry",
    process.platform === "win32" ? "anvil.exe" : "anvil",
  );
  if (!existsSync(exe)) throw new Error("pinned anvil not found; run `pnpm bootstrap`");
  // Not --silent: --silent also suppresses the "Listening on" line this function relies on.
  const proc: ChildProcess = spawn(
    exe,
    [
      "--port",
      String(opts.port ?? 0),
      "--chain-id",
      String(LOCAL_CHAIN_ID),
      "--hardfork",
      "cancun",
      ...(opts.timestamp === undefined ? [] : ["--timestamp", String(opts.timestamp)]),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const keepTail = (d: Buffer) => {
    output = (output + d.toString("utf8")).slice(-4096);
  };
  proc.stderr!.on("data", keepTail);

  const port = await new Promise<number>((resolve, reject) => {
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      proc.stdout!.off("data", onData);
      proc.off("exit", onExit);
      proc.off("error", onError);
      fn();
    };
    const onData = (d: Buffer) => {
      keepTail(d);
      const m = /Listening on [^\s:]+:(\d+)/.exec(output);
      if (m) settle(() => resolve(Number(m[1])));
    };
    const onExit = (code: number | null, signal: string | null) =>
      settle(() =>
        reject(
          new Error(`anvil exited before listening (code ${code}, signal ${signal}): ${output.trim().slice(-500)}`),
        ),
      );
    const onError = (e: Error) => settle(() => reject(e));
    const timer = setTimeout(
      () =>
        settle(() => {
          proc.kill();
          reject(new Error(`anvil did not start within 30s: ${output.trim().slice(-500)}`));
        }),
      30_000,
    );
    proc.stdout!.on("data", onData);
    proc.once("exit", onExit);
    proc.once("error", onError);
  });
  // Keep draining anvil's per-request log so it can never block on a full pipe.
  proc.stdout!.resume();
  proc.stderr!.off("data", keepTail).resume();

  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const rpcUrl = `http://127.0.0.1:${port}`;
  const chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  if (chainId !== LOCAL_CHAIN_ID) {
    proc.kill();
    throw new Error(`anvil on ${rpcUrl} reports chain ${chainId}, expected ${LOCAL_CHAIN_ID}`);
  }
  return {
    rpcUrl,
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill();
        await exited;
      }
    },
  };
}

export interface LocalStack {
  rpcUrl: string;
  chain: Chain;
  chainId: bigint;
  publicClient: PublicClient;
  deployer: WalletClient<Transport, Chain, Account>;
  governance: WalletClient<Transport, Chain, Account>;
  guardian: WalletClient<Transport, Chain, Account>;
  relayer: WalletClient<Transport, Chain, Account>;
  addresses: {
    entryPoint: Address;
    usdc: Address;
    registry: Address;
    vault: Address;
    paymaster: Address;
    factory: Address;
    /** PassroundVault (M03) with the DevToken enabled as its asset. */
    giftVault: Address;
  };
}

export interface StackParams {
  tenantCommitment: Hex;
  bindingSigner: Address;
  caps?: { maxPerIntent: bigint; maxOutstanding: bigint; maxEpoch: bigint; epochSeconds: bigint };
  /** "v3" deploys ClaimVaultV3 (DR-0015: a timelocked channel allowlist). Default "v1". */
  vault?: "v1" | "v3";
  /** Gift vault caps for the DevToken (raw 8-decimal units). */
  giftCaps?: { maxPerSlot: bigint; maxGiftTotal: bigint; maxSenderOpen: bigint; maxAssetOpen: bigint };
}

/** Default local gift caps: 10 / 25 / 50 / 300 DevToken shares (02-TDD.md 3.5 shape). */
export const LOCAL_GIFT_CAPS = {
  maxPerSlot: 10n * 10n ** 8n,
  maxGiftTotal: 25n * 10n ** 8n,
  maxSenderOpen: 50n * 10n ** 8n,
  maxAssetOpen: 300n * 10n ** 8n,
} as const;

function wallet(rpcUrl: string, chain: Chain, key: Hex) {
  return createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(rpcUrl) });
}

async function deploy(
  stack: Pick<LocalStack, "publicClient" | "deployer">,
  artifact: { abi: readonly unknown[]; bytecode: string },
  args: unknown[],
) {
  const hash = await stack.deployer.deployContract({
    abi: artifact.abi as never,
    bytecode: artifact.bytecode as Hex,
    args: args as never,
  });
  const r = await stack.publicClient.waitForTransactionReceipt({ hash });
  if (!r.contractAddress) throw new Error("deployment failed");
  return getAddress(r.contractAddress);
}

export async function deployLocalStack(rpcUrl: string, p: StackParams): Promise<LocalStack> {
  const chain = localChain(rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
  const deployer = wallet(rpcUrl, chain, ANVIL_KEYS.deployer);
  const governance = wallet(rpcUrl, chain, ANVIL_KEYS.governance);
  const guardian = wallet(rpcUrl, chain, ANVIL_KEYS.guardian);
  const relayer = wallet(rpcUrl, chain, ANVIL_KEYS.relayer);
  const caps = p.caps ?? {
    maxPerIntent: 1_000_000_000n,
    maxOutstanding: 5_000_000_000n,
    maxEpoch: 10_000_000_000n,
    epochSeconds: 86_400n,
  };
  const base = { publicClient, deployer };
  const entryPoint = await deploy(base, EntryPointArtifact, []);
  const usdc = await deploy(base, DevTokenArtifact, []);
  const registry = await deploy(base, RecipientBindingRegistryArtifact, [
    p.tenantCommitment,
    governance.account.address,
    p.bindingSigner,
  ]);
  const vault = await deploy(base, p.vault === "v3" ? ClaimVaultV3Artifact : ClaimVaultArtifact, [
    registry,
    p.tenantCommitment,
    usdc,
    caps.maxPerIntent,
    caps.maxOutstanding,
    caps.maxEpoch,
    caps.epochSeconds,
    guardian.account.address,
    governance.account.address,
  ]);
  const paymaster = await deploy(base, SponsorPaymasterArtifact, [entryPoint, sponsorGasCaps()]);
  const factory = await deploy(base, PasskeyAccountFactoryArtifact, [entryPoint]);
  const caps2 = p.giftCaps ?? LOCAL_GIFT_CAPS;
  const giftVault = await deploy(base, PassroundVaultArtifact, [
    governance.account.address,
    privateKeyToAccount(ANVIL_KEYS.compliance).address,
    [{ asset: usdc, config: { enabled: true, ...caps2 } }],
  ]);
  const dep = await deployer.writeContract({
    address: paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "deposit",
    value: parseEther("100"),
  });
  await publicClient.waitForTransactionReceipt({ hash: dep });
  // DR-0020: only the relayer may submit sponsored operations.
  const bundler = await deployer.writeContract({
    address: paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "setBundler",
    args: [relayer.account.address, true],
  });
  await publicClient.waitForTransactionReceipt({ hash: bundler });
  // M04: the paymaster sponsors only calls to the vaults and approve(vault) on the asset.
  for (const [functionName, target] of [
    ["setCallTarget", vault],
    ["setCallTarget", giftVault],
    ["setApproveToken", usdc],
  ] as const) {
    const h = await deployer.writeContract({
      address: paymaster,
      abi: SponsorPaymasterArtifact.abi,
      functionName,
      args: [target, true],
    });
    await publicClient.waitForTransactionReceipt({ hash: h });
  }
  return {
    rpcUrl,
    chain,
    chainId: BigInt(LOCAL_CHAIN_ID),
    publicClient,
    deployer,
    governance,
    guardian,
    relayer,
    addresses: { entryPoint, usdc, registry, vault, paymaster, factory, giftVault },
  };
}

export async function deployPasskeyAccount(
  stack: LocalStack,
  key: PasskeyPublicKey,
  ethFunding = parseEther("5"),
): Promise<Address> {
  const addr = await deploy(stack, PasskeyAccountArtifact, [stack.addresses.entryPoint, key.qx, key.qy]);
  const h = await stack.deployer.sendTransaction({ to: addr, value: ethFunding });
  await stack.publicClient.waitForTransactionReceipt({ hash: h });
  return addr;
}

export async function mintUsdc(stack: LocalStack, to: Address, amount: bigint): Promise<void> {
  const h = await stack.deployer.writeContract({
    address: stack.addresses.usdc,
    abi: DevTokenArtifact.abi,
    functionName: "mint",
    args: [to, amount],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: h });
}

export async function usdcBalance(stack: LocalStack, who: Address): Promise<bigint> {
  return (await stack.publicClient.readContract({
    address: stack.addresses.usdc,
    abi: DevTokenArtifact.abi,
    functionName: "balanceOf",
    args: [who],
  })) as bigint;
}

export async function increaseTime(stack: LocalStack, seconds: number): Promise<void> {
  await stack.publicClient.request({ method: "evm_increaseTime" as never, params: [seconds] as never });
  await stack.publicClient.request({ method: "evm_mine" as never, params: [] as never });
}

export async function setAutomine(stack: LocalStack, on: boolean): Promise<void> {
  await stack.publicClient.request({ method: "evm_setAutomine" as never, params: [on] as never });
}

export async function mine(stack: LocalStack): Promise<void> {
  await stack.publicClient.request({ method: "evm_mine" as never, params: [] as never });
}

// ------------------------------------------------------------------ bundler

export type RelayFault =
  | "NONE"
  /** Broadcast succeeds, then the response is lost (timeout). */
  | "DROP_RESPONSE_AFTER_BROADCAST"
  /** Provider rejects before broadcast: a definite non-submission. */
  | "REJECT_BEFORE_BROADCAST"
  /** Provider claims failure although the transaction was broadcast. */
  | "FALSE_FAILURE_AFTER_BROADCAST";

/** The submission may or may not have reached the chain. `txHash` is set when it is known before sending. */
export class RelayTimeoutError extends Error {
  readonly kind = "AMBIGUOUS";
  constructor(
    message: string,
    readonly txHash: Hex | null = null,
  ) {
    super(message);
  }
}
export class RelayRejectedError extends Error {
  readonly kind = "DEFINITE_NO_BROADCAST";
}
/** The transaction was mined and reverted: it moved nothing, and its hash is known. */
export class RelayRevertedError extends Error {
  readonly kind = "MINED_REVERTED";
  constructor(
    message: string,
    readonly txHash: Hex,
  ) {
    super(message);
  }
}

/**
 * Local bundler boundary: relays the exact, byte-identical signed UserOperation through
 * EntryPoint.handleOps from a relayer EOA. It never alters any field of the envelope.
 */
export class LocalBundler {
  fault: RelayFault = "NONE";
  relayed: Hex[] = [];

  constructor(readonly stack: LocalStack) {}

  hashOf(op: PackedUserOperation): Hex {
    return userOpHash(op, this.stack.addresses.entryPoint, this.stack.chainId);
  }

  async relay(op: PackedUserOperation): Promise<{ userOpHash: Hex; txHash: Hex }> {
    const fault = this.fault;
    if (fault === "REJECT_BEFORE_BROADCAST")
      throw new RelayRejectedError("bundler rejected the operation before broadcast");
    const txHash = await this.stack.relayer.writeContract({
      address: this.stack.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      functionName: "handleOps",
      args: [[op], this.stack.relayer.account.address],
      gas: 8_000_000n,
    });
    this.relayed.push(txHash);
    if (fault === "DROP_RESPONSE_AFTER_BROADCAST") throw new RelayTimeoutError("relay response lost after broadcast");
    if (fault === "FALSE_FAILURE_AFTER_BROADCAST")
      throw new RelayTimeoutError("provider reported failure after broadcast");
    return { userOpHash: this.hashOf(op), txHash };
  }
}

/** Typed handleOps input check (keeps the tuple definition referenced for consumers). */
export const HANDLE_OPS_INPUT = [{ type: "tuple[]", components: USEROP_TUPLE.components }] as const;

// --------------------------------------------------- fault-injectable RPC

export type RpcFault = "NONE" | "HIDE_RECEIPTS" | "TIMEOUT" | "MALFORMED_LOGS";

/** Wraps a real RPC endpoint and lets tests make it lag, time out, or return malformed data. */
export function faultyTransport(rpcUrl: string, state: { fault: RpcFault }): Transport {
  const inner = http(rpcUrl)({ chain: undefined });
  return custom({
    async request({ method, params }) {
      if (state.fault === "TIMEOUT") throw new Error("rpc timeout (injected)");
      const result = await inner.request({ method, params } as never);
      if (state.fault === "HIDE_RECEIPTS" && method === "eth_getTransactionReceipt") return null;
      if (state.fault === "HIDE_RECEIPTS" && method === "eth_getLogs") return [];
      if (state.fault === "MALFORMED_LOGS" && method === "eth_getTransactionReceipt" && result) {
        return { ...(result as object), logs: [] };
      }
      return result;
    },
  });
}
