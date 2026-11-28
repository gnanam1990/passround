// WebAuthn assertion encoding/verification for P-256 passkeys.
// `SoftwareAuthenticator` is a TEST authenticator that produces real WebAuthn assertions
// (authenticatorData + clientDataJSON + ES256 signature) exactly like a platform authenticator
// would; production approvals come from navigator.credentials.get in the approval web surface.
import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { decodeAbiParameters, encodeAbiParameters, type Hex } from "viem";

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;

export interface WebAuthnAssertion {
  authenticatorData: Hex;
  clientDataJSON: string;
  r: Hex;
  s: Hex;
  challengeIndex: number;
  typeIndex: number;
}

export interface PasskeyPublicKey {
  credentialId: string;
  qx: Hex;
  qy: Hex;
}

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function hex32(b: Buffer): Hex {
  return `0x${b.toString("hex").padStart(64, "0")}`;
}

/**
 * DR-0041: where passkeys are checked. New passkeys are made only for `rpId` on `origin`. During a domain move,
 * `legacy` is the old host: passkeys made there before the move keep working there, and only there.
 */
export interface RelyingParty {
  origin: string;
  rpId: string;
  legacy?: { origin: string; rpId: string };
}

/**
 * DR-0041: the origin and RP ID a stored passkey is checked against: the host it was made for. A passkey is
 * never accepted on another host, so a passkey from the old host cannot sign on the new one or the other way.
 */
export function rpOfCredential(rp: RelyingParty, credentialRpId: string): { origin: string; rpId: string } | null {
  if (credentialRpId === rp.rpId) return { origin: rp.origin, rpId: rp.rpId };
  if (rp.legacy && credentialRpId === rp.legacy.rpId) return { origin: rp.legacy.origin, rpId: rp.legacy.rpId };
  return null;
}

/** DR-0041: the RP ID the browser must use for a request that came from `origin`, or null for an unknown origin. */
export function rpOfOrigin(rp: RelyingParty, origin: string | undefined): { origin: string; rpId: string } | null {
  if (origin === rp.origin) return { origin: rp.origin, rpId: rp.rpId };
  if (rp.legacy && origin === rp.legacy.origin) return { origin: rp.legacy.origin, rpId: rp.legacy.rpId };
  return null;
}

export function rpIdHash(rpId: string): Buffer {
  return createHash("sha256").update(rpId, "utf8").digest();
}

/** OpenZeppelin WebAuthn.tryDecodeAuth layout: abi.encode(r, s, challengeIndex, typeIndex, authData, json). */
export function encodeAssertion(a: WebAuthnAssertion): Hex {
  return encodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "bytes" },
      { type: "string" },
    ],
    [a.r, a.s, BigInt(a.challengeIndex), BigInt(a.typeIndex), a.authenticatorData, a.clientDataJSON],
  );
}

export function decodeAssertion(sig: Hex): WebAuthnAssertion {
  const [r, s, ci, ti, ad, json] = decodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "bytes" },
      { type: "string" },
    ],
    sig,
  );
  return { r, s, challengeIndex: Number(ci), typeIndex: Number(ti), authenticatorData: ad, clientDataJSON: json };
}

export class SoftwareAuthenticator {
  private readonly key: KeyObject;
  readonly publicKey: PasskeyPublicKey;
  private counter = 0;

  constructor(
    readonly rpId: string,
    readonly origin: string,
    credentialId: string = crypto.randomUUID(),
  ) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.publicKey = {
      credentialId,
      qx: hex32(Buffer.from(jwk.x!, "base64url")),
      qy: hex32(Buffer.from(jwk.y!, "base64url")),
    };
  }

  /** TEST: browser-shaped registration (navigator.credentials.create, attestation "none"). */
  register(
    challenge: Hex,
    opts: { origin?: string; rpId?: string; type?: string; userVerified?: boolean } = {},
  ): RegistrationInput {
    const flags = FLAG_UP | (opts.userVerified === false ? 0 : FLAG_UV) | 0x40;
    const authData = Buffer.concat([rpIdHash(opts.rpId ?? this.rpId), Buffer.from([flags]), Buffer.alloc(4)]);
    const clientDataJSON =
      `{"type":"${opts.type ?? "webauthn.create"}","challenge":"${b64url(Buffer.from(challenge.slice(2), "hex"))}",` +
      `"origin":"${opts.origin ?? this.origin}","crossOrigin":false}`;
    const spki = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: Buffer.from(this.publicKey.qx.slice(2), "hex").toString("base64url"),
        y: Buffer.from(this.publicKey.qy.slice(2), "hex").toString("base64url"),
      },
      format: "jwk",
    }).export({ format: "der", type: "spki" });
    return {
      credentialId: this.publicKey.credentialId,
      clientDataJSON: Buffer.from(clientDataJSON, "utf8").toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      publicKey: Buffer.from(spki).toString("base64url"),
      publicKeyAlgorithm: -7,
    };
  }

  /** Produces an assertion over `challenge` (32 bytes). Options exist only to build negative controls. */
  assert(
    challenge: Hex,
    opts: { userVerified?: boolean; origin?: string; rpId?: string; counter?: number; type?: string } = {},
  ): WebAuthnAssertion {
    this.counter = opts.counter ?? this.counter + 1;
    const flags = FLAG_UP | (opts.userVerified === false ? 0 : FLAG_UV);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const authData = Buffer.concat([rpIdHash(opts.rpId ?? this.rpId), Buffer.from([flags]), counter]);
    const clientDataJSON =
      `{"type":"${opts.type ?? "webauthn.get"}","challenge":"${b64url(Buffer.from(challenge.slice(2), "hex"))}",` +
      `"origin":"${opts.origin ?? this.origin}","crossOrigin":false}`;
    const msg = Buffer.concat([authData, createHash("sha256").update(clientDataJSON, "utf8").digest()]);
    const rs = sign("sha256", msg, { key: this.key, dsaEncoding: "ieee-p1363" });
    let s = BigInt(`0x${rs.subarray(32).toString("hex")}`);
    if (s > P256_N / 2n) s = P256_N - s; // low-s, as OpenZeppelin P256 requires
    return {
      authenticatorData: `0x${authData.toString("hex")}`,
      clientDataJSON,
      r: hex32(rs.subarray(0, 32)),
      s: `0x${s.toString(16).padStart(64, "0")}`,
      challengeIndex: clientDataJSON.indexOf('"challenge"'),
      typeIndex: clientDataJSON.indexOf('"type"'),
    };
  }
}

export interface RegistrationInput {
  /** base64url raw credential id. */
  credentialId: string;
  /** base64url clientDataJSON of the navigator.credentials.create ceremony. */
  clientDataJSON: string;
  /** base64url authenticatorData (AuthenticatorAttestationResponse.getAuthenticatorData()). */
  authenticatorData: string;
  /** base64url SubjectPublicKeyInfo DER (AuthenticatorAttestationResponse.getPublicKey()). */
  publicKey: string;
  /** COSE algorithm; only ES256 (-7) is accepted. */
  publicKeyAlgorithm: number;
}

export type RegistrationCheck = { ok: true; key: PasskeyPublicKey; signCount: number } | { ok: false; reason: string };

/** Extracts the uncompressed P-256 point from an SPKI DER public key. */
export function p256KeyFromSpki(spki: Buffer): { qx: Hex; qy: Hex } {
  const jwk = createPublicKey({ key: spki, format: "der", type: "spki" }).export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) throw new Error("not a P-256 public key");
  return { qx: hex32(Buffer.from(jwk.x, "base64url")), qy: hex32(Buffer.from(jwk.y, "base64url")) };
}

/**
 * Verifies a passkey registration (navigator.credentials.create, attestation "none"): ceremony type,
 * server-issued challenge, origin, RP ID hash, user presence/verification and an ES256 P-256 key.
 * Attestation is not evaluated; the server-issued single-use challenge and the authenticated channel
 * session decide who may register.
 */
export function verifyRegistration(
  r: RegistrationInput,
  expected: { challenge: Hex; origin: string; rpId: string; requireUV: boolean },
): RegistrationCheck {
  if (!/^[A-Za-z0-9_-]{16,1024}$/.test(r.credentialId ?? "")) return { ok: false, reason: "CREDENTIAL_ID_INVALID" };
  if (r.publicKeyAlgorithm !== -7) return { ok: false, reason: "UNSUPPORTED_ALGORITHM" };
  let client: { type?: string; challenge?: string; origin?: string };
  try {
    client = JSON.parse(Buffer.from(r.clientDataJSON, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "CLIENT_DATA_MALFORMED" };
  }
  if (client.type !== "webauthn.create") return { ok: false, reason: "WRONG_CEREMONY_TYPE" };
  if (client.challenge !== b64url(Buffer.from(expected.challenge.slice(2), "hex")))
    return { ok: false, reason: "CHALLENGE_MISMATCH" };
  if (client.origin !== expected.origin) return { ok: false, reason: "ORIGIN_MISMATCH" };
  const ad = Buffer.from(r.authenticatorData ?? "", "base64url");
  if (ad.length < 37) return { ok: false, reason: "AUTHENTICATOR_DATA_SHORT" };
  if (!ad.subarray(0, 32).equals(rpIdHash(expected.rpId))) return { ok: false, reason: "RP_ID_MISMATCH" };
  const flags = ad[32]!;
  if ((flags & FLAG_UP) === 0) return { ok: false, reason: "USER_NOT_PRESENT" };
  if (expected.requireUV && (flags & FLAG_UV) === 0) return { ok: false, reason: "USER_NOT_VERIFIED" };
  let key: { qx: Hex; qy: Hex };
  try {
    key = p256KeyFromSpki(Buffer.from(r.publicKey ?? "", "base64url"));
  } catch {
    return { ok: false, reason: "PUBLIC_KEY_INVALID" };
  }
  return { ok: true, key: { credentialId: r.credentialId, ...key }, signCount: ad.readUInt32BE(33) };
}

export interface AssertionCheck {
  ok: boolean;
  reason?: string;
  signCount?: number;
}

/**
 * Offchain verification of a WebAuthn assertion against the expected challenge, origin, RP ID and
 * credential key, with sign-counter rollback detection (FR-02, INV-04, T-003, T-022).
 */
export function verifyAssertion(
  a: WebAuthnAssertion,
  expected: {
    challenge: Hex;
    origin: string;
    rpId: string;
    key: PasskeyPublicKey;
    previousSignCount: number;
    requireUV: boolean;
  },
): AssertionCheck {
  let client: { type?: string; challenge?: string; origin?: string };
  try {
    client = JSON.parse(a.clientDataJSON);
  } catch {
    return { ok: false, reason: "CLIENT_DATA_MALFORMED" };
  }
  if (client.type !== "webauthn.get") return { ok: false, reason: "WRONG_CEREMONY_TYPE" };
  if (client.challenge !== b64url(Buffer.from(expected.challenge.slice(2), "hex")))
    return { ok: false, reason: "CHALLENGE_MISMATCH" };
  if (client.origin !== expected.origin) return { ok: false, reason: "ORIGIN_MISMATCH" };
  if (
    a.clientDataJSON.indexOf('"challenge"') !== a.challengeIndex ||
    a.clientDataJSON.indexOf('"type"') !== a.typeIndex
  ) {
    return { ok: false, reason: "CLIENT_DATA_INDEX_MISMATCH" };
  }
  const ad = Buffer.from(a.authenticatorData.slice(2), "hex");
  if (ad.length < 37) return { ok: false, reason: "AUTHENTICATOR_DATA_SHORT" };
  if (!ad.subarray(0, 32).equals(rpIdHash(expected.rpId))) return { ok: false, reason: "RP_ID_MISMATCH" };
  const flags = ad[32]!;
  if ((flags & FLAG_UP) === 0) return { ok: false, reason: "USER_NOT_PRESENT" };
  if (expected.requireUV && (flags & FLAG_UV) === 0) return { ok: false, reason: "USER_NOT_VERIFIED" };
  const signCount = ad.readUInt32BE(33);
  if (!(signCount > expected.previousSignCount || (signCount === 0 && expected.previousSignCount === 0))) {
    return { ok: false, reason: "SIGN_COUNTER_ROLLBACK" };
  }
  const pub = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(expected.key.qx.slice(2), "hex").toString("base64url"),
      y: Buffer.from(expected.key.qy.slice(2), "hex").toString("base64url"),
    },
    format: "jwk",
  });
  const msg = Buffer.concat([ad, createHash("sha256").update(a.clientDataJSON, "utf8").digest()]);
  const sig = Buffer.concat([Buffer.from(a.r.slice(2), "hex"), Buffer.from(a.s.slice(2), "hex")]);
  if (BigInt(a.s) > P256_N / 2n) return { ok: false, reason: "HIGH_S_SIGNATURE" };
  if (!verify("sha256", msg, { key: pub, dsaEncoding: "ieee-p1363" }, sig))
    return { ok: false, reason: "BAD_SIGNATURE" };
  return { ok: true, signCount };
}

/** Parses an ASN.1 DER ECDSA signature (as returned by navigator.credentials.get) into r and s. */
export function derToRS(der: Buffer): { r: bigint; s: bigint } {
  if (der[0] !== 0x30) throw new Error("not a DER sequence");
  let i = 2;
  const readInt = () => {
    if (der[i] !== 0x02) throw new Error("expected DER integer");
    const len = der[i + 1]!;
    const v = BigInt(`0x${der.subarray(i + 2, i + 2 + len).toString("hex") || "0"}`);
    i += 2 + len;
    return v;
  };
  return { r: readInt(), s: readInt() };
}

/**
 * Converts a browser assertion (authenticatorData, clientDataJSON, DER signature; base64url) into the
 * onchain WebAuthnAssertion, normalizing to low-s (an equivalent valid ECDSA signature).
 */
export function assertionFromBrowser(a: {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}): WebAuthnAssertion {
  const ad = Buffer.from(a.authenticatorData, "base64url");
  const json = Buffer.from(a.clientDataJSON, "base64url").toString("utf8");
  const { r, s } = derToRS(Buffer.from(a.signature, "base64url"));
  const low = s > P256_N / 2n ? P256_N - s : s;
  return {
    authenticatorData: `0x${ad.toString("hex")}`,
    clientDataJSON: json,
    r: `0x${r.toString(16).padStart(64, "0")}`,
    s: `0x${low.toString(16).padStart(64, "0")}`,
    challengeIndex: json.indexOf('"challenge"'),
    typeIndex: json.indexOf('"type"'),
  };
}

/** TEST helper: produces a browser-shaped assertion (DER signature) from the software authenticator. */
export function browserAssertion(
  auth: SoftwareAuthenticator,
  challenge: Hex,
  opts: Parameters<SoftwareAuthenticator["assert"]>[1] = {},
) {
  const a = auth.assert(challenge, opts);
  const r = BigInt(a.r);
  const s = BigInt(a.s);
  const intBytes = (v: bigint) => {
    let h = v.toString(16);
    if (h.length % 2) h = `0${h}`;
    let b = Buffer.from(h, "hex");
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    return Buffer.concat([Buffer.from([0x02, b.length]), b]);
  };
  const body = Buffer.concat([intBytes(r), intBytes(s)]);
  const der = Buffer.concat([Buffer.from([0x30, body.length]), body]);
  return {
    authenticatorData: Buffer.from(a.authenticatorData.slice(2), "hex").toString("base64url"),
    clientDataJSON: Buffer.from(a.clientDataJSON, "utf8").toString("base64url"),
    signature: der.toString("base64url"),
  };
}
