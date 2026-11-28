// M06: /give parsing, gift cards and notices. Names and messages are escaped; every bot text follows the
// microcopy and never uses a banned phrase (04-UIUX-SPEC.md 5).
import { describe, expect, it } from "vitest";
import {
  BANNED_PHRASES,
  GIFT_HELP_TEXT,
  parseGive,
  renderCard,
  renderNotice,
  type CardView,
} from "../src/gift-text.ts";

const NOW = new Date("2026-12-01T10:00:00Z");

describe("/give parsing", () => {
  it("parses a group gift with slots", () => {
    expect(parseGive("/give 1 NVDA to this group 5 slots", { now: NOW })).toEqual({
      ok: true,
      shares: "1",
      ticker: "NVDA",
      audience: { kind: "chat" },
      slots: 5,
    });
  });

  it("parses a gift to one person by reply, with a message, an unlock time and an expiry", () => {
    const r = parseGive('/give 0.1 NVDA "happy birthday" opens 2026-12-03 18:00 expires 7d', {
      now: NOW,
      replyToUserId: 777,
    });
    expect(r).toEqual({
      ok: true,
      shares: "0.1",
      ticker: "NVDA",
      audience: { kind: "person", platformUserId: "777" },
      slots: 1,
      message: "happy birthday",
      notBefore: "2026-12-03T18:00:00.000Z",
      expiresInDays: 7,
    });
  });

  it("parses a link gift and the @bot suffix", () => {
    expect(parseGive("/give@PassroundBot 0.5 TSLA link", { now: NOW })).toMatchObject({
      ok: true,
      audience: { kind: "link" },
      slots: 1,
    });
  });

  it("uses a text mention as the person", () => {
    expect(parseGive("/give 0.1 NVDA Dewi", { now: NOW, mentionUserId: 55 })).toMatchObject({
      audience: { kind: "person", platformUserId: "55" },
    });
  });

  it.each([
    ["/give", "how much"],
    ["/give abc NVDA to this group 2 slots", "how much"],
    ["/give 1 NV$DA to this group 2 slots", "stock"],
    ["/give 1 NVDA @dewi", "reply to their message"],
    ["/give 1 NVDA", "who"],
    ["/give 1 NVDA to this group 51 slots", "1 to 50"],
    [`/give 1 NVDA to this group 2 slots "${"x".repeat(141)}"`, "140"],
    ["/give 1 NVDA to this group 2 slots opens 2020-01-01 10:00", "past"],
    ["/give 1 NVDA to this group 2 slots expires 31d", "1 to 30"],
  ])("refuses %j with a hint", (text, hint) => {
    const r = parseGive(text, { now: NOW });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error.toLowerCase()).toContain(hint.toLowerCase());
  });
});

const card: CardView = {
  senderName: "<b>Arun</b>",
  symbol: "NVDA",
  shares: "1",
  sharesPerSlot: "0.2",
  slots: 5,
  openSlots: 5,
  notBefore: new Date("2026-12-04T18:00:00Z"),
  expiresAt: new Date("2026-12-11T18:00:00Z"),
  now: NOW,
  message: "<img src=x onerror=alert(1)> *bold* _it_ [link](http://x)",
};

describe("gift cards and notices", () => {
  it("follows the microcopy and escapes the sender's name and message", () => {
    const text = renderCard(card);
    expect(text).toContain("is gifting 1 NVDA (tokenized) to this group: 5 slots of 0.2.");
    expect(text).toContain("&lt;b&gt;Arun&lt;/b&gt;");
    expect(text).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(text).not.toContain("<img");
    expect(text).toContain("Opens");
    expect(text).toContain("Expires in 7 days");
  });

  it("shows how many slots are left, and when the gift is done", () => {
    expect(renderCard({ ...card, openSlots: 2, notBefore: NOW })).toContain("2 of 5 slots left");
    expect(renderCard({ ...card, openSlots: 0, notBefore: NOW })).toContain("All slots are taken or returned");
  });

  it.each([
    [{ kind: "REFUNDED_INELIGIBLE", slot: 1 }, "Slot 2 came back to you: the receiver was not eligible."],
    [{ kind: "REFUNDED_EXPIRED", slot: 0 }, "Slot 1 came back to you: the gift expired."],
    [{ kind: "CANCELLED", slot: 2 }, "Slot 3 came back to you: you cancelled it."],
    [{ kind: "CLAIMED", slot: 0 }, "Slot 1 was claimed"],
    [{ kind: "FUNDED" }, "Your gift is live"],
  ])("notice %j", (n, expected) => {
    expect(renderNotice({ ...n, symbol: "NVDA", sharesPerSlot: "0.2" } as never)).toContain(expected);
  });

  it("never uses a banned phrase in any bot text", () => {
    const kinds = ["FUNDED", "CLAIMED", "REFUNDED_EXPIRED", "REFUNDED_INELIGIBLE", "CANCELLED", "CORPORATE_ACTION"];
    const texts = [
      GIFT_HELP_TEXT,
      renderCard(card),
      ...kinds.map((kind) =>
        renderNotice({ kind, slot: 0, symbol: "NVDA", sharesPerSlot: "0.2", link: "https://x" } as never),
      ),
    ];
    for (const t of texts)
      for (const banned of BANNED_PHRASES) expect(t.toLowerCase(), `${banned} in ${t}`).not.toContain(banned);
    expect(BANNED_PHRASES).toEqual(
      expect.arrayContaining(["free money", "invest", "profit", "own shares", "dividends paid to you in cash"]),
    );
  });
});
