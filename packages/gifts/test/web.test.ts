// M07b web services on anvil + Postgres: link a chat user to a new passkey, sign in with it, read holdings, make a
// link gift from the web and list the sender's gifts with per-slot states.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { SoftwareAuthenticator } from "@passround/chain";
import {
  dbSenderDirectory,
  GiftError,
  holdingsOf,
  linkChallenge,
  linkPasskey,
  linkProofChallenge,
  linkToken,
  readSession,
  reconcileAll,
  senderGiftsOf,
  signInPasskey,
  signInStart,
  submitApproval,
  webGiftDraft,
} from "../src/index.ts";
import { buildGiftWorld, RP, type GiftWorld } from "./world.ts";

let w: GiftWorld;
beforeAll(async () => {
  w = await buildGiftWorld();
  w.deps.senders = dbSenderDirectory(w.deps);
}, 120_000);
afterAll(async () => {
  await w?.stop();
});

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof GiftError ? e.code : String(e)),
  );

const proofOf = (auth: SoftwareAuthenticator, token: string) => auth.assert(linkProofChallenge(w.deps, token));
const full = (auth: SoftwareAuthenticator, token: string) =>
  [auth.register(linkChallenge(w.deps, token)), proofOf(auth, token)] as const;

describe("link a chat user to a passkey", () => {
  it("links once, opens a session, and refuses a second passkey for the same user", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const token = linkToken(w.deps, "telegram", "4242");
    const challenge = linkChallenge(w.deps, token);
    const out = await linkPasskey(w.deps, token, auth.register(challenge), proofOf(auth, token));
    expect(out.account).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(await readSession(w.deps, out.session)).toMatchObject({ channel: "telegram", platformUserId: "4242" });
    expect((await w.deps.senders.accountFor("telegram", "4242"))?.key).toMatchObject({ qx: auth.publicKey.qx });

    // A new link with the same passkey is fine; a different passkey is refused.
    const again = linkToken(w.deps, "telegram", "4242");
    expect(await code(linkPasskey(w.deps, again, ...full(auth, again)))).toBe("ok");
    const other = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const third = linkToken(w.deps, "telegram", "4242");
    expect(await code(linkPasskey(w.deps, third, ...full(other, third)))).toBe("ALREADY_LINKED");
    // Another user cannot register a credential id that is already linked to someone else.
    const t2 = linkToken(w.deps, "telegram", "4243");
    const clash = new SoftwareAuthenticator(RP.rpId, RP.origin, auth.publicKey.credentialId);
    expect(await code(linkPasskey(w.deps, t2, ...full(clash, t2)))).toBe("ALREADY_LINKED");
  }, 60_000);

  it("refuses forged or expired tokens and registrations for another challenge or origin", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const token = linkToken(w.deps, "telegram", "777");
    const challenge = linkChallenge(w.deps, token);
    const forged = `${token.slice(0, -2)}xx`;
    const proof = proofOf(auth, token);
    expect(await code(linkPasskey(w.deps, forged, auth.register(challenge), proof))).toBe("BAD_LINK");
    const wrong = `0x${"00".repeat(32)}` as Hex;
    expect(await code(linkPasskey(w.deps, token, auth.register(wrong), proof))).toBe("BAD_PASSKEY");
    const evil = auth.register(challenge, { origin: "https://evil.test" });
    expect(await code(linkPasskey(w.deps, token, evil, proof))).toBe("BAD_PASSKEY");
    w.setNow(new Date(Date.now() + 16 * 60_000));
    expect(await code(linkPasskey(w.deps, token, auth.register(challenge), proof))).toBe("BAD_LINK");
    w.setNow(null);
    expect(await readSession(w.deps, "nope")).toBeNull();
  });
});

describe("sign in, holdings, give and sender gifts", () => {
  it("signs in with the linked passkey, shows holdings, drafts a link gift and lists its slots", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const token = linkToken(w.deps, "telegram", "9001");
    const { account } = await linkPasskey(w.deps, token, ...full(auth, token));
    await w.mint(account, 3n * 10n ** 8n);

    const start = signInStart(w.deps);
    const signed = await signInPasskey(w.deps, start.token, auth.publicKey.credentialId, auth.assert(start.challenge));
    const s = (await readSession(w.deps, signed.session))!;
    expect(s).toMatchObject({ channel: "telegram", platformUserId: "9001", account });
    // Single use, and an unknown credential is refused.
    expect(
      await code(signInPasskey(w.deps, start.token, auth.publicKey.credentialId, auth.assert(start.challenge))),
    ).toBe("BAD_PASSKEY");
    const s2 = signInStart(w.deps);
    expect(await code(signInPasskey(w.deps, s2.token, "unknown-credential-123", auth.assert(s2.challenge)))).toBe(
      "NO_PASSKEY",
    );

    const h = await holdingsOf(w.deps, s);
    expect(h.account).toBe(account);
    expect(h.stocks.find((x) => x.symbol === w.stock.symbol)?.balanceRaw).toBe((3n * 10n ** 8n).toString());

    const d = await webGiftDraft(w.deps, s, { ticker: w.stock.symbol, shares: "1", slots: 2, message: "hi" });
    expect(d.linkSecret).toMatch(/^0x[0-9a-f]{64}$/);
    await submitApproval(w.deps, d.approvalId, auth.assert(d.userOpHash));
    await reconcileAll(w.deps);
    const mine = await senderGiftsOf(w.deps, s);
    expect(mine[0]).toMatchObject({ giftCode: d.giftCode, symbol: w.stock.symbol, status: "FUNDED" });
    expect(mine[0]!.slots.map((x) => x.state)).toEqual(["OPEN", "OPEN"]);
    expect(await code(webGiftDraft(w.deps, s, { ticker: w.stock.symbol, shares: "0", slots: 1 }))).not.toBe("ok");
  }, 120_000);
});
