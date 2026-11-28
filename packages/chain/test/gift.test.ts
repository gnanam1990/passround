// M04: gift call data. The sender's gift is one user operation that batches approve(vault, total) and fund(terms);
// a claim is one execute(vault, claim); every user op and relayer transaction carries the Builder Code suffix.
import { Attribution } from "ox/erc8021";
import { decodeFunctionData, encodeAbiParameters, keccak256, parseAbi, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  BuilderCodeError,
  claimCallData,
  decodeAccountCalls,
  giftFundingCalls,
  giftFundingCallData,
  giftId,
  GIFT_TERMS_ABI,
  PassroundVaultArtifact,
  refundExpiredData,
  stripBuilderCode,
  withBuilderCode,
  type GiftTerms,
} from "../src/index.ts";

const VAULT = "0x00000000000000000000000000000000000000f3" as Address;
const STOCK = "0x00000000000000000000000000000000000000b2" as Address;
const SENDER = "0x0000000000000000000000000000000000005e4d" as Address;
const CODE = "bc_passround_test";

const terms: GiftTerms = {
  asset: STOCK,
  amountPerSlot: 50_000_000n,
  slots: 2,
  notBefore: 0n,
  expiresAt: 1_800_003_600n,
  audience: `0x${"aa".repeat(32)}`,
  messageHash: `0x${"00".repeat(32)}`,
  salt: `0x${"01".repeat(32)}`,
  channel: 1,
};

describe("Builder Code suffix", () => {
  it("appends an ERC-8021 suffix that decodes back to the code", () => {
    const data = withBuilderCode("0x1234", CODE);
    expect(Attribution.fromData(data)).toEqual(expect.objectContaining({ codes: [CODE] }));
    expect(stripBuilderCode(data)).toBe("0x1234");
  });

  it("leaves call data unchanged when no code is configured", () => {
    expect(withBuilderCode("0x1234", null)).toBe("0x1234");
    expect(stripBuilderCode("0x1234")).toBe("0x1234");
  });

  it.each(["", "has space", "x".repeat(65), "bad!char"])("refuses the code %j", (code) => {
    expect(() => withBuilderCode("0x12", code)).toThrow(BuilderCodeError);
  });
});

describe("gift funding batch", () => {
  it("is approve(vault, perSlot × slots) then fund(terms), both with no ETH", () => {
    const calls = giftFundingCalls(VAULT, terms);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.target).toBe(STOCK);
    expect(calls[0]!.value).toBe(0n);
    const approve = decodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), data: calls[0]!.data });
    expect(approve.args).toEqual([VAULT, 100_000_000n]);
    expect(calls[1]!.target).toBe(VAULT);
    expect(calls[1]!.value).toBe(0n);
    const fund = decodeFunctionData({ abi: PassroundVaultArtifact.abi, data: calls[1]!.data });
    expect(fund.functionName).toBe("fund");
    expect((fund.args as readonly unknown[])[0]).toEqual(terms);
  });

  it("encodes an executeBatch with the suffix, and decodes back to the same calls", () => {
    const data = giftFundingCallData(VAULT, terms, CODE);
    expect(Attribution.fromData(data)).toEqual(expect.objectContaining({ codes: [CODE] }));
    expect(decodeAccountCalls(stripBuilderCode(data))).toEqual(giftFundingCalls(VAULT, terms));
  });

  it("refuses terms the vault would refuse anyway", () => {
    expect(() => giftFundingCalls(VAULT, { ...terms, slots: 0 })).toThrow(/slots/);
    expect(() => giftFundingCalls(VAULT, { ...terms, slots: 51 })).toThrow(/slots/);
    expect(() => giftFundingCalls(VAULT, { ...terms, amountPerSlot: 0n })).toThrow(/amount/);
    expect(() => giftFundingCalls(VAULT, { ...terms, amountPerSlot: 2n ** 96n })).toThrow(/amount/);
  });
});

describe("gift id", () => {
  it("is keccak256(abi.encode(chainId, vault, sender, terms))", () => {
    const expected = keccak256(
      encodeAbiParameters(
        [{ type: "uint256" }, { type: "address" }, { type: "address" }, GIFT_TERMS_ABI],
        [84532n, VAULT, SENDER, terms],
      ),
    );
    expect(giftId(84532n, VAULT, SENDER, terms)).toBe(expected);
    expect(giftId(8453n, VAULT, SENDER, terms)).not.toBe(expected);
  });
});

describe("claim and relayer call data", () => {
  it("a claim is execute(vault, claim(ticket, signature)) with the suffix", () => {
    const ticket = {
      giftId: `0x${"11".repeat(32)}` as Hex,
      slot: 0,
      recipient: SENDER,
      identity: `0x${"22".repeat(32)}` as Hex,
      validUntil: 1_800_000_600n,
      nonce: `0x${"33".repeat(32)}` as Hex,
    };
    const data = claimCallData(VAULT, ticket, "0xabcd", CODE);
    const [call] = decodeAccountCalls(stripBuilderCode(data));
    expect(call!.target).toBe(VAULT);
    const claim = decodeFunctionData({ abi: PassroundVaultArtifact.abi, data: call!.data });
    expect(claim.functionName).toBe("claim");
  });

  it("refundExpired call data carries the suffix too", () => {
    const id = `0x${"11".repeat(32)}` as Hex;
    const data = refundExpiredData(id, [1], CODE);
    expect(Attribution.fromData(data)).toEqual(expect.objectContaining({ codes: [CODE] }));
    const d = decodeFunctionData({ abi: PassroundVaultArtifact.abi, data: stripBuilderCode(data) });
    expect(d.functionName).toBe("refundExpired");
    expect(d.args).toEqual([id, [1]]);
  });
});
