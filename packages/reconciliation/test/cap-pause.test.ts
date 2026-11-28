// T-038 — local cap, pause and refund continuity on a deterministic anvil chain.
// The vault is deployed with SMALL immutable ceilings while the application policy is far looser, so
// every rejection here comes from ClaimVault itself, not from Passround policy (application bypass).
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createWalletClient, http, parseEther, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ClaimVaultArtifact,
  DevTokenArtifact,
  encodeAssertion,
  increaseTime,
  mine,
  mintUsdc,
  setAutomine,
  usdcBalance,
  type PackedUserOperation,
} from "@passround/chain";
import { acceptChannelCommand, hexToBuf, type IntentRecord, type OperationTerms } from "@passround/domain";
import {
  authorizeAction,
  prepareAction,
  reconcileAction,
  reconcileIntent,
  refreshExpiry,
  submitAction,
  submitIntent,
  type ActionType,
} from "../src/index.ts";
import {
  actionDeps,
  authorize,
  claimAuthorized,
  count,
  directAuthorized,
  pay,
  reconcilerDeps,
  stateOf,
  submitterDeps,
  world,
  type Party,
  type World,
} from "./helpers.ts";

const USDC = 1_000_000n;
const CAPS = { maxPerIntent: 50n * USDC, maxOutstanding: 100n * USDC, maxEpoch: 150n * USDC, epochSeconds: 3600n };

let w: World;
let bob: Party;
const ledger: Record<string, unknown>[] = [];

beforeAll(async () => {
  ({ w, bob } = await world({ caps: CAPS }));
}, 240_000);
afterAll(async () => {
  if (process.env.T038_OUT)
    writeFileSync(
      process.env.T038_OUT,
      `${JSON.stringify({ caps: Object.fromEntries(Object.entries(CAPS).map(([k, v]) => [k, v.toString()])), ledger }, null, 2)}\n`,
    );
  await w?.stop();
});

const vault = () => w.stack.addresses.vault;
const read = <T>(functionName: string, args: unknown[] = []) =>
  w.stack.publicClient.readContract({
    address: vault(),
    abi: ClaimVaultArtifact.abi,
    functionName,
    args,
  } as never) as Promise<T>;

async function vaultState(label: string) {
  const epoch = await read<bigint>("currentEpoch");
  const s = {
    label,
    outstandingEscrow: (await read<bigint>("outstandingEscrow")).toString(),
    epochVolume: (await read<bigint>("epochVolume", [epoch])).toString(),
    vaultBalance: (await usdcBalance(w.stack, vault())).toString(),
    paused: await read<boolean>("fundingPaused"),
  };
  // Conservation: the vault holds exactly the outstanding escrow (direct payments never rest in it).
  expect(s.vaultBalance).toBe(s.outstandingEscrow);
  expect(BigInt(s.outstandingEscrow)).toBeLessThanOrEqual(CAPS.maxOutstanding);
  expect(BigInt(s.epochVolume)).toBeLessThanOrEqual(CAPS.maxEpoch);
  ledger.push(s);
  return s;
}

async function settle(i: IntentRecord) {
  await submitIntent(submitterDeps(w), w.tenantId, i.intentId);
  return (await reconcileIntent(reconcilerDeps(w), w.tenantId, i.intentId)).to;
}

async function act(i: IntentRecord, type: ActionType, signer: Party) {
  const prep = await prepareAction(actionDeps(w), w.tenantId, i.intentId, type);
  const signed: PackedUserOperation = {
    ...prep.unsignedUserOperation,
    signature: encodeAssertion(signer.auth.assert(prep.userOpHash)),
  };
  const a = await authorizeAction(actionDeps(w), w.tenantId, i.intentId, type, signed);
  await submitAction(actionDeps(w), w.tenantId, a.actionId);
  return (await reconcileAction(actionDeps(w), w.tenantId, a.actionId)).state;
}

/** Independent EOA funders that call the vault directly — no Passround policy, approval or submitter involved. */
async function racers(n: number) {
  const out = [];
  for (let k = 0; k < n; k++) {
    const account = privateKeyToAccount(generatePrivateKey());
    await w.stack.publicClient.request({
      method: "anvil_setBalance" as never,
      params: [account.address, `0x${parseEther("10").toString(16)}`] as never,
    });
    const wallet = createWalletClient({ account, chain: w.stack.chain, transport: http(w.stack.rpcUrl) });
    await mintUsdc(w.stack, account.address, 1_000n * USDC);
    const h = await wallet.writeContract({
      address: w.stack.addresses.usdc,
      abi: DevTokenArtifact.abi,
      functionName: "approve",
      args: [vault(), 2n ** 255n],
    } as never);
    await w.stack.publicClient.waitForTransactionReceipt({ hash: h });
    out.push({ address: account.address as Address, wallet });
  }
  return out;
}

let template: OperationTerms;

/** Expiry 24h after CHAIN time: the test advances anvil time, and the vault checks expiry against block time. */
async function chainExpiry(): Promise<string> {
  const ts = Number((await w.stack.publicClient.getBlock()).timestamp) + 86_400;
  return new Date(ts * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Passround's approval step simulates the exact signed operation (eth_call) and refuses any approval the
 * vault would revert — defense in depth. Nothing is signed into the journal as AUTHORIZED, nothing submits.
 */
async function appRefuses(payload: Record<string, unknown>) {
  const r = await acceptChannelCommand(w.journal, pay(w, payload));
  if (r.kind !== "ACCEPTED") throw new Error(`expected ACCEPTED, got ${r.kind}`);
  const err = await authorize(w, r.intent).catch((e: Error) => e);
  expect(String((err as Error).message)).toMatch(/SIMULATION_REVERTED/);
  expect(await stateOf(w, r.intent.intentId)).not.toBe("AUTHORIZED");
  expect(
    await count(w, "SELECT count(*) FROM submission_attempts WHERE intent_id = $1", [hexToBuf(r.intent.intentId)]),
  ).toBe(0);
}

async function racerTerms(from: Address, amount: bigint, mode: 0 | 1) {
  const now = BigInt((await w.stack.publicClient.getBlock()).timestamp);
  const t = {
    ...template,
    sender: from,
    amount,
    mode,
    expiresAt: now + 86_400n,
    nonce: `0x${randomBytes(32).toString("hex")}` as Hex,
  };
  const digest = await read<Hex>("computeOperationDigest", [{ ...t, operationDigest: `0x${"00".repeat(32)}` }]);
  return { ...t, operationDigest: digest };
}

/** Sends every attempt into the SAME block (automine off), then mines once. */
async function race(attempts: { racer: Awaited<ReturnType<typeof racers>>[number]; amount: bigint; mode: 0 | 1 }[]) {
  const prepared = [];
  for (const a of attempts) prepared.push({ a, t: await racerTerms(a.racer.address, a.amount, a.mode) });
  await setAutomine(w.stack, false);
  const hashes: Hex[] = [];
  try {
    for (const { a, t } of prepared) {
      hashes.push(
        await a.racer.wallet.writeContract({
          address: vault(),
          abi: ClaimVaultArtifact.abi,
          functionName: a.mode === 1 ? "fundClaim" : "payDirect",
          args: [t],
          gas: 600_000n,
        } as never),
      );
    }
    await mine(w.stack);
  } finally {
    await setAutomine(w.stack, true);
  }
  const receipts = await Promise.all(hashes.map((hash) => w.stack.publicClient.waitForTransactionReceipt({ hash })));
  expect(new Set(receipts.map((r) => r.blockNumber)).size).toBe(1);
  return receipts.map((r, k) => ({
    amount: attempts[k]!.amount.toString(),
    mode: attempts[k]!.mode ? "CLAIM" : "DIRECT",
    status: r.status,
    block: r.blockNumber.toString(),
  }));
}

describe("T-038 contract ceilings hold even when application policy would allow", () => {
  it("per-intent: exactly 50 USDC settles; 50.000001 is refused by approval simulation and reverts onchain when sent directly", async () => {
    const atCap = await directAuthorized(w, { amountMinor: (50n * USDC).toString(), purpose: "t038-at-cap" });
    expect(await settle(atCap)).toBe("CONFIRMED");
    template = atCap.terms;
    const senderBefore = await usdcBalance(w.stack, w.sender.account);
    // Passround policy allows 500 USDC per intent; only the vault ceiling makes this fail.
    await appRefuses({ amountMinor: (50n * USDC + 1n).toString(), purpose: "t038-over-cap" });
    expect(await usdcBalance(w.stack, w.sender.account)).toBe(senderBefore);
    const [direct] = await race([{ racer: (await racers(1))[0]!, amount: 50n * USDC + 1n, mode: 0 }]);
    expect(direct!.status).toBe("reverted");
    ledger.push({ label: "bypass: per-intent", attempts: [direct] });
    await vaultState("after per-intent boundary");
  });
});

describe("T-038 pause: funding stops, existing rights continue", () => {
  let toClaim: IntentRecord;
  let toRefund: IntentRecord;

  it("guardian pauses; new app-approved funding reverts; claim, refund and read-only reconciliation still work", async () => {
    toClaim = await claimAuthorized(w, bob, {
      amountMinor: (20n * USDC).toString(),
      purpose: "t038-claim-while-paused",
    });
    expect(await settle(toClaim)).toBe("CLAIMABLE");
    toRefund = await claimAuthorized(w, bob, {
      amountMinor: (20n * USDC).toString(),
      purpose: "t038-refund-while-paused",
    });
    expect(await settle(toRefund)).toBe("CLAIMABLE");
    await vaultState("two escrows funded");

    const stranger = (await racers(1))[0]!;
    await expect(
      stranger.wallet.writeContract({
        address: vault(),
        abi: ClaimVaultArtifact.abi,
        functionName: "pauseFunding",
        args: [],
      } as never),
    ).rejects.toThrow();
    const p = await w.stack.guardian.writeContract({
      address: vault(),
      abi: ClaimVaultArtifact.abi,
      functionName: "pauseFunding",
      args: [],
    } as never);
    await w.stack.publicClient.waitForTransactionReceipt({ hash: p });
    expect(await read<boolean>("fundingPaused")).toBe(true);

    await appRefuses({ amountMinor: (5n * USDC).toString(), purpose: "t038-direct-while-paused" });
    await appRefuses({
      recipientAlias: bob.alias,
      modePreference: "CLAIM",
      amountMinor: (5n * USDC).toString(),
      purpose: "t038-claim-while-paused-new",
    });
    const r = await racers(2);
    const bypass = await race([
      { racer: r[0]!, amount: 5n * USDC, mode: 0 },
      { racer: r[1]!, amount: 5n * USDC, mode: 1 },
    ]);
    ledger.push({ label: "bypass: while paused", attempts: bypass });
    expect(bypass.map((x) => x.status)).toEqual(["reverted", "reverted"]);

    // The guardian alone can never unpause.
    for (const fn of ["proposeFundingUnpause", "executeFundingUnpause"]) {
      await expect(
        w.stack.guardian.writeContract({
          address: vault(),
          abi: ClaimVaultArtifact.abi,
          functionName: fn,
          args: [],
        } as never),
      ).rejects.toThrow();
    }

    const bobBefore = await usdcBalance(w.stack, bob.account);
    expect(await act(toClaim, "CLAIM", bob)).toBe("CONFIRMED");
    expect(await stateOf(w, toClaim.intentId)).toBe("CLAIMED");
    expect((await usdcBalance(w.stack, bob.account)) - bobBefore).toBe(20n * USDC);
    expect((await reconcileIntent(reconcilerDeps(w), w.tenantId, toClaim.intentId)).to).toBe("CLAIMED"); // read-only
    await vaultState("paused: claim honoured");

    await increaseTime(w.stack, 2 * 24 * 3600);
    expect(await refreshExpiry(reconcilerDeps(w), w.tenantId, toRefund.intentId)).toBe("REFUNDABLE");
    const senderBefore = await usdcBalance(w.stack, w.sender.account);
    const sender = { alias: w.sender.alias, auth: w.sender.auth, account: w.sender.account } as Party;
    expect(await act(toRefund, "REFUND", sender)).toBe("CONFIRMED");
    expect(await stateOf(w, toRefund.intentId)).toBe("REFUNDED");
    expect((await usdcBalance(w.stack, w.sender.account)) - senderBefore).toBe(20n * USDC);
    expect((await vaultState("paused: refund honoured")).outstandingEscrow).toBe("0");
  });

  it("unpause needs governance + fixed 24h delay; guardian can cancel; anyone executes after delay; re-pause works", async () => {
    const gov = w.stack.governance;
    const call = (who: typeof gov, functionName: string) =>
      who
        .writeContract({ address: vault(), abi: ClaimVaultArtifact.abi, functionName, args: [] } as never)
        .then((hash) => w.stack.publicClient.waitForTransactionReceipt({ hash }));
    await call(gov, "proposeFundingUnpause");
    const activation = await read<bigint>("pendingUnpauseActivation");
    const now = BigInt((await w.stack.publicClient.getBlock()).timestamp);
    expect(activation - now).toBe(86_400n);
    await expect(call(gov, "executeFundingUnpause")).rejects.toThrow(); // delay not elapsed
    await call(w.stack.guardian, "cancelFundingUnpause");
    expect(await read<bigint>("pendingUnpauseActivation")).toBe(0n);
    await call(gov, "proposeFundingUnpause");
    await increaseTime(w.stack, 86_400);
    const anyone = (await racers(1))[0]!;
    await call(anyone.wallet as never, "executeFundingUnpause");
    expect(await read<boolean>("fundingPaused")).toBe(false);
    const ok = await directAuthorized(w, {
      amountMinor: (5n * USDC).toString(),
      purpose: "t038-after-unpause",
      expiresAt: await chainExpiry(),
    });
    expect(await settle(ok)).toBe("CONFIRMED");
    await call(gov, "pauseFunding");
    expect(await read<boolean>("fundingPaused")).toBe(true);
    await call(gov, "proposeFundingUnpause");
    await increaseTime(w.stack, 86_400);
    await call(anyone.wallet as never, "executeFundingUnpause");
    await vaultState("unpaused after governance delay");
  });
});

describe("T-038 same-block races from independent funders (application bypassed)", () => {
  it("outstanding-escrow and per-intent ceilings: at-cap succeeds, excess reverts in the same block", async () => {
    await increaseTime(w.stack, Number(CAPS.epochSeconds)); // fresh epoch
    const r = await racers(5);
    const res = await race([
      { racer: r[0]!, amount: 40n * USDC, mode: 1 },
      { racer: r[1]!, amount: 40n * USDC, mode: 1 },
      { racer: r[2]!, amount: 20n * USDC, mode: 1 }, // outstanding now exactly 100 = cap
      { racer: r[3]!, amount: 1n, mode: 1 }, // over outstanding cap
      { racer: r[4]!, amount: 50n * USDC + 1n, mode: 0 }, // over per-intent cap
    ]);
    ledger.push({ label: "race: outstanding + per-intent", attempts: res });
    expect(res.map((x) => x.status)).toEqual(["success", "success", "success", "reverted", "reverted"]);
    const s = await vaultState("after outstanding race");
    expect(s.outstandingEscrow).toBe((100n * USDC).toString());
  });

  it("epoch-volume ceiling: three 50 USDC payments fill the epoch, the next unit reverts; rollover restores headroom", async () => {
    await increaseTime(w.stack, Number(CAPS.epochSeconds));
    const r = await racers(4);
    const res = await race([
      { racer: r[0]!, amount: 50n * USDC, mode: 0 },
      { racer: r[1]!, amount: 50n * USDC, mode: 0 },
      { racer: r[2]!, amount: 50n * USDC, mode: 0 },
      { racer: r[3]!, amount: 1n, mode: 0 },
    ]);
    ledger.push({ label: "race: epoch", attempts: res });
    expect(res.map((x) => x.status)).toEqual(["success", "success", "success", "reverted"]);
    expect((await vaultState("epoch full")).epochVolume).toBe((150n * USDC).toString());
    await increaseTime(w.stack, Number(CAPS.epochSeconds));
    const again = await race([{ racer: r[3]!, amount: 1n, mode: 0 }]);
    expect(again[0]!.status).toBe("success");
    await vaultState("after epoch rollover");
  });
});
