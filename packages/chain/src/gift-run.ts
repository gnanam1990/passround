// The M04 scripted gift run (05-modules/M04 DoD): two passkey accounts are created counterfactually, A is minted
// test stock, A funds a 2-slot gift in one sponsored user operation (approve + fund), B claims slot 0 with a ticket
// in one sponsored user operation, and slot 1 is refunded by a relayer transaction after expiry. Every operation and
// transaction carries the Builder Code suffix. The same code runs on anvil (tests) and on Base Sepolia (integration).
import { Attribution } from "ox/erc8021";
import {
  concat,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseEventLogs,
  toHex,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { claimTicketTypedData } from "@passround/eligibility";
import { EntryPointArtifact, PasskeyAccountFactoryArtifact, PassroundVaultArtifact } from "./generated/contracts.ts";
import { claimCallData, giftFundingCallData, giftId, refundExpiredData, type GiftTerms } from "./gift.ts";
import {
  DEFAULT_GAS,
  encodePaymasterAndData,
  packUint128Pair,
  userOpHash,
  type PackedUserOperation,
} from "./userop.ts";
import { encodeAssertion, SoftwareAuthenticator } from "./webauthn.ts";

const BALANCE_OF = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export interface GiftRunHarness {
  chainId: bigint;
  publicClient: PublicClient;
  /** Submits handleOps and the refund transaction (the allowlisted bundler of the paymaster). */
  relayer: WalletClient<Transport, Chain, Account>;
  /** Signs claim tickets (the vault's compliance signer). */
  complianceSigner: LocalAccount;
  addresses: { entryPoint: Address; factory: Address; paymaster: Address; vault: Address; stock: Address };
  builderCode: string | null;
  /** Mints test stock to an account (DevToken locally; the B20 test asset's minter on Sepolia). */
  mint(to: Address, amount: bigint): Promise<Hex>;
  /** Puts an account on the paymaster's sponsored list (the paymaster owner). */
  sponsor(account: Address): Promise<void>;
  /** Waits (or warps, on anvil) until the chain time is past `timestamp`. */
  waitUntil(timestamp: bigint): Promise<void>;
  /** Fees for the operations; DEFAULT_GAS fees when absent. */
  fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  log?: (line: string) => void;
}

export interface GiftRunReport {
  accounts: { a: Address; b: Address };
  giftId: Hex;
  perSlot: bigint;
  txs: { mint: Hex; fund: Hex; claim: Hex; refund: Hex };
  /** The Builder Code read back from each mined transaction (null when none was configured). */
  decodedBuilderCodes: { fund: string | null; claim: string | null; refund: string | null };
  balances: { a: bigint; b: bigint; vault: bigint };
}

export class GiftRunError extends Error {
  constructor(step: string, detail: string) {
    super(`gift run failed at ${step}: ${detail}`);
    this.name = "GiftRunError";
  }
}

const PER_SLOT = 10_000_000n; // 0.1 share in raw 8-decimal units
const WINDOW = 3_600n + 60n; // the vault's minimum window (1 hour) plus a minute

async function accountFor(
  h: GiftRunHarness,
  auth: SoftwareAuthenticator,
): Promise<{ address: Address; initCode: Hex }> {
  const address = (await h.publicClient.readContract({
    address: h.addresses.factory,
    abi: PasskeyAccountFactoryArtifact.abi,
    functionName: "accountAddress",
    args: [auth.publicKey.qx, auth.publicKey.qy],
  })) as Address;
  const create = encodeFunctionData({
    abi: PasskeyAccountFactoryArtifact.abi,
    functionName: "createAccount",
    args: [auth.publicKey.qx, auth.publicKey.qy],
  });
  return { address, initCode: concat([h.addresses.factory, create]) };
}

async function sendOp(
  h: GiftRunHarness,
  auth: SoftwareAuthenticator,
  sender: Address,
  initCode: Hex,
  callData: Hex,
  step: string,
): Promise<Hex> {
  const nonce = (await h.publicClient.readContract({
    address: h.addresses.entryPoint,
    abi: EntryPointArtifact.abi,
    functionName: "getNonce",
    args: [sender, 0n],
  })) as bigint;
  const fees = h.fees ?? DEFAULT_GAS;
  const op: PackedUserOperation = {
    sender,
    nonce,
    initCode,
    callData,
    accountGasLimits: packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit),
    preVerificationGas: DEFAULT_GAS.preVerificationGas,
    gasFees: packUint128Pair(fees.maxPriorityFeePerGas, fees.maxFeePerGas),
    paymasterAndData: encodePaymasterAndData(
      h.addresses.paymaster,
      DEFAULT_GAS.paymasterVerificationGas,
      DEFAULT_GAS.paymasterPostOpGas,
    ),
    signature: "0x",
  };
  op.signature = encodeAssertion(auth.assert(userOpHash(op, h.addresses.entryPoint, h.chainId)));
  const hash = await h.relayer.writeContract({
    address: h.addresses.entryPoint,
    abi: EntryPointArtifact.abi,
    functionName: "handleOps",
    args: [[op], h.relayer.account.address],
    gas: 6_000_000n,
  });
  const receipt = await h.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new GiftRunError(step, `handleOps reverted (${hash})`);
  const events = parseEventLogs({ abi: EntryPointArtifact.abi, logs: receipt.logs, eventName: "UserOperationEvent" });
  const ok = events.length === 1 && (events[0]!.args as { success: boolean }).success;
  if (!ok) throw new GiftRunError(step, `the user operation did not succeed (${hash})`);
  h.log?.(`${step}: ${hash}`);
  return hash;
}

/** Reads the Builder Code back out of a mined transaction (the user operation's callData, or the tx input). */
async function decodedCode(h: GiftRunHarness, hash: Hex): Promise<string | null> {
  const tx = await h.publicClient.getTransaction({ hash });
  let data = tx.input;
  if (tx.to?.toLowerCase() === h.addresses.entryPoint.toLowerCase()) {
    const call = decodeFunctionData({ abi: EntryPointArtifact.abi, data: tx.input });
    data = (call.args as unknown as [readonly { callData: Hex }[]])[0][0]!.callData;
  }
  const a = Attribution.fromData(data) as { codes?: string[] } | undefined;
  return a?.codes?.[0] ?? null;
}

async function balance(h: GiftRunHarness, who: Address): Promise<bigint> {
  return (await h.publicClient.readContract({
    address: h.addresses.stock,
    abi: BALANCE_OF,
    functionName: "balanceOf",
    args: [who],
  })) as bigint;
}

export async function runGiftScenario(h: GiftRunHarness): Promise<GiftRunReport> {
  const authA = new SoftwareAuthenticator("approve.passround.test", "https://approve.passround.test");
  const authB = new SoftwareAuthenticator("approve.passround.test", "https://approve.passround.test");
  const a = await accountFor(h, authA);
  const b = await accountFor(h, authB);
  h.log?.(`accounts: A ${a.address}, B ${b.address} (counterfactual)`);
  await h.sponsor(a.address);
  await h.sponsor(b.address);

  const mint = await h.mint(a.address, 2n * PER_SLOT);
  h.log?.(`mint: ${mint}`);

  const now = (await h.publicClient.getBlock()).timestamp;
  const terms: GiftTerms = {
    asset: h.addresses.stock,
    amountPerSlot: PER_SLOT,
    slots: 2,
    notBefore: 0n,
    expiresAt: now + WINDOW,
    audience: keccak256(toHex("m04-scripted-run")),
    messageHash: keccak256(toHex("First Passround gift on Base")),
    salt: keccak256(toHex(`m04-${now}`)),
    channel: 5, // Web
  };
  const id = giftId(h.chainId, h.addresses.vault, a.address, terms);
  const fund = await sendOp(
    h,
    authA,
    a.address,
    a.initCode,
    giftFundingCallData(h.addresses.vault, terms, h.builderCode),
    "fund",
  );

  const chainNow = (await h.publicClient.getBlock()).timestamp;
  const ticket = {
    giftId: id,
    slot: 0,
    recipient: b.address,
    identity: keccak256(toHex("m04-receiver-b")),
    validUntil: chainNow + 600n,
    nonce: keccak256(toHex(`m04-nonce-${chainNow}`)),
  };
  const sig = await h.complianceSigner.signTypedData(
    claimTicketTypedData({ chainId: h.chainId, verifyingContract: h.addresses.vault }, ticket),
  );
  const claim = await sendOp(
    h,
    authB,
    b.address,
    b.initCode,
    claimCallData(h.addresses.vault, ticket, sig, h.builderCode),
    "claim",
  );

  await h.waitUntil(terms.expiresAt);
  const refund = await h.relayer.sendTransaction({
    to: h.addresses.vault,
    data: refundExpiredData(id, [1], h.builderCode),
  });
  const r = await h.publicClient.waitForTransactionReceipt({ hash: refund });
  if (r.status !== "success") throw new GiftRunError("refund", `refundExpired reverted (${refund})`);
  h.log?.(`refund: ${refund}`);

  const state = async (slot: number) =>
    Number(
      await h.publicClient.readContract({
        address: h.addresses.vault,
        abi: PassroundVaultArtifact.abi,
        functionName: "slotState",
        args: [id, slot],
      }),
    );
  if ((await state(0)) !== 2 || (await state(1)) !== 3)
    throw new GiftRunError("verify", "slot 0 must be CLAIMED and slot 1 REFUNDED_EXPIRED");

  return {
    accounts: { a: a.address, b: b.address },
    giftId: id,
    perSlot: PER_SLOT,
    txs: { mint, fund, claim, refund },
    decodedBuilderCodes: {
      fund: await decodedCode(h, fund),
      claim: await decodedCode(h, claim),
      refund: await decodedCode(h, refund),
    },
    balances: {
      a: await balance(h, a.address),
      b: await balance(h, b.address),
      vault: await balance(h, h.addresses.vault),
    },
  };
}
