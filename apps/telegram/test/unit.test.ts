// Telegram adapter unit tests: command grammar, exact amounts, initData, webhook secret, rendering.
import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  parseCommand,
  parseUsdcAmount,
  renderStatus,
  signInitData,
  TokenBucket,
  verifyInitData,
  verifyWebhookSecret,
  webhookSecretFor,
} from "../src/index.ts";

const BOT = "unit-test-bot-token";

describe("command grammar", () => {
  it("parses explicit /pay with exact integer minor units", () => {
    expect(parseCommand("/pay @alice_x.tg 5 USDC lunch with team", "Bot")).toEqual({
      kind: "PAY",
      recipientAlias: "tg:@alice_x",
      amountMinor: "5000000",
      purpose: "lunch with team",
      mode: "AUTO",
      provenance: "EXPLICIT_COMMAND",
    });
    // DR-0032: a bare @name is the Passround username; other apps' names carry a tag; a phone number stays raw here.
    expect(parseCommand("/pay @alice_x 5", "Bot")).toMatchObject({ recipientAlias: "tg:u:alice_x" });
    expect(parseCommand("/pay @alice_x.arc 5", "Bot")).toMatchObject({ recipientAlias: "tg:u:alice_x" });
    expect(parseCommand("/pay @alice.dc 5", "Bot")).toMatchObject({ recipientAlias: "dc:@alice" });
    expect(parseCommand("/pay @alice.ig 5", "Bot")).toMatchObject({ recipientAlias: "ig:@alice" });
    expect(parseCommand("/pay +919876543210 5", "Bot")).toMatchObject({ recipientAlias: "+919876543210" });
    expect(parseCommand("/pay @alice.x 5", "Bot")).toMatchObject({ recipientAlias: "xc:@alice" }); // DR-0034
    expect(parseCommand("/pay @alice.wa 5", "Bot")).toMatchObject({ kind: "INVALID", reason: /phone number/ });
    expect(parseCommand("/pay @ab.tg 5", "Bot")).toMatchObject({ kind: "INVALID", reason: /not a valid Telegram/ });
    expect(parseCommand("/request +919876543210 5", "Bot").kind).toBe("INVALID");
    expect(parseCommand("/pay@Bot @alice_x.tg 0.25 --claim", "Bot")).toMatchObject({
      amountMinor: "250000",
      mode: "CLAIM",
    });
    expect(parseCommand("/pay@OtherBot @alice_x 1", "Bot")).toEqual({ kind: "IGNORED" });
    // Plain words: "help" and "wallet" without the slash (the adapter ignores them in groups).
    expect(parseCommand("help", "Bot")).toEqual({ kind: "HELP" });
    expect(parseCommand("Wallet", "Bot")).toEqual({ kind: "WALLET" });
    expect(parseCommand("help me with this", "Bot")).toEqual({ kind: "IGNORED" });
    expect(parseCommand("/refund", "Bot")).toEqual({ kind: "REFUNDS" });
    expect(parseCommand("/refund@Bot", "Bot")).toEqual({ kind: "REFUNDS" });
    expect(parseCommand("refunds", "Bot")).toEqual({ kind: "REFUNDS" });
  });

  it("refuses ambiguity instead of guessing", () => {
    expect(parseCommand("/pay alice 5", "Bot").kind).toBe("INVALID");
    expect(parseCommand("/pay @alice_x five", "Bot").kind).toBe("INVALID");
    expect(parseCommand("/pay @alice_x 5 EURC", "Bot")).toEqual({ kind: "INVALID", reason: "Only USDC is supported" });
    expect(parseCommand("/pay @alice_x 1.0000001", "Bot").kind).toBe("INVALID");
    expect(parseCommand("/frobnicate", "Bot").kind).toBe("INVALID");
    expect(parseCommand("/cancel", "Bot").kind).toBe("INVALID");
  });

  it("parses amounts with string arithmetic only", () => {
    expect(parseUsdcAmount("0.1")).toBe("100000");
    expect(parseUsdcAmount("000123.450000")).toBe("123450000");
    expect(parseUsdcAmount("0")).toBeNull();
    expect(parseUsdcAmount("-1")).toBeNull();
    expect(parseUsdcAmount("1e6")).toBeNull();
    expect(parseUsdcAmount("999999999999.999999")).toBe("999999999999999999");
  });

  it("natural language can only prefill (MODEL_PREFILL) and unknown text is ignored", () => {
    expect(parseCommand("pay @alice_x.tg 2.5 usdc for pizza", "Bot")).toMatchObject({
      kind: "PAY",
      amountMinor: "2500000",
      provenance: "MODEL_PREFILL",
    });
    expect(parseCommand("hey can you maybe send some money", "Bot")).toEqual({ kind: "IGNORED" });
  });
});

describe("Telegram authenticity", () => {
  it("accepts correctly signed, fresh Mini App initData and rejects tampering and staleness", () => {
    const now = 1_800_000_000;
    const data = signInitData(BOT, {
      user: JSON.stringify({ id: 42, username: "alice_x" }),
      auth_date: String(now),
      query_id: "q1",
    });
    const ok = verifyInitData(data, BOT, { maxAgeSeconds: 300, nowSeconds: now + 10 });
    expect(ok).toMatchObject({ ok: true, value: { user: { id: 42, username: "alice_x" } } });
    expect(verifyInitData(data, BOT, { maxAgeSeconds: 300, nowSeconds: now + 301 })).toEqual({
      ok: false,
      reason: "STALE",
    });
    expect(verifyInitData(data, "another-bot-token", { maxAgeSeconds: 300, nowSeconds: now })).toEqual({
      ok: false,
      reason: "BAD_HASH",
    });
    expect(verifyInitData(data.replace("alice_x", "mallory"), BOT, { maxAgeSeconds: 300, nowSeconds: now })).toEqual({
      ok: false,
      reason: "BAD_HASH",
    });
    expect(verifyInitData("user=%7B%7D", BOT, { maxAgeSeconds: 300 })).toEqual({ ok: false, reason: "MISSING_HASH" });
  });

  it("webhook secrets are per adapter and compared in constant time", () => {
    const s1 = webhookSecretFor("deploy", "adapter-1");
    expect(s1).not.toBe(webhookSecretFor("deploy", "adapter-2"));
    expect(verifyWebhookSecret(s1, s1)).toBe(true);
    expect(verifyWebhookSecret(s1.slice(0, -1) + "0", s1)).toBe(false);
    expect(verifyWebhookSecret(undefined, s1)).toBe(false);
  });
});

describe("rendering and abuse control", () => {
  it("escapes HTML and only renders canonical states", () => {
    expect(escapeHtml(`<a href="x">&</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
    const p = {
      intentId: `0x${"ab".repeat(32)}`,
      state: "UNKNOWN",
      mode: "DIRECT",
      amountMinor: "1500000",
      asset: "USDC",
      expiresAt: "0",
    };
    expect(renderStatus(p, { group: false, asset: { symbol: "DEV", decimals: 8 } })).toMatch(
      /Checking[\s\S]*Do not pay again/,
    );
    expect(renderStatus(p, { group: true, asset: { symbol: "DEV", decimals: 8 } })).not.toMatch(/1\.5/); // groups get minimal projections
    expect(
      renderStatus({ ...p, state: "SOMETHING_NEW" }, { group: false, asset: { symbol: "DEV", decimals: 8 } }),
    ).toMatch(/Unsupported state/);
  });

  it("token bucket throttles bursts and refills over time", () => {
    let t = 0;
    const b = new TokenBucket(3, 1, () => t);
    expect([b.take("k"), b.take("k"), b.take("k"), b.take("k")]).toEqual([true, true, true, false]);
    t = 1500;
    expect(b.take("k")).toBe(true);
    expect(b.take("other")).toBe(true);
  });
});
