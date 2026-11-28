// Testnet readiness, chain layer: the production EOA relayer, chain-quoted gas, bounded log scans,
// passkey registration and the account factory. Real anvil chain; nothing here is Arc evidence.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  custom,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  parseEther,
  RpcRequestError,
  toHex,
  type Address,
  type Hex,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ChainReader,
  checkEnvelopeGas,
  DEFAULT_GAS,
  definiteRejection,
  DevTokenArtifact,
  encodeAssertion,
  encodeExecute,
  EntryPointArtifact,
  EoaRelayer,
  GasPriceAboveCapError,
  localChain,
  maxGasCostWei,
  mine,
  mintUsdc,
  nativeWeiToUsdcMinorCeil,
  p256KeyFromSpki,
  PasskeyAccountFactoryArtifact,
  prepareEnvelopeGas,
  quoteGasFees,
  RelayRejectedError,
  RelayTimeoutError,
  SoftwareAuthenticator,
  startAnvil,
  unpackUint128Pair,
  usdcBalance,
  userOpHash,
  verifyRegistration,
  deployLocalStack,
  type Anvil,
  type GasPolicy,
  type LocalStack,
  type PackedUserOperation,
} from "../src/index.ts";

const ORIGIN = "https://approve.passround.test";
const RP = "approve.passround.test";
const CHAIN_POLICY: GasPolicy = {
  mode: "CHAIN",
  maxFeePerGasCap: 200_000_000_000n,
  maxPriorityFeePerGasCap: 2_000_000_000n,
};

let anvil: Anvil;
let stack: LocalStack;
let reader: ChainReader;

async function fundedRelayer(eth = "10", transport: Transport = http(anvil.rpcUrl)): Promise<EoaRelayer> {
  const key = `0x${randomBytes(32).toString("hex")}` as Hex;
  const r = new EoaRelayer({ transport, chain: stack.chain, privateKey: key, entryPoint: stack.addresses.entryPoint });
  if (eth !== "0") {
    const h = await stack.deployer.sendTransaction({ to: r.address, value: parseEther(eth) });
    await stack.publicClient.waitForTransactionReceipt({ hash: h });
  }
  return r;
}

/** Creates a passkey account through the factory (the testnet provisioning path). */
async function factoryAccount(auth: SoftwareAuthenticator): Promise<Address> {
  const predicted = (await stack.publicClient.readContract({
    address: stack.addresses.factory,
    abi: PasskeyAccountFactoryArtifact.abi,
    functionName: "accountAddress",
    args: [auth.publicKey.qx, auth.publicKey.qy],
  })) as Address;
  const h = await stack.deployer.writeContract({
    address: stack.addresses.factory,
    abi: PasskeyAccountFactoryArtifact.abi,
    functionName: "createAccount",
    args: [auth.publicKey.qx, auth.publicKey.qy],
  });
  await stack.publicClient.waitForTransactionReceipt({ hash: h });
  const fund = await stack.deployer.sendTransaction({ to: predicted, value: parseEther("2") });
  await stack.publicClient.waitForTransactionReceipt({ hash: fund });
  return predicted;
}

async function signedTransfer(auth: SoftwareAuthenticator, account: Address, to: Address, amount: bigint) {
  const gas = await prepareEnvelopeGas(reader, CHAIN_POLICY, undefined);
  const op: PackedUserOperation = {
    sender: account,
    nonce: await reader.entryPointNonce(account),
    initCode: "0x",
    callData: encodeExecute({
      target: stack.addresses.usdc,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }),
    }),
    ...gas,
    signature: "0x",
  };
  const hash = userOpHash(op, stack.addresses.entryPoint, stack.chainId);
  return { ...op, signature: encodeAssertion(auth.assert(hash)) };
}

beforeAll(async () => {
  anvil = await startAnvil();
  stack = await deployLocalStack(anvil.rpcUrl, {
    tenantCommitment: keccak256(toHex("tenant")),
    bindingSigner: privateKeyToAccount(`0x${"11".repeat(32)}`).address,
  });
  reader = new ChainReader(http(anvil.rpcUrl), stack.addresses, "primary", { logChunkBlocks: 3n });
}, 120_000);
afterAll(() => anvil.stop());

describe("passkey registration (navigator.credentials.create, attestation none)", () => {
  const challenge = keccak256(toHex("registration-challenge"));
  const auth = new SoftwareAuthenticator(RP, ORIGIN);
  const expected = { challenge, origin: ORIGIN, rpId: RP, requireUV: true };

  it("accepts a well-formed ES256 registration and yields the authenticator's key", () => {
    const r = verifyRegistration(auth.register(challenge), expected);
    expect(r).toMatchObject({ ok: true, key: auth.publicKey, signCount: 0 });
    expect(p256KeyFromSpki(Buffer.from(auth.register(challenge).publicKey, "base64url"))).toEqual({
      qx: auth.publicKey.qx,
      qy: auth.publicKey.qy,
    });
  });

  it.each([
    ["wrong ceremony", { type: "webauthn.get" }, "WRONG_CEREMONY_TYPE"],
    ["other origin", { origin: "https://evil.example" }, "ORIGIN_MISMATCH"],
    ["other RP ID", { rpId: "evil.example" }, "RP_ID_MISMATCH"],
    ["no user verification", { userVerified: false }, "USER_NOT_VERIFIED"],
  ])("refuses %s", (_n, opts, reason) => {
    expect(verifyRegistration(auth.register(challenge, opts), expected)).toEqual({ ok: false, reason });
  });

  it("refuses a different challenge, a non-ES256 algorithm and a malformed key", () => {
    const other = keccak256(toHex("other"));
    expect(verifyRegistration(auth.register(other), expected)).toEqual({ ok: false, reason: "CHALLENGE_MISMATCH" });
    expect(verifyRegistration({ ...auth.register(challenge), publicKeyAlgorithm: -257 }, expected)).toEqual({
      ok: false,
      reason: "UNSUPPORTED_ALGORITHM",
    });
    expect(verifyRegistration({ ...auth.register(challenge), publicKey: "AAAA" }, expected)).toEqual({
      ok: false,
      reason: "PUBLIC_KEY_INVALID",
    });
  });
});

describe("chain-quoted UserOperation gas (CHAIN mode)", () => {
  it("quotes 2x base fee plus a capped priority fee, and refuses when the base fee is above the cap", async () => {
    const q = await quoteGasFees(reader, CHAIN_POLICY as Extract<GasPolicy, { mode: "CHAIN" }>);
    expect(q.maxPriorityFeePerGas).toBeLessThanOrEqual(CHAIN_POLICY.mode === "CHAIN" ? 2_000_000_000n : 0n);
    expect(q.maxFeePerGas).toBeGreaterThanOrEqual(q.baseFee);
    await expect(
      quoteGasFees(reader, { mode: "CHAIN", maxFeePerGasCap: 1n, maxPriorityFeePerGasCap: 1n }),
    ).rejects.toBeInstanceOf(GasPriceAboveCapError);
  });

  it("accepts the prepared fees, refuses fees above the cap or below the base fee, keeps limits canonical", async () => {
    const g = await prepareEnvelopeGas(reader, CHAIN_POLICY, undefined);
    const base = await reader.baseFee();
    const opts = { allowSponsored: false, currentBaseFee: base };
    expect(checkEnvelopeGas(g, CHAIN_POLICY, opts)).toBeNull();
    const pack = (p: bigint, m: bigint) => `0x${((p << 128n) | m).toString(16).padStart(64, "0")}` as Hex;
    expect(checkEnvelopeGas({ ...g, gasFees: pack(1n, 900_000_000_000n) }, CHAIN_POLICY, opts)).toMatch(/gas cap/);
    expect(checkEnvelopeGas({ ...g, gasFees: pack(0n, base - 1n) }, CHAIN_POLICY, opts)).toMatch(/base fee/);
    expect(checkEnvelopeGas({ ...g, preVerificationGas: 1n }, CHAIN_POLICY, opts)).toMatch(/preVerificationGas/);
    expect(checkEnvelopeGas(g, CHAIN_POLICY, { allowSponsored: false })).toMatch(/base fee/);
    // FIXED mode is unchanged: only the exact DEFAULT_GAS fees are accepted.
    expect(checkEnvelopeGas(g, { mode: "FIXED" }, opts)).toMatch(/gas fees differ/);
  });

  it("reports the worst-case gas charge in native wei and in USDC minor units (rounded up)", async () => {
    const g = await prepareEnvelopeGas(reader, { mode: "FIXED" }, undefined);
    const wei = maxGasCostWei(g);
    expect(wei).toBe(
      (DEFAULT_GAS.verificationGasLimit + DEFAULT_GAS.callGasLimit + DEFAULT_GAS.preVerificationGas) *
        DEFAULT_GAS.maxFeePerGas,
    );
    expect(nativeWeiToUsdcMinorCeil(1n)).toBe(1n);
    expect(nativeWeiToUsdcMinorCeil(1_000_000_000_000n)).toBe(1n);
    expect(nativeWeiToUsdcMinorCeil(1_000_000_000_001n)).toBe(2n);
    const sponsored = await prepareEnvelopeGas(reader, { mode: "FIXED" }, stack.addresses.paymaster);
    expect(maxGasCostWei(sponsored)).toBeGreaterThan(wei);
    expect(unpackUint128Pair(sponsored.gasFees)[1]).toBe(DEFAULT_GAS.maxFeePerGas);
  });
});

describe("EoaRelayer (direct EntryPoint relay)", () => {
  it("relays a passkey-signed operation from a factory account; the returned hash is the mined transaction", async () => {
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const account = await factoryAccount(auth);
    await mintUsdc(stack, account, 50_000_000n);
    const payee = privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`).address;
    const relayer = await fundedRelayer();
    const op = await signedTransfer(auth, account, payee, 7_000_000n);
    const { txHash, userOpHash: h } = await relayer.relay(op);
    const receipt = await stack.publicClient.waitForTransactionReceipt({ hash: txHash });
    expect(receipt.status).toBe("success");
    expect(h).toBe(userOpHash(op, stack.addresses.entryPoint, stack.chainId));
    expect(await usdcBalance(stack, payee)).toBe(7_000_000n);
    const events = await reader.scanEvents({
      address: stack.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      eventName: "UserOperationEvent",
      args: { userOpHash: h },
      fromBlock: receipt.blockNumber - 1n,
    });
    expect(events[0]?.transactionHash).toBe(txHash);
  });

  it("a simulation revert is a definite non-broadcast: nothing is sent and the relayer nonce is unchanged", async () => {
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const account = await factoryAccount(auth);
    const relayer = await fundedRelayer();
    const good = await signedTransfer(auth, account, account, 0n);
    const forged = {
      ...good,
      signature: encodeAssertion(new SoftwareAuthenticator(RP, ORIGIN).assert(keccak256("0x01"))),
    };
    const before = await stack.publicClient.getTransactionCount({ address: relayer.address });
    await expect(relayer.relay(forged)).rejects.toBeInstanceOf(RelayRejectedError);
    expect(await stack.publicClient.getTransactionCount({ address: relayer.address })).toBe(before);
  });

  it("a node refusal (insufficient relayer funds) is a definite rejection", async () => {
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const account = await factoryAccount(auth);
    const broke = await fundedRelayer("0");
    await expect(broke.relay(await signedTransfer(auth, account, account, 0n))).rejects.toBeInstanceOf(
      RelayRejectedError,
    );
  });

  it("a lost response after the node accepted is ambiguous and carries the locally computed tx hash", async () => {
    const inner = http(anvil.rpcUrl)({ chain: undefined });
    const lossy = custom({
      async request({ method, params }) {
        const result = await inner.request({ method, params } as never);
        if (method === "eth_sendRawTransaction") throw new Error("socket hang up");
        return result;
      },
    });
    const relayer = await fundedRelayer("10", lossy);
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const account = await factoryAccount(auth);
    let err: unknown;
    try {
      await relayer.relay(await signedTransfer(auth, account, account, 0n));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RelayTimeoutError);
    const txHash = (err as RelayTimeoutError).txHash!;
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await stack.publicClient.waitForTransactionReceipt({ hash: txHash })).status).toBe("success");
  });

  it("a JSON-RPC error after the node accepted (proxy 'internal error') stays ambiguous, never FAILED", async () => {
    const inner = http(anvil.rpcUrl)({ chain: undefined });
    const proxy = custom({
      async request({ method, params }) {
        const result = await inner.request({ method, params } as never);
        if (method === "eth_sendRawTransaction")
          throw new RpcRequestError({ body: {}, error: { code: -32603, message: "internal error" }, url: "proxy" });
        return result;
      },
    });
    const relayer = await fundedRelayer("10", proxy);
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const account = await factoryAccount(auth);
    let err: unknown;
    try {
      await relayer.relay(await signedTransfer(auth, account, account, 0n));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RelayTimeoutError);
    const txHash = (err as RelayTimeoutError).txHash!;
    expect((await stack.publicClient.waitForTransactionReceipt({ hash: txHash })).status).toBe("success");
  });

  it("only known node refusals count as definite rejections", () => {
    const rpc = (message: string) => new RpcRequestError({ body: {}, error: { code: -32000, message }, url: "node" });
    expect(definiteRejection(rpc("insufficient funds for gas * price + value"))).toBe(true);
    expect(definiteRejection(rpc("transaction underpriced"))).toBe(true);
    expect(definiteRejection(rpc("intrinsic gas too low"))).toBe(true);
    expect(definiteRejection(rpc("replacement transaction underpriced"))).toBe(false);
    expect(definiteRejection(rpc("already known"))).toBe(false);
    expect(definiteRejection(rpc("nonce too low"))).toBe(false);
    expect(definiteRejection(rpc("internal error"))).toBe(false);
    expect(definiteRejection(rpc("upstream request timeout"))).toBe(false);
    expect(definiteRejection(new Error("insufficient funds"))).toBe(false); // not a node reply
  });

  it("concurrent relays from one relayer get consecutive nonces and all land", async () => {
    const relayer = await fundedRelayer();
    const parties: { auth: SoftwareAuthenticator; account: Address }[] = [];
    for (let i = 0; i < 3; i++) {
      const auth = new SoftwareAuthenticator(RP, ORIGIN);
      parties.push({ auth, account: await factoryAccount(auth) }); // deployer sends sequentially
    }
    const ops = await Promise.all(parties.map((p) => signedTransfer(p.auth, p.account, p.account, 0n)));
    const sent = await Promise.all(ops.map((o) => relayer.relay(o)));
    const receipts = await Promise.all(
      sent.map((s) => stack.publicClient.waitForTransactionReceipt({ hash: s.txHash })),
    );
    expect(receipts.every((r) => r.status === "success")).toBe(true);
    const nonces = await Promise.all(
      sent.map(async (s) => (await stack.publicClient.getTransaction({ hash: s.txHash })).nonce),
    );
    expect([...nonces].sort()).toEqual([nonces[0]!, nonces[0]! + 1, nonces[0]! + 2].sort());
  });

  it("sendAndWait provisions an account through the factory and refuses a reverting call", async () => {
    const relayer = await fundedRelayer();
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const data = encodeFunctionData({
      abi: PasskeyAccountFactoryArtifact.abi,
      functionName: "createAccount",
      args: [auth.publicKey.qx, auth.publicKey.qy],
    });
    const r = await relayer.sendAndWait({ to: stack.addresses.factory, data, label: "createAccount" });
    expect(r.status).toBe("success");
    const minted = encodeFunctionData({ abi: DevTokenArtifact.abi, functionName: "mint", args: [relayer.address, 1n] });
    await expect(relayer.sendAndWait({ to: stack.addresses.usdc, data: minted, label: "mint" })).rejects.toBeInstanceOf(
      RelayRejectedError,
    );
  });
});

describe("bounded log scans", () => {
  it("finds an event several chunks after the start and never scans an unbounded range", async () => {
    const auth = new SoftwareAuthenticator(RP, ORIGIN);
    const account = await factoryAccount(auth);
    const start = await stack.publicClient.getBlockNumber();
    for (let i = 0; i < 7; i++) await mine(stack);
    const relayer = await fundedRelayer();
    const { txHash, userOpHash: h } = await relayer.relay(await signedTransfer(auth, account, account, 0n));
    await stack.publicClient.waitForTransactionReceipt({ hash: txHash });
    const seen: { from: bigint; to: bigint }[] = [];
    const inner = http(anvil.rpcUrl)({ chain: undefined });
    const spy = new ChainReader(
      custom({
        async request({ method, params }) {
          if (method === "eth_getLogs") {
            const p = (params as { fromBlock: Hex; toBlock: Hex }[])[0]!;
            seen.push({ from: BigInt(p.fromBlock), to: BigInt(p.toBlock) });
          }
          return inner.request({ method, params } as never);
        },
      }),
      stack.addresses,
      "spy",
      { logChunkBlocks: 3n, maxLogScanBlocks: 1_000n },
    );
    const logs = await spy.scanEvents({
      address: stack.addresses.entryPoint,
      abi: EntryPointArtifact.abi,
      eventName: "UserOperationEvent",
      args: { userOpHash: h },
      fromBlock: start,
    });
    expect(logs[0]?.transactionHash).toBe(txHash);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((r) => r.to - r.from + 1n <= 3n)).toBe(true);
    // A start older than the scan window is clamped: the result is "not found", never a false match.
    const narrow = new ChainReader(http(anvil.rpcUrl), stack.addresses, "narrow", {
      logChunkBlocks: 3n,
      maxLogScanBlocks: 0n,
    });
    for (let i = 0; i < 3; i++) await mine(stack);
    expect(
      await narrow.scanEvents({
        address: stack.addresses.entryPoint,
        abi: EntryPointArtifact.abi,
        eventName: "UserOperationEvent",
        args: { userOpHash: h },
        fromBlock: 0n,
      }),
    ).toEqual([]);
  });
});

describe("Arc chain definition", () => {
  it("local chain stays anvil; DevToken balance helper reads the token", async () => {
    expect(localChain(anvil.rpcUrl).id).toBe(31337);
    const who = privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`).address;
    await mintUsdc(stack, who, 5n);
    expect(await reader.usdcBalance(who)).toBe(5n);
    expect(DevTokenArtifact.contractName).toBe("DevToken");
  });
});
