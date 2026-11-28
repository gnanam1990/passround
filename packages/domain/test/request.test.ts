// T-002 — reject ambiguous or unauthenticated requests without guessing.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import { acceptChannelCommand, DomainError, parseAmountMinor, validatePaymentRequest } from "../src/index.ts";
import { inOneDay, payCommand, setupTenant, type Fixture } from "./helpers.ts";

const NOW = BigInt(Math.floor(Date.now() / 1000));
const valid = {
  recipientAlias: "tg:@bob",
  amountMinor: "5000000",
  asset: "USDC",
  purpose: "Dinner",
  modePreference: "AUTO",
  expiresAt: inOneDay(),
};

describe("request validation", () => {
  it("accepts an exact request", () => {
    const v = validatePaymentRequest(valid, NOW);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.amountMinor).toBe(5_000_000n);
  });

  it.each([
    ["missing amount", { ...valid, amountMinor: undefined }, "INCOMPLETE", "MISSING"],
    ["unsupported asset", { ...valid, asset: "EURC" }, "UNSUPPORTED", "UNSUPPORTED_ASSET"],
    ["ambiguous recipient", { ...valid, recipientAlias: "bob" }, "INVALID", "AMBIGUOUS_RECIPIENT"],
    ["expired request", { ...valid, expiresAt: "2020-01-01T00:00:00Z" }, "INVALID", "EXPIRED"],
    ["unsafe integer range", { ...valid, amountMinor: (1n << 96n).toString() }, "INVALID", "UNSAFE_AMOUNT"],
    ["decimal amount", { ...valid, amountMinor: "5.5" }, "INVALID", "UNSAFE_AMOUNT"],
    ["exponent amount", { ...valid, amountMinor: "5e6" }, "INVALID", "UNSAFE_AMOUNT"],
    ["negative amount", { ...valid, amountMinor: "-5" }, "INVALID", "UNSAFE_AMOUNT"],
    ["leading zeros", { ...valid, amountMinor: "005" }, "INVALID", "UNSAFE_AMOUNT"],
    ["unknown field", { ...valid, fee: "1" }, "INVALID", "UNKNOWN_FIELD"],
    ["numeric amount type", { ...valid, amountMinor: 5000000 }, "INVALID", "WRONG_TYPE"],
  ])("rejects %s explicitly", (_name, input, kind, code) => {
    const v = validatePaymentRequest(input, NOW);
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.kind).toBe(kind);
      expect(v.issues.map((i) => i.code)).toContain(code);
    }
  });

  it("parseAmountMinor never accepts JS numbers", () => {
    expect(() => parseAmountMinor(5)).toThrow(DomainError);
  });
});

describe("T-002 rejected requests create no intent, approval or economic attempt", () => {
  let db: TestDatabase;
  let fx: Fixture;
  beforeAll(async () => {
    db = await createTestDatabase();
    fx = await setupTenant(db.pool);
  });
  afterAll(() => db.drop());

  async function counts() {
    const q = async (t: string) => Number((await db.pool.query(`SELECT count(*) FROM ${t}`)).rows[0].count);
    return {
      intents: await q("payment_intents"),
      attempts: await q("submission_attempts"),
      outbox: await q("outbox_messages"),
    };
  }

  it.each([
    ["missing amount", { amountMinor: undefined }],
    ["unsupported asset", { asset: "EURC" }],
    ["ambiguous recipient", { recipientAlias: "@bob" }],
    ["expired", { expiresAt: "2020-01-01T00:00:00Z" }],
    ["unsafe integer", { amountMinor: "79228162514264337593543950336" }],
  ])("%s → REJECTED_INPUT", async (name, patch) => {
    const r = await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: `bad-${name}` }, patch));
    expect(r.kind).toBe("REJECTED_INPUT");
    expect(await counts()).toEqual({ intents: 0, attempts: 0, outbox: 0 });
  });

  it("unlinked recipient yields UNLINKED_RECIPIENT and no economic intent", async () => {
    const r = await acceptChannelCommand(
      fx.deps,
      payCommand(fx, { sourceEventId: "u-1" }, { recipientAlias: "tg:@carol" }),
    );
    expect(r.kind).toBe("UNLINKED_RECIPIENT");
    const r2 = await acceptChannelCommand(
      fx.deps,
      payCommand(fx, { sourceEventId: "u-2" }, { recipientAlias: "tg:@nobody" }),
    );
    expect(r2.kind).toBe("UNLINKED_RECIPIENT");
    expect((await counts()).intents).toBe(0);
  });

  it("invalid channel identity (wrong channel for adapter) is refused before anything is recorded", async () => {
    await expect(acceptChannelCommand(fx.deps, payCommand(fx, { channel: "IMESSAGE" }))).rejects.toThrow(
      /adapter account is not valid/,
    );
    await expect(
      acceptChannelCommand(fx.deps, payCommand(fx, { adapterAccountId: crypto.randomUUID() })),
    ).rejects.toThrow(/adapter account is not valid/);
    const ce = await db.pool.query("SELECT count(*) FROM channel_events WHERE outcome = 'INTENT_CREATED'");
    expect(Number(ce.rows[0].count)).toBe(0);
  });

  it("an unbound sender is rejected", async () => {
    const r = await acceptChannelCommand(fx.deps, payCommand(fx, { sourceEventId: "s-1", senderPlatformId: "999" }));
    expect(r).toMatchObject({ kind: "REJECTED_INPUT", reason: "SENDER_UNBOUND" });
  });

  it("a duplicate of a rejected event returns the same rejection, not a new evaluation", async () => {
    const cmd = payCommand(fx, { sourceEventId: "dup-bad" }, { asset: "EURC" });
    await acceptChannelCommand(fx.deps, cmd);
    const again = await acceptChannelCommand(fx.deps, {
      ...cmd,
      payload: { ...(cmd.payload as object), asset: "USDC" },
    });
    expect(again).toMatchObject({ kind: "DUPLICATE", outcome: "REJECTED_INPUT", intent: null });
    expect((await counts()).intents).toBe(0);
  });
});
