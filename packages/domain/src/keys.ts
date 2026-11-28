// Tenant-scoped key derivation, keyed commitments and envelope encryption (FR-15, INV-05, INV-08).
// Raw identifiers never reach durable storage except AES-256-GCM ciphertext under a tenant data key.
// Public/onchain values are HMAC commitments keyed per tenant, so they are nonidentifying and
// cannot be correlated across tenants or brute-forced from public phone numbers or handles.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import type { Hex } from "viem";
import { DomainError } from "./codes.ts";

export interface KeyMaterial {
  /** Key-encryption key (TENANT_KEY_ENCRYPTION_KEY), >= 32 bytes. */
  kek: Buffer;
  /** Commitment secret (IDENTITY_COMMITMENT_KEY), >= 32 bytes. */
  commitmentKey: Buffer;
  keyVersion: number;
}

export function keyMaterialFromEnv(env: NodeJS.ProcessEnv = process.env): KeyMaterial {
  const kek = env.TENANT_KEY_ENCRYPTION_KEY;
  const ck = env.IDENTITY_COMMITMENT_KEY;
  if (!kek || !ck) throw new Error("TENANT_KEY_ENCRYPTION_KEY and IDENTITY_COMMITMENT_KEY are required");
  const a = Buffer.from(kek, "base64");
  const b = Buffer.from(ck, "base64");
  if (a.length < 32 || b.length < 32) throw new Error("key material must be at least 32 bytes (base64)");
  return { kek: a, commitmentKey: b, keyVersion: 1 };
}

function uuidBytes(tenantId: string): Buffer {
  const hex = tenantId.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new DomainError("INVALID_REQUEST", "tenantId must be a UUID");
  return Buffer.from(hex, "hex");
}

export class TenantKeys {
  private readonly dek: Buffer;
  private readonly ck: Buffer;
  readonly keyVersion: number;

  constructor(
    material: KeyMaterial,
    readonly tenantId: string,
  ) {
    const salt = uuidBytes(tenantId);
    this.dek = Buffer.from(
      hkdfSync("sha256", material.kek, salt, `passround/identity-dek/v${material.keyVersion}`, 32),
    );
    this.ck = Buffer.from(hkdfSync("sha256", material.commitmentKey, salt, "passround/commitment/v1", 32));
    this.keyVersion = material.keyVersion;
  }

  /** Domain-separated keyed commitment: HMAC-SHA256(tenantKey, domain || len-prefixed parts). */
  commit(domain: string, ...parts: (string | Uint8Array)[]): Hex {
    const h = createHmac("sha256", this.ck);
    const d = Buffer.from(domain, "utf8");
    h.update(Buffer.from([d.length]));
    h.update(d);
    for (const p of parts) {
      const b = typeof p === "string" ? Buffer.from(p, "utf8") : Buffer.from(p);
      const len = Buffer.alloc(4);
      len.writeUInt32BE(b.length);
      h.update(len);
      h.update(b);
    }
    return `0x${h.digest("hex")}` as Hex;
  }

  encrypt(plaintext: string, aad: string): { nonce: Buffer; ciphertext: Buffer; keyVersion: number } {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.dek, nonce);
    c.setAAD(Buffer.from(`${this.tenantId}|${aad}`, "utf8"));
    const body = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
    return { nonce, ciphertext: Buffer.concat([body, c.getAuthTag()]), keyVersion: this.keyVersion };
  }

  decrypt(nonce: Buffer, ciphertext: Buffer, aad: string): string {
    const d = createDecipheriv("aes-256-gcm", this.dek, nonce);
    d.setAAD(Buffer.from(`${this.tenantId}|${aad}`, "utf8"));
    d.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    return Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()]).toString("utf8");
  }
}

export const DOMAINS = {
  tenant: "Passround.TenantCommitment.v1",
  adapterAccount: "Passround.AdapterAccountCommitment.v1",
  conversation: "Passround.Conversation.v1",
  sourceMessage: "Passround.SourceMessage.v1",
  sourceEvent: "Passround.SourceEvent.v1",
  senderPlatform: "Passround.SenderPlatform.v1",
  recipient: "Passround.RecipientCommitment.v1",
  aliasLookup: "Passround.AliasLookup.v1",
  purpose: "Passround.Purpose.v1",
  nonce: "Passround.OperationNonce.v1",
  fingerprint: "Passround.SemanticFingerprint.v1",
  deliveryTarget: "Passround.DeliveryTarget.v1",
} as const;
