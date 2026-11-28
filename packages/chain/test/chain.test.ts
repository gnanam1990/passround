// Local chain harness self-test: independent userOpHash, WebAuthn assertions offchain and onchain.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keccak256, toHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  DEFAULT_GAS,
  decodeAccountCalls,
  decodeAssertion,
  decodeUserOp,
  deployLocalStack,
  deployPasskeyAccount,
  encodeAssertion,
  encodeExecute,
  encodeUserOp,
  EntryPointArtifact,
  LocalBundler,
  packUint128Pair,
  PasskeyAccountArtifact,
  SoftwareAuthenticator,
  startAnvil,
  userOpHash,
  verifyAssertion,
  type Anvil,
  type LocalStack,
  type PackedUserOperation,
} from "../src/index.ts";

let anvil: Anvil;
let stack: LocalStack;
let auth: SoftwareAuthenticator;
let account: Address;
const ORIGIN = "https://approve.passround.test";
const RP = "approve.passround.test";

beforeAll(async () => {
  anvil = await startAnvil();
  stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment: keccak256(toHex("tenant")),
    bindingSigner: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
  });
  auth = new SoftwareAuthenticator(RP, ORIGIN);
  account = await deployPasskeyAccount(stack, auth.publicKey);
});
afterAll(() => anvil.stop());

function op(callData: `0x${string}`, nonce = 0n): PackedUserOperation {
  return {
    sender: account,
    nonce,
    initCode: "0x",
    callData,
    accountGasLimits: packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit),
    preVerificationGas: DEFAULT_GAS.preVerificationGas,
    gasFees: packUint128Pair(DEFAULT_GAS.maxPriorityFeePerGas, DEFAULT_GAS.maxFeePerGas),
    paymasterAndData: "0x",
    signature: "0x",
  };
}

describe("local ERC-4337 harness", () => {
  it("recomputes EntryPoint.getUserOpHash locally", async () => {
    const o = op(encodeExecute({ target: account, value: 0n, data: "0x" }));
    const onchain = await stack.publicClient.readContract({
      address: stack.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      functionName: "getUserOpHash",
      args: [o],
    });
    expect(userOpHash(o, stack.addresses.entryPoint, stack.chainId)).toBe(onchain);
  });

  it("round-trips the signed envelope byte-identically and decodes the call batch", () => {
    const o = { ...op(encodeExecute({ target: account, value: 0n, data: "0x1234" })), signature: "0xabcd" as const };
    expect(encodeUserOp(decodeUserOp(encodeUserOp(o)))).toBe(encodeUserOp(o));
    expect(decodeAccountCalls(o.callData)).toEqual([{ target: account, value: 0n, data: "0x1234" }]);
  });

  it("software passkey assertions verify offchain and through ERC-1271 onchain", async () => {
    const challenge = keccak256(toHex("challenge"));
    const a = auth.assert(challenge);
    const check = verifyAssertion(a, {
      challenge,
      origin: ORIGIN,
      rpId: RP,
      key: auth.publicKey,
      previousSignCount: 0,
      requireUV: true,
    });
    expect(check).toEqual({ ok: true, signCount: 1 });
    const magic = await stack.publicClient.readContract({
      address: account,
      abi: PasskeyAccountArtifact.abi,
      functionName: "isValidSignature",
      args: [challenge, encodeAssertion(a)],
    });
    expect(magic).toBe("0x1626ba7e");
    expect(decodeAssertion(encodeAssertion(a))).toEqual(a);
  });

  it("offchain verification rejects wrong challenge, origin, RP, UV, counter rollback and forged key", () => {
    const challenge = keccak256(toHex("c2"));
    const exp = { challenge, origin: ORIGIN, rpId: RP, key: auth.publicKey, previousSignCount: 10, requireUV: true };
    expect(verifyAssertion(auth.assert(keccak256(toHex("other")), { counter: 11 }), exp).reason).toBe(
      "CHALLENGE_MISMATCH",
    );
    expect(verifyAssertion(auth.assert(challenge, { origin: "https://evil.test", counter: 12 }), exp).reason).toBe(
      "ORIGIN_MISMATCH",
    );
    expect(verifyAssertion(auth.assert(challenge, { rpId: "evil.test", counter: 13 }), exp).reason).toBe(
      "RP_ID_MISMATCH",
    );
    expect(verifyAssertion(auth.assert(challenge, { userVerified: false, counter: 14 }), exp).reason).toBe(
      "USER_NOT_VERIFIED",
    );
    expect(verifyAssertion(auth.assert(challenge, { counter: 9 }), exp).reason).toBe("SIGN_COUNTER_ROLLBACK");
    expect(verifyAssertion(auth.assert(challenge, { type: "webauthn.create", counter: 15 }), exp).reason).toBe(
      "WRONG_CEREMONY_TYPE",
    );
    const other = new SoftwareAuthenticator(RP, ORIGIN);
    expect(verifyAssertion(other.assert(challenge, { counter: 20 }), exp).reason).toBe("BAD_SIGNATURE");
  });

  it("relays a passkey-signed UserOperation through EntryPoint and advances the nonce", async () => {
    const bundler = new LocalBundler(stack);
    const o = op(encodeExecute({ target: account, value: 0n, data: "0x" }));
    o.signature = encodeAssertion(auth.assert(bundler.hashOf(o)));
    const r = await bundler.relay(o);
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash: r.txHash });
    expect(receipt.status).toBe("success");
    const nonce = await stack.publicClient.readContract({
      address: stack.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      functionName: "getNonce",
      args: [account, 0n],
    });
    expect(nonce).toBe(1n);
  });
});
