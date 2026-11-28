// Hardening of the M07b web services: setup links are single use, sessions live on the server (sign-out and a
// re-link end them), and a registration must prove it holds the private key before the public key is linked.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SoftwareAuthenticator } from "@passround/chain";
import {
  dbSenderDirectory,
  GiftError,
  linkChallenge,
  linkPasskey,
  linkProofChallenge,
  linkToken,
  readSession,
  signInPasskey,
  signInStart,
  signOut,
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

/** A full, valid setup: the registration and the proof that the new passkey signs. */
function setup(auth: SoftwareAuthenticator, token: string) {
  return [auth.register(linkChallenge(w.deps, token)), auth.assert(linkProofChallenge(w.deps, token))] as const;
}

describe("setup links are single use", () => {
  it("a second use of the same link fails, even with the same passkey", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const token = linkToken(w.deps, "telegram", "h-1");
    expect(await code(linkPasskey(w.deps, token, ...setup(auth, token)))).toBe("ok");
    expect(await code(linkPasskey(w.deps, token, ...setup(auth, token)))).toBe("BAD_LINK");
  });
});

describe("registration proves possession of the key", () => {
  it("refuses a public key whose proof is signed by another key, or that has no proof", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const other = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const token = linkToken(w.deps, "telegram", "h-2");
    const reg = auth.register(linkChallenge(w.deps, token));
    const proof = linkProofChallenge(w.deps, token);
    expect(await code(linkPasskey(w.deps, token, reg, other.assert(proof)))).toBe("BAD_PASSKEY");
    // The proof must be over this link's proof challenge, not the registration challenge.
    expect(await code(linkPasskey(w.deps, token, reg, auth.assert(linkChallenge(w.deps, token))))).toBe("BAD_PASSKEY");
    expect(await code(linkPasskey(w.deps, token, reg, undefined as never))).toBe("BAD_PASSKEY");
    // A refused attempt does not use up the link.
    expect(await code(linkPasskey(w.deps, token, reg, auth.assert(proof)))).toBe("ok");
  });
});

describe("sessions end on the server", () => {
  it("sign-out revokes the session, and a re-link revokes every session of that user", async () => {
    const auth = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const token = linkToken(w.deps, "telegram", "h-3");
    const linked = await linkPasskey(w.deps, token, ...setup(auth, token));
    expect(await readSession(w.deps, linked.session)).toMatchObject({ platformUserId: "h-3" });

    const start = signInStart(w.deps);
    const signed = await signInPasskey(w.deps, start.token, auth.publicKey.credentialId, auth.assert(start.challenge));
    await signOut(w.deps, signed.session);
    expect(await readSession(w.deps, signed.session)).toBeNull();
    expect(await readSession(w.deps, linked.session)).not.toBeNull(); // only that session ended

    // Support (the database owner) removes the lost passkey's link; the user links a new passkey, and old sessions stop working.
    await w.db.pool.query(`DELETE FROM gift_accounts WHERE tenant_id = $1 AND platform_user_id = 'h-3'`, [
      w.deps.tenantId,
    ]);
    const fresh = new SoftwareAuthenticator(RP.rpId, RP.origin);
    const t2 = linkToken(w.deps, "telegram", "h-3");
    const relinked = await linkPasskey(w.deps, t2, ...setup(fresh, t2));
    expect(await readSession(w.deps, linked.session)).toBeNull();
    expect(await readSession(w.deps, relinked.session)).toMatchObject({ platformUserId: "h-3" });
  });
});
