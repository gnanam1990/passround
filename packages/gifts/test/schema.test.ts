// Route inputs are validated against the build pack's JSON schemas (02-TDD.md 7.2). The package keeps copies; a
// drift test keeps them identical to docs/build-pack/08-reference/schemas.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ELIGIBILITY_REQUEST_SCHEMA,
  ELIGIBILITY_RESULT_SCHEMA,
  GIFT_DRAFT_SCHEMA,
  validate,
  type JsonSchema,
} from "../src/schema.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");

const draft = {
  channel: "telegram",
  senderIdentity: "tg:42",
  ticker: "NVDAc",
  shares: "0.1",
  audience: { kind: "chat" },
  slots: 5,
};

describe("schema copies", () => {
  it.each(["gift-draft", "eligibility-request", "eligibility-result"])("%s matches the build pack", (name) => {
    const ref = readFileSync(join(ROOT, "docs/build-pack/08-reference/schemas", `${name}.schema.json`), "utf8");
    const copy = readFileSync(join(ROOT, "packages/gifts/schemas", `${name}.schema.json`), "utf8");
    expect(JSON.parse(copy)).toEqual(JSON.parse(ref));
  });
});

describe("validate: gift draft", () => {
  it("accepts a valid draft", () => {
    expect(validate(GIFT_DRAFT_SCHEMA, draft)).toEqual([]);
    expect(
      validate(GIFT_DRAFT_SCHEMA, {
        ...draft,
        audience: { kind: "person", platformUserId: "99" },
        message: "happy birthday",
        notBefore: "2026-12-03T18:00:00Z",
        expiresInDays: 7,
        chatRef: "-100123",
      }),
    ).toEqual([]);
  });

  it.each([
    ["missing field", { ...draft, ticker: undefined }, "ticker is required"],
    ["unknown field", { ...draft, amount: 1 }, "amount is not allowed"],
    ["wrong channel", { ...draft, channel: "sms" }, "channel must be one of"],
    ["bad shares", { ...draft, shares: "1.123456789" }, "shares does not match"],
    ["negative shares", { ...draft, shares: "-1" }, "shares does not match"],
    ["slots too many", { ...draft, slots: 51 }, "slots must be at most 50"],
    ["slots not an integer", { ...draft, slots: 1.5 }, "slots must be an integer"],
    ["slots as text", { ...draft, slots: "5" }, "slots must be an integer"],
    ["long message", { ...draft, message: "x".repeat(141) }, "message must be at most 140 characters"],
    ["bad date", { ...draft, notBefore: "next friday" }, "notBefore must be a date-time"],
    ["nested unknown", { ...draft, audience: { kind: "chat", extra: 1 } }, "audience.extra is not allowed"],
    ["nested enum", { ...draft, audience: { kind: "everyone" } }, "audience.kind must be one of"],
  ])("refuses a %s", (_label, body, message) => {
    const errors = validate(GIFT_DRAFT_SCHEMA, body);
    expect(errors.join("; ")).toContain(message);
  });

  it("refuses non-objects", () => {
    expect(validate(GIFT_DRAFT_SCHEMA, null)).toEqual(["body must be an object"]);
    expect(validate(GIFT_DRAFT_SCHEMA, [draft])).toEqual(["body must be an object"]);
  });
});

describe("validate: eligibility request and result", () => {
  const req = { slot: 3, declaredCountry: "ID", declaredAdult: true, assertion: { credentialId: "x" } };

  it("accepts a valid request", () => {
    expect(validate(ELIGIBILITY_REQUEST_SCHEMA, req)).toEqual([]);
  });

  it.each([
    ["slot 50", { ...req, slot: 50 }],
    ["3-letter country", { ...req, declaredCountry: "IDN" }],
    ["adult as text", { ...req, declaredAdult: "yes" }],
    ["assertion as text", { ...req, assertion: "x" }],
  ])("refuses %s", (_label, body) => {
    expect(validate(ELIGIBILITY_REQUEST_SCHEMA, body).length).toBeGreaterThan(0);
  });

  it("the result schema accepts a ticket response and refuses an unknown reason", () => {
    const ok = {
      result: "ELIGIBLE",
      reason: "OK",
      ticket: {
        giftId: `0x${"11".repeat(32)}`,
        slot: 0,
        recipient: `0x${"22".repeat(20)}`,
        identity: `0x${"33".repeat(32)}`,
        validUntil: 1795000600,
        nonce: `0x${"44".repeat(32)}`,
      },
      signature: "0xabcd",
    };
    expect(validate(ELIGIBILITY_RESULT_SCHEMA, ok)).toEqual([]);
    expect(validate(ELIGIBILITY_RESULT_SCHEMA, { result: "ELIGIBLE", reason: "MAYBE" }).length).toBe(1);
  });

  it("an unsupported keyword in a schema fails loudly instead of being ignored", () => {
    const s: JsonSchema = { type: "object", properties: { a: { type: "string", oneOf: [] } as JsonSchema } };
    expect(() => validate(s, { a: "x" })).toThrow(/unsupported schema keyword oneOf/);
  });
});
