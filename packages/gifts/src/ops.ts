// User operations for gifts: counterfactual accounts, building, passkey verification, simulation and relaying.
// The passkey's public key is never taken from the client: it is read from the deployed account, or from the
// factory call in initCode (checked against the factory's own address derivation).
import { concat, decodeFunctionData, encodeFunctionData, parseEventLogs, slice, type Address, type Hex } from "viem";
import {
  DEFAULT_GAS,
  encodeAssertion,
  feeSourceOf,
  GasPriceAboveCapError,
  quoteGasFees,
  encodePaymasterAndData,
  EntryPointArtifact,
  packUint128Pair,
  PasskeyAccountArtifact,
  PasskeyAccountFactoryArtifact,
  SponsorPaymasterArtifact,
  userOpHash,
  verifyAssertion,
  type PackedUserOperation,
  type WebAuthnAssertion,
} from "@passround/chain";
import { GiftError, type GiftDeps, type P256Key } from "./types.ts";

const relayerQueues = new Map<string, Promise<unknown>>();

/** Runs relayer sends one at a time per relayer address, so two requests never race for the same nonce. */
export function serialRelay<T>(d: GiftDeps, fn: () => Promise<T>): Promise<T> {
  const key = d.relayer.account.address.toLowerCase();
  const prev = relayerQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  relayerQueues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

export interface AccountInfo {
  address: Address;
  deployed: boolean;
  initCode: Hex;
}

/** The counterfactual account of a passkey, and the initCode that deploys it when it does not exist yet. */
export async function accountFor(d: GiftDeps, key: P256Key): Promise<AccountInfo> {
  const address = (await d.publicClient.readContract({
    address: d.addresses.factory,
    abi: PasskeyAccountFactoryArtifact.abi,
    functionName: "accountAddress",
    args: [key.qx, key.qy],
  })) as Address;
  const code = await d.publicClient.getCode({ address });
  const deployed = !!code && code !== "0x";
  const initCode = deployed
    ? ("0x" as Hex)
    : concat([
        d.addresses.factory,
        encodeFunctionData({
          abi: PasskeyAccountFactoryArtifact.abi,
          functionName: "createAccount",
          args: [key.qx, key.qy],
        }),
      ]);
  return { address, deployed, initCode };
}

/** The passkey key controlling `sender`, from the chain or from a checked initCode. */
export async function keyOf(d: GiftDeps, sender: Address, initCode: Hex): Promise<P256Key> {
  const code = await d.publicClient.getCode({ address: sender });
  if (code && code !== "0x") {
    const read = (functionName: "qx" | "qy") =>
      d.publicClient.readContract({ address: sender, abi: PasskeyAccountArtifact.abi, functionName }) as Promise<Hex>;
    return { qx: await read("qx"), qy: await read("qy") };
  }
  if (initCode.length < 42 + 8 || slice(initCode, 0, 20).toLowerCase() !== d.addresses.factory.toLowerCase())
    throw new GiftError("BAD_PASSKEY", "the account is not deployed and has no valid factory call");
  const call = decodeFunctionData({ abi: PasskeyAccountFactoryArtifact.abi, data: slice(initCode, 20) });
  if (call.functionName !== "createAccount") throw new GiftError("BAD_PASSKEY", "unexpected factory call");
  const [qx, qy] = call.args as readonly [Hex, Hex];
  const predicted = (await d.publicClient.readContract({
    address: d.addresses.factory,
    abi: PasskeyAccountFactoryArtifact.abi,
    functionName: "accountAddress",
    args: [qx, qy],
  })) as Address;
  if (predicted.toLowerCase() !== sender.toLowerCase())
    throw new GiftError("BAD_PASSKEY", "the factory call does not create this account");
  return { qx, qy };
}

/** Puts an account on the paymaster's sponsored list once (the relayer owns the paymaster, D-44). */
export async function ensureSponsored(d: GiftDeps, account: Address): Promise<void> {
  const on = (await d.publicClient.readContract({
    address: d.addresses.paymaster,
    abi: SponsorPaymasterArtifact.abi,
    functionName: "sponsored",
    args: [account],
  })) as boolean;
  if (on) return;
  const r = await serialRelay(d, async () => {
    const hash = await d.relayer.writeContract({
      address: d.addresses.paymaster,
      abi: SponsorPaymasterArtifact.abi,
      functionName: "setSponsored",
      args: [account, true],
    });
    return d.publicClient.waitForTransactionReceipt({ hash });
  });
  if (r.status !== "success")
    throw new GiftError("SUBMIT_FAILED", "could not enable gas sponsorship for the account", 502);
}

/** The fee pair of a new operation: from the chain under the caps (Base), or the fixed local fees. */
async function opFees(d: GiftDeps): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  if (d.gas?.mode !== "CHAIN") return DEFAULT_GAS;
  try {
    const q = await quoteGasFees(feeSourceOf(d.publicClient), d.gas);
    return { maxFeePerGas: q.maxFeePerGas, maxPriorityFeePerGas: q.maxPriorityFeePerGas };
  } catch (e) {
    if (e instanceof GasPriceAboveCapError)
      throw new GiftError("GAS_PRICE_HIGH", "network fees are unusually high right now; please try again later", 503);
    throw e;
  }
}

/** An unsigned, sponsored user operation with fixed gas limits and fees quoted from the chain. */
export async function buildUserOp(
  d: GiftDeps,
  sender: Address,
  initCode: Hex,
  callData: Hex,
): Promise<{ op: PackedUserOperation; hash: Hex }> {
  const nonce = (await d.publicClient.readContract({
    address: d.addresses.entryPoint,
    abi: EntryPointArtifact.abi,
    functionName: "getNonce",
    args: [sender, 0n],
  })) as bigint;
  const fees = d.fees ?? (await opFees(d));
  const op: PackedUserOperation = {
    sender,
    nonce,
    initCode,
    callData,
    accountGasLimits: packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit),
    preVerificationGas: DEFAULT_GAS.preVerificationGas,
    gasFees: packUint128Pair(fees.maxPriorityFeePerGas, fees.maxFeePerGas),
    paymasterAndData: encodePaymasterAndData(
      d.addresses.paymaster,
      DEFAULT_GAS.paymasterVerificationGas,
      DEFAULT_GAS.paymasterPostOpGas,
    ),
    signature: "0x",
  };
  return { op, hash: userOpHash(op, d.addresses.entryPoint, d.chainId) };
}

export type StoredOp = Omit<PackedUserOperation, "nonce" | "preVerificationGas"> & {
  nonce: string;
  preVerificationGas: string;
};

export const serializeOp = (op: PackedUserOperation): StoredOp => ({
  ...op,
  nonce: op.nonce.toString(),
  preVerificationGas: op.preVerificationGas.toString(),
});

export const deserializeOp = (s: StoredOp): PackedUserOperation => ({
  ...s,
  nonce: BigInt(s.nonce),
  preVerificationGas: BigInt(s.preVerificationGas),
});

/** Checks a passkey assertion over `challenge` for the key that controls `sender`. */
export async function verifyOpPasskey(
  d: GiftDeps,
  sender: Address,
  initCode: Hex,
  challenge: Hex,
  assertion: WebAuthnAssertion,
): Promise<void> {
  const key = await keyOf(d, sender, initCode);
  const check = verifyAssertion(assertion, {
    challenge,
    origin: d.rp.origin,
    rpId: d.rp.rpId,
    // verifyAssertion checks the signature against qx/qy only; the credential id is the client's concern here.
    key: { ...key, credentialId: "" },
    previousSignCount: 0,
    requireUV: true,
  });
  if (!check.ok) throw new GiftError("BAD_PASSKEY", `passkey check failed: ${check.reason}`, 401);
}

/** Simulates, then relays a signed user operation through EntryPoint.handleOps. Returns the transaction hash. */
export async function relayUserOp(d: GiftDeps, op: PackedUserOperation, assertion: WebAuthnAssertion): Promise<Hex> {
  const signed = { ...op, signature: encodeAssertion(assertion) };
  const args = [[signed], d.relayer.account.address] as const;
  try {
    await d.publicClient.simulateContract({
      account: d.relayer.account,
      address: d.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      functionName: "handleOps",
      args,
    });
  } catch (e) {
    throw new GiftError("SIMULATION_FAILED", `the operation would fail: ${shortError(e)}`, 409);
  }
  const { hash, receipt } = await serialRelay(d, async () => {
    const hash = await d.relayer.writeContract({
      address: d.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      functionName: "handleOps",
      args,
      gas: 6_000_000n,
    });
    return { hash, receipt: await d.publicClient.waitForTransactionReceipt({ hash }) };
  });
  const events = parseEventLogs({ abi: EntryPointArtifact.abi, logs: receipt.logs, eventName: "UserOperationEvent" });
  const ok = receipt.status === "success" && events.length === 1 && (events[0]!.args as { success: boolean }).success;
  if (!ok) throw new GiftError("SUBMIT_FAILED", `the operation did not succeed (${hash})`, 502);
  return hash;
}

/** Simulates, then sends a relayer transaction to the vault (refunds). `data` already carries the Builder Code. */
export async function relayCall(d: GiftDeps, data: Hex): Promise<Hex> {
  try {
    await d.publicClient.call({ account: d.relayer.account, to: d.addresses.vault, data });
  } catch (e) {
    throw new GiftError("SIMULATION_FAILED", `the vault call would fail: ${shortError(e)}`, 409);
  }
  const { hash, receipt } = await serialRelay(d, async () => {
    const hash = await d.relayer.sendTransaction({ to: d.addresses.vault, data });
    return { hash, receipt: await d.publicClient.waitForTransactionReceipt({ hash }) };
  });
  if (receipt.status !== "success") throw new GiftError("SUBMIT_FAILED", `the vault call reverted (${hash})`, 502);
  return hash;
}

/** A one-line error reason with no URLs (an RPC URL can carry a provider key). */
export function shortError(e: unknown): string {
  const m = (e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? String(e);
  return m
    .split("\n")[0]!
    .replace(/https?:\/\/\S+/g, "[url]")
    .slice(0, 200);
}
