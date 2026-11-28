// T-001 — canonical intent vector: frozen typehash, ABI bytes and digest, recomputed independently.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeOperationDigest, encodeOperation, OPERATION_TYPEHASH, type OperationTerms } from "../src/index.ts";

const root = join(import.meta.dirname, "..", "..", "..");
const vectorsPath = join(root, "packages", "domain", "vectors", "operation-digest.v1.json");
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));

function terms(raw: Record<string, string | number>): OperationTerms {
  return {
    version: Number(raw.version),
    chainId: BigInt(raw.chainId!),
    vault: raw.vault as `0x${string}`,
    bindingRegistry: raw.bindingRegistry as `0x${string}`,
    tenantCommitment: raw.tenantCommitment as `0x${string}`,
    adapterAccountCommitment: raw.adapterAccountCommitment as `0x${string}`,
    channelCode: raw.channelCode as `0x${string}`,
    conversationHash: raw.conversationHash as `0x${string}`,
    sourceMessageIdHash: raw.sourceMessageIdHash as `0x${string}`,
    sender: raw.sender as `0x${string}`,
    recipientCommitment: raw.recipientCommitment as `0x${string}`,
    recipientMappingVersion: BigInt(raw.recipientMappingVersion!),
    recipient: raw.recipient as `0x${string}`,
    asset: raw.asset as `0x${string}`,
    amount: BigInt(raw.amount!),
    purposeDigest: raw.purposeDigest as `0x${string}`,
    mode: Number(raw.mode),
    expiresAt: BigInt(raw.expiresAt!),
    nonce: raw.nonce as `0x${string}`,
    policyDigest: raw.policyDigest as `0x${string}`,
  };
}

describe("T-001 operation digest golden vectors", () => {
  it("freezes the exact typehash", () => {
    expect(OPERATION_TYPEHASH).toBe(vectors.typehash);
  });

  for (const v of vectors.valid) {
    it(`reproduces ABI bytes and digest for ${v.name}`, () => {
      expect(encodeOperation(terms(v.terms))).toBe(v.abiEncoded);
      expect(computeOperationDigest(terms(v.terms))).toBe(v.operationDigest);
    });
  }

  for (const v of vectors.invalid) {
    it(`handles invalid vector ${v.name} as ${v.expect}`, () => {
      const base = vectors.valid.find((b: { name: string }) => b.name === v.base);
      const t = terms({ ...base.terms, ...v.patch });
      if (v.expect === "REJECT") expect(() => computeOperationDigest(t)).toThrow(/unsupported|unknown/);
      else expect(computeOperationDigest(t)).not.toBe(base.operationDigest);
    });
  }

  it("changes the digest when any single consequential field changes", () => {
    const base = terms(vectors.valid[0].terms);
    const d0 = computeOperationDigest(base);
    const mutations: Partial<OperationTerms>[] = [
      { chainId: base.chainId + 1n },
      { vault: "0x1111111111111111111111111111111111111112" },
      { bindingRegistry: "0x2222222222222222222222222222222222222223" },
      { sender: "0x3333333333333333333333333333333333333334" },
      { recipient: "0x4444444444444444444444444444444444444445" },
      { recipientMappingVersion: base.recipientMappingVersion + 1n },
      { amount: base.amount + 1n },
      { expiresAt: base.expiresAt + 1n },
      { mode: 1 },
      { channelCode: "0x494d3031" },
      { nonce: `0x${"00".repeat(31)}01` },
      { policyDigest: `0x${"00".repeat(31)}02` },
      { purposeDigest: `0x${"00".repeat(31)}03` },
      { recipientCommitment: `0x${"00".repeat(31)}04` },
    ];
    const seen = new Set([d0]);
    for (const m of mutations) {
      const d = computeOperationDigest({ ...base, ...m });
      expect(seen.has(d)).toBe(false);
      seen.add(d);
    }
  });

  it("rejects zero addresses and out-of-range integers before hashing", () => {
    const base = terms(vectors.valid[0].terms);
    expect(() =>
      computeOperationDigest({ ...base, recipient: "0x0000000000000000000000000000000000000000" }),
    ).toThrow();
    expect(() => computeOperationDigest({ ...base, amount: 0n })).toThrow();
    expect(() => computeOperationDigest({ ...base, amount: 1n << 96n })).toThrow();
    expect(() => computeOperationDigest({ ...base, recipientMappingVersion: 0n })).toThrow();
  });

  it("is recomputed byte-for-byte by the independent Python implementation", () => {
    const r = spawnSync("python", ["-I", join(root, "tools", "vectors", "verify_digest.py"), vectorsPath], {
      encoding: "utf8",
    });
    expect(r.stdout).not.toMatch(/FAIL/);
    expect(r.stdout.match(/^PASS/gm)?.length).toBe(vectors.valid.length + vectors.invalid.length);
    expect(r.status).toBe(0);
  });
});
