// M01 spike S5 (local half): a Builder Code (ERC-8021 data suffix) appended to a passkey UserOperation's callData
// does not break execution, and can be decoded back out of the mined handleOps transaction. The Base Sepolia half
// (one real user operation) is recorded in docs/SPIKES.md.
import { Attribution } from "ox/erc8021";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, decodeFunctionData, keccak256, parseEventLogs, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  DEFAULT_GAS,
  deployLocalStack,
  deployPasskeyAccount,
  encodeAssertion,
  encodeExecute,
  EntryPointArtifact,
  LocalBundler,
  packUint128Pair,
  SoftwareAuthenticator,
  startAnvil,
  type Anvil,
  type LocalStack,
  type PackedUserOperation,
} from "../src/index.ts";

let anvil: Anvil;
let stack: LocalStack;
let auth: SoftwareAuthenticator;
let account: Address;

beforeAll(async () => {
  anvil = await startAnvil();
  stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment: keccak256(toHex("tenant")),
    bindingSigner: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
  });
  auth = new SoftwareAuthenticator("approve.passround.test", "https://approve.passround.test");
  account = await deployPasskeyAccount(stack, auth.publicKey);
});
afterAll(() => anvil.stop());

describe("S5 Builder Code suffix in a UserOperation", () => {
  it("the suffix round-trips through ox", () => {
    const suffix = Attribution.toDataSuffix({ codes: ["bc_passround_test"] });
    expect(
      Attribution.fromData(concatHex([encodeExecute({ target: account, value: 0n, data: "0x" }), suffix])),
    ).toEqual(expect.objectContaining({ codes: ["bc_passround_test"] }));
  });

  it("a passkey UserOperation with the suffix executes, and the suffix is readable from the mined transaction", async () => {
    const suffix = Attribution.toDataSuffix({ codes: ["bc_passround_test"] });
    const callData = concatHex([encodeExecute({ target: account, value: 0n, data: "0x" }), suffix]);
    const bundler = new LocalBundler(stack);
    const o: PackedUserOperation = {
      sender: account,
      nonce: 0n,
      initCode: "0x",
      callData,
      accountGasLimits: packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit),
      preVerificationGas: DEFAULT_GAS.preVerificationGas,
      gasFees: packUint128Pair(DEFAULT_GAS.maxPriorityFeePerGas, DEFAULT_GAS.maxFeePerGas),
      paymasterAndData: "0x",
      signature: "0x",
    };
    o.signature = encodeAssertion(auth.assert(bundler.hashOf(o)));
    const r = await bundler.relay(o);
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash: r.txHash });
    expect(receipt.status).toBe("success");
    // handleOps does not revert when the account call fails, so check the EntryPoint's own verdict.
    const events = parseEventLogs({ abi: EntryPointArtifact.abi, logs: receipt.logs, eventName: "UserOperationEvent" });
    expect(events).toHaveLength(1);
    expect((events[0]!.args as { success: boolean }).success).toBe(true);

    const tx = await stack.publicClient.getTransaction({ hash: r.txHash });
    const call = decodeFunctionData({ abi: EntryPointArtifact.abi, data: tx.input });
    const ops = (call.args as unknown as [readonly { callData: Hex }[]])[0];
    expect(Attribution.fromData(ops[0]!.callData)).toEqual(expect.objectContaining({ codes: ["bc_passround_test"] }));
  });
});
