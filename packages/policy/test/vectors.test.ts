// Golden call-plan and UserOperation vectors (M03): frozen bytes for the exact approval envelope.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { DEFAULT_GAS, packUint128Pair, userOpHash, type PackedUserOperation } from "@passround/chain";
import { computeOperationDigest, type IntentRecord, type OperationTerms } from "@passround/domain";
import { buildCallPlan, decodeReview } from "../src/index.ts";

const vectorsPath = join(import.meta.dirname, "..", "vectors", "approval-envelope.v1.json");
const domainVectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "..", "domain", "vectors", "operation-digest.v1.json"), "utf8"),
);
const ENTRY_POINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";

function intentFromVector(v: {
  name: string;
  terms: Record<string, string | number>;
  operationDigest: Hex;
}): IntentRecord {
  const t = v.terms;
  const terms: OperationTerms = {
    version: Number(t.version),
    chainId: BigInt(t.chainId!),
    vault: t.vault as Hex,
    bindingRegistry: t.bindingRegistry as Hex,
    tenantCommitment: t.tenantCommitment as Hex,
    adapterAccountCommitment: t.adapterAccountCommitment as Hex,
    channelCode: t.channelCode as Hex,
    conversationHash: t.conversationHash as Hex,
    sourceMessageIdHash: t.sourceMessageIdHash as Hex,
    sender: t.sender as Hex,
    recipientCommitment: t.recipientCommitment as Hex,
    recipientMappingVersion: BigInt(t.recipientMappingVersion!),
    recipient: t.recipient as Hex,
    asset: t.asset as Hex,
    amount: BigInt(t.amount!),
    purposeDigest: t.purposeDigest as Hex,
    mode: Number(t.mode),
    expiresAt: BigInt(t.expiresAt!),
    nonce: t.nonce as Hex,
    policyDigest: t.policyDigest as Hex,
  };
  expect(computeOperationDigest(terms)).toBe(v.operationDigest);
  return {
    intentId: v.operationDigest,
    operationDigest: v.operationDigest,
    mode: terms.mode === 0 ? "DIRECT" : "CLAIM",
    terms,
  } as IntentRecord;
}

function compute() {
  return domainVectors.valid.map(
    (v: { name: string; terms: Record<string, string | number>; operationDigest: Hex }) => {
      const intent = intentFromVector(v);
      const plan = buildCallPlan(intent);
      const op: PackedUserOperation = {
        sender: intent.terms.sender,
        nonce: 7n,
        initCode: "0x",
        callData: plan.callData,
        accountGasLimits: packUint128Pair(DEFAULT_GAS.verificationGasLimit, DEFAULT_GAS.callGasLimit),
        preVerificationGas: DEFAULT_GAS.preVerificationGas,
        gasFees: packUint128Pair(DEFAULT_GAS.maxPriorityFeePerGas, DEFAULT_GAS.maxFeePerGas),
        paymasterAndData: "0x",
        signature: "0x",
      };
      return {
        name: v.name,
        operationDigest: v.operationDigest,
        entryPoint: ENTRY_POINT,
        accountNonce: "7",
        callData: plan.callData,
        callPlanDigest: plan.callPlanDigest,
        userOpHash: userOpHash(op, ENTRY_POINT, intent.terms.chainId),
      };
    },
  );
}

describe("golden approval envelope vectors", () => {
  it("call plan bytes, call-plan digest and userOpHash are frozen", () => {
    const now = compute();
    if (process.env.PASSROUND_WRITE_VECTORS === "1") {
      writeFileSync(
        vectorsPath,
        JSON.stringify({ schema: "passround.approval-envelope.vectors.v1", vectors: now }, null, 2) + "\n",
      );
    }
    const frozen = JSON.parse(readFileSync(vectorsPath, "utf8"));
    expect(now).toEqual(frozen.vectors);
  });

  it("the review decoded from the frozen calldata reproduces the operation digest", () => {
    const frozen = JSON.parse(readFileSync(vectorsPath, "utf8"));
    for (const v of frozen.vectors) {
      const dv = domainVectors.valid.find((d: { name: string }) => d.name === v.name);
      const review = decodeReview(v.callData, {
        chainId: BigInt(dv.terms.chainId),
        vault: dv.terms.vault,
        bindingRegistry: dv.terms.bindingRegistry,
        usdc: dv.terms.asset,
        asset: { symbol: "DEV", decimals: 8 },
      });
      expect(review.operationDigest).toBe(v.operationDigest);
    }
  });
});
