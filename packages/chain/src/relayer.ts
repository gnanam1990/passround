// Production relay boundary: one relayer EOA sends EntryPoint.handleOps (and registry/provisioning calls)
// directly, without a third-party bundler. This is the "direct EntryPoint relay" path of the provider
// capability gate (FEASIBILITY-AND-GATES.md); Arc has no confirmed public bundler.
//
// Outcome classification is the safety property (INV-06):
//  - every failure BEFORE eth_sendRawTransaction (simulation revert, estimate, fee or nonce lookup) is a
//    definite non-broadcast: RelayRejectedError;
//  - the transaction hash is computed locally from the signed bytes BEFORE sending, so a lost or failed
//    response is RelayTimeoutError carrying that hash, and reconciliation reads the receipt directly;
//  - a JSON-RPC error response is a definite rejection ONLY when its text is one of the known node refusals
//    that prove the transaction was not accepted (fee, funds, gas, signature, size). Anything else, including
//    "already known"/"nonce too low" replies and errors relayed by proxies or gateways, stays ambiguous.
// The relayer never alters a signed UserOperation; it only wraps the byte-identical envelope.
import {
  createPublicClient,
  encodeFunctionData,
  keccak256,
  RpcRequestError,
  type Address,
  type BaseError,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { EntryPointArtifact } from "./generated/contracts.ts";
import { RelayRejectedError, RelayRevertedError, RelayTimeoutError } from "./local.ts";
import { userOpHash, type PackedUserOperation } from "./userop.ts";

export interface EoaRelayerOptions {
  transport: Transport;
  chain: Chain;
  privateKey: Hex;
  entryPoint: Address;
  /** Gas added over the node's estimate, in percent. Default 30. */
  gasMarginPercent?: number;
  /** The relayer refuses to send when the network fee would exceed this maxFeePerGas. */
  maxFeePerGasCap?: bigint;
  /** Fallback priority fee when the node cannot suggest one. Default 1 gwei. */
  defaultPriorityFee?: bigint;
  /**
   * DR-0045: resolves only while this process is the one sender for the relayer key, with a number that changes
   * every time it becomes the sender again; rejects when it is not. Without it the process assumes it is alone.
   */
  senderGate?: () => Promise<number>;
}

export interface RelayCall {
  to: Address;
  data: Hex;
  value?: bigint;
  /** Short operation name for error text (never contains secrets). */
  label: string;
}

/** Node refusals that prove the transaction never entered the pool (geth/reth/erigon wording). */
const DEFINITE_REFUSAL =
  /insufficient funds|intrinsic gas too low|exceeds block gas limit|gas limit reached|fee cap less than block base fee|max fee per gas less than block base fee|transaction underpriced|tip higher than fee cap|max priority fee per gas higher than max fee per gas|invalid sender|invalid signature|invalid chain ?id|oversized data|exceeds the configured cap|nonce too high|nonce has max value|transaction type not supported/i;
/** Replies meaning this transaction, or another with its nonce, may already be in the pool or mined. */
const MAYBE_ACCEPTED =
  /already known|known transaction|nonce too low|replacement transaction|already imported|already exists/i;

/**
 * True when a send error is a node's definite refusal of this transaction: the node itself answered with
 * a JSON-RPC error object (viem RpcRequestError) whose text is a known refusal. viem gives every error a
 * numeric code (unknown ones become UnknownRpcError -1), so a code alone proves nothing; transport
 * failures, HTTP errors, timeouts and unrecognised error texts (a proxy's "internal error" after it
 * forwarded the transaction, say) mean the node may have accepted it, so they stay ambiguous (INV-06).
 */
export function definiteRejection(e: unknown): boolean {
  const err = e as BaseError & { walk?: (fn: (x: unknown) => boolean) => unknown };
  const answered = typeof err.walk === "function" ? err.walk((x) => x instanceof RpcRequestError) : null;
  if (!answered) return false;
  const text = `${err.shortMessage ?? ""} ${err.details ?? ""} ${err.message ?? ""}`;
  if (MAYBE_ACCEPTED.test(text)) return false;
  // "replacement transaction underpriced" is caught above; plain "transaction underpriced" is a refusal.
  return DEFINITE_REFUSAL.test(text);
}

function short(e: unknown): string {
  const err = e as Partial<BaseError>;
  return String(err.shortMessage ?? (e as Error).message ?? "error")
    .split("\n")[0]!
    .slice(0, 160);
}

export class EoaRelayer {
  readonly client: PublicClient;
  readonly account: PrivateKeyAccount;
  private tail: Promise<unknown> = Promise.resolve();
  private nextNonce: number | null = null;
  private gateEpoch: number | null = null;

  constructor(readonly opts: EoaRelayerOptions) {
    this.client = createPublicClient({ chain: opts.chain, transport: opts.transport }) as PublicClient;
    this.account = privateKeyToAccount(opts.privateKey);
  }

  get address(): Address {
    return this.account.address;
  }

  /** One send at a time per process, so locally tracked nonces never collide. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** DR-0048: resolves once every send queued so far has finished (sent, refused or failed). */
  async idle(): Promise<void> {
    await this.tail;
  }

  /** Simulates, prices, signs and sends one call. Returns the locally computed transaction hash. */
  send(call: RelayCall): Promise<Hex> {
    return this.exclusive(async () => {
      const from = this.account.address;
      const value = call.value ?? 0n;
      let prepared: { gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; nonce: number };
      try {
        // DR-0045: only the one sender may pick a nonce. Another process may have sent with this key while this
        // one was not the sender, so a new turn as sender re-reads the pending nonce.
        if (this.opts.senderGate) {
          const epoch = await this.opts.senderGate();
          if (epoch !== this.gateEpoch) {
            this.gateEpoch = epoch;
            this.nextNonce = null;
          }
        }
        await this.client.call({ account: from, to: call.to, data: call.data, value });
        const estimate = await this.client.estimateGas({ account: from, to: call.to, data: call.data, value });
        const gas = estimate + (estimate * BigInt(this.opts.gasMarginPercent ?? 30)) / 100n + 25_000n;
        const block = await this.client.getBlock();
        const base = block.baseFeePerGas ?? (await this.client.getGasPrice());
        const priority = await this.client
          .estimateMaxPriorityFeePerGas()
          .catch(() => this.opts.defaultPriorityFee ?? 1_000_000_000n);
        let maxFeePerGas = base * 2n + priority;
        const cap = this.opts.maxFeePerGasCap;
        if (cap !== undefined && maxFeePerGas > cap) {
          if (base + priority > cap) throw new Error("network base fee is above the relayer fee cap");
          maxFeePerGas = cap;
        }
        const nonce = this.nextNonce ?? (await this.client.getTransactionCount({ address: from, blockTag: "pending" }));
        prepared = { gas, maxFeePerGas, maxPriorityFeePerGas: priority, nonce };
      } catch (e) {
        throw new RelayRejectedError(`${call.label}: not broadcast (${short(e)})`);
      }
      const serialized = await this.account.signTransaction({
        chainId: this.opts.chain.id,
        type: "eip1559",
        to: call.to,
        data: call.data,
        value,
        ...prepared,
      });
      const txHash = keccak256(serialized);
      try {
        await this.client.sendRawTransaction({ serializedTransaction: serialized });
        this.nextNonce = prepared.nonce + 1;
        return txHash;
      } catch (e) {
        this.nextNonce = null; // re-read the pending nonce before the next send
        if (definiteRejection(e)) throw new RelayRejectedError(`${call.label}: rejected by the node (${short(e)})`);
        throw new RelayTimeoutError(`${call.label}: outcome unknown (${short(e)})`, txHash);
      }
    });
  }

  /** Sends and waits for the receipt; a reverted receipt is an error. For non-economic provisioning calls. */
  async sendAndWait(call: RelayCall, timeoutMs = 60_000): Promise<TransactionReceipt> {
    const hash = await this.send(call);
    const receipt = await this.client.waitForTransactionReceipt({ hash, timeout: timeoutMs });
    if (receipt.status !== "success") throw new RelayRevertedError(`${call.label}: transaction reverted`, hash);
    return receipt;
  }

  /** Relays one byte-identical signed UserOperation through EntryPoint.handleOps. */
  async relay(op: PackedUserOperation): Promise<{ userOpHash: Hex; txHash: Hex }> {
    const txHash = await this.send({
      to: this.opts.entryPoint,
      data: encodeFunctionData({
        abi: EntryPointArtifact.abi,
        functionName: "handleOps",
        args: [[op], this.account.address],
      }),
      label: "handleOps",
    });
    return { userOpHash: userOpHash(op, this.opts.entryPoint, BigInt(this.opts.chain.id)), txHash };
  }

  async balance(): Promise<bigint> {
    return this.client.getBalance({ address: this.account.address });
  }
}
