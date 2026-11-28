// Read-only Arc/EVM access used by approval, binding and reconciliation. Every method is an
// observation; callers decide what (if anything) it proves.
import {
  createPublicClient,
  erc20Abi,
  getAddress,
  type Abi,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type Transport,
} from "viem";
import {
  ClaimVaultArtifact,
  EntryPointArtifact,
  PasskeyAccountArtifact,
  RecipientBindingRegistryArtifact,
} from "./generated/contracts.ts";

export interface ChainAddresses {
  entryPoint: Address;
  usdc: Address;
  registry: Address;
  vault: Address;
}

export interface ReaderOptions {
  /** Largest block range per eth_getLogs call (Arc public RPC refuses ~10,000+). Default 5,000. */
  logChunkBlocks?: bigint;
  /** Never scan further back than this many blocks behind the head. Default 500,000. */
  maxLogScanBlocks?: bigint;
}

export class ChainReader {
  readonly client: PublicClient;
  readonly logChunkBlocks: bigint;
  readonly maxLogScanBlocks: bigint;

  constructor(
    transport: Transport,
    readonly addresses: ChainAddresses,
    readonly label = "primary",
    opts: ReaderOptions = {},
  ) {
    this.client = createPublicClient({ transport }) as PublicClient;
    this.logChunkBlocks = opts.logChunkBlocks ?? 5_000n;
    this.maxLogScanBlocks = opts.maxLogScanBlocks ?? 500_000n;
    if (this.logChunkBlocks < 1n) throw new Error("logChunkBlocks must be positive");
  }

  /**
   * Bounded event search: walks [fromBlock, head] in chunks no larger than the provider accepts and
   * returns the matching logs of the first chunk that has any. A start older than maxLogScanBlocks is
   * clamped, so the result can be "not found" but never a false match.
   */
  async scanEvents(params: {
    address: Address;
    abi: Abi;
    eventName: string;
    args?: Record<string, unknown>;
    fromBlock: bigint;
  }): Promise<Log[]> {
    // cacheTime 0: viem caches the block number for seconds by default, which would end the scan early.
    const head = await this.client.getBlockNumber({ cacheTime: 0 });
    let from = params.fromBlock;
    if (head > this.maxLogScanBlocks && from < head - this.maxLogScanBlocks) from = head - this.maxLogScanBlocks;
    while (from <= head) {
      const to = from + this.logChunkBlocks - 1n < head ? from + this.logChunkBlocks - 1n : head;
      const logs = (await this.client.getContractEvents({
        address: params.address,
        abi: params.abi,
        eventName: params.eventName,
        args: params.args,
        fromBlock: from,
        toBlock: to,
      } as never)) as Log[];
      if (logs.length > 0) return logs;
      from = to + 1n;
    }
    return [];
  }

  /** Current base fee (falls back to gasPrice on chains without EIP-1559 blocks). Never cached. */
  async baseFee(): Promise<bigint> {
    const b = await this.client.getBlock();
    return b.baseFeePerGas ?? (await this.client.getGasPrice());
  }

  /** ERC-20 USDC balance in minor units (6 decimals). */
  async usdcBalance(who: Address): Promise<bigint> {
    return (await this.client.readContract({
      address: this.addresses.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [who],
    })) as bigint;
  }

  async binding(recipientCommitment: Hex): Promise<{ wallet: Address; version: bigint; active: boolean }> {
    const [wallet, version, active] = (await this.client.readContract({
      address: this.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "bindings",
      args: [recipientCommitment],
    })) as readonly [Address, bigint, boolean];
    return { wallet: getAddress(wallet), version, active };
  }

  async isCurrent(recipientCommitment: Hex, wallet: Address, version: bigint): Promise<boolean> {
    return (await this.client.readContract({
      address: this.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "isCurrent",
      args: [recipientCommitment, wallet, version],
    })) as boolean;
  }

  async usedBindingUpdate(digest: Hex): Promise<boolean> {
    return (await this.client.readContract({
      address: this.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "usedBindingUpdate",
      args: [digest],
    })) as boolean;
  }

  async hashBindingUpdate(u: {
    tenantCommitment: Hex;
    recipientCommitment: Hex;
    expectedVersion: bigint;
    newVersion: bigint;
    newWallet: Address;
    nonce: Hex;
    expiresAt: bigint;
    chainId: bigint;
    registry: Address;
  }): Promise<Hex> {
    return (await this.client.readContract({
      address: this.addresses.registry,
      abi: RecipientBindingRegistryArtifact.abi,
      functionName: "hashUpdate",
      args: [u],
    })) as Hex;
  }

  async entryPointNonce(account: Address): Promise<bigint> {
    return (await this.client.readContract({
      address: this.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      functionName: "getNonce",
      args: [account, 0n],
    })) as bigint;
  }

  async accountKey(account: Address): Promise<{ qx: Hex; qy: Hex } | null> {
    try {
      const [qx, qy] = await Promise.all([
        this.client.readContract({
          address: account,
          abi: PasskeyAccountArtifact.abi,
          functionName: "qx",
        }) as Promise<Hex>,
        this.client.readContract({
          address: account,
          abi: PasskeyAccountArtifact.abi,
          functionName: "qy",
        }) as Promise<Hex>,
      ]);
      return { qx, qy };
    } catch {
      return null;
    }
  }

  /** ERC-1271 for contracts, ECDSA recovery for EOAs. */
  async isValidSignature(signer: Address, hash: Hex, signature: Hex): Promise<boolean> {
    const code = await this.client.getCode({ address: signer });
    if (code && code !== "0x") {
      try {
        const magic = await this.client.readContract({
          address: signer,
          abi: PasskeyAccountArtifact.abi,
          functionName: "isValidSignature",
          args: [hash, signature],
        });
        return magic === "0x1626ba7e";
      } catch {
        return false;
      }
    }
    const { recoverAddress } = await import("viem");
    try {
      return getAddress(await recoverAddress({ hash, signature })) === getAddress(signer);
    } catch {
      return false;
    }
  }

  /** Simulates the account call batch exactly as EntryPoint would execute it (no state change). */
  async simulateAccountCall(account: Address, callData: Hex): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await this.client.call({ account: this.addresses.entryPoint, to: account, data: callData });
      return { ok: true };
    } catch (e) {
      const msg = (e as Error).message;
      const m =
        /reverted with the following signature:\s*(0x[0-9a-f]{8})|reverted with reason string '([^']+)'|Error: ([A-Za-z]+)\(/i.exec(
          msg,
        );
      return { ok: false, error: m ? (m[1] ?? m[2] ?? m[3] ?? "REVERTED") : "SIMULATION_REVERTED" };
    }
  }

  async vaultIntent(intentId: Hex) {
    return (await this.client.readContract({
      address: this.addresses.vault,
      abi: ClaimVaultArtifact.abi,
      functionName: "getIntent",
      args: [intentId],
    })) as {
      sender: Address;
      recipient: Address;
      asset: Address;
      amount: bigint;
      recipientCommitment: Hex;
      recipientMappingVersion: bigint;
      operationDigest: Hex;
      expiresAt: bigint;
      mode: number;
      status: number;
    };
  }

  async blockTimestamp(): Promise<bigint> {
    return (await this.client.getBlock()).timestamp;
  }
}
