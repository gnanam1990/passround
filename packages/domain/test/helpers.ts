// Shared fixtures for domain tests. Key material is generated per run (never committed).
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { Address, Hex } from "viem";
import {
  provisionAdapterAccount,
  provisionTenant,
  registerParty,
  TenantKeys,
  withTenantTx,
  type ChannelCommand,
  type DeploymentConfig,
  type JournalDeps,
  type KeyMaterial,
} from "../src/index.ts";

export function testKeyMaterial(): KeyMaterial {
  return { kek: randomBytes(32), commitmentKey: randomBytes(32), keyVersion: 1 };
}

export const DEPLOYMENT: DeploymentConfig = {
  chainId: 31337n,
  vault: "0x1111111111111111111111111111111111111111",
  bindingRegistry: "0x2222222222222222222222222222222222222222",
  usdc: "0x3600000000000000000000000000000000000000",
  asset: { symbol: "DEV", decimals: 8 },
};

export const POLICY_DIGEST: Hex = `0x${"5c".repeat(32)}`;

export const SENDER_WALLET: Address = "0x3333333333333333333333333333333333333333";
export const RECIPIENT_WALLET: Address = "0x4444444444444444444444444444444444444444";

export interface Fixture {
  material: KeyMaterial;
  tenantId: string;
  telegram: string;
  imessage: string;
  recipientMappingId: string;
  deps: JournalDeps;
}

export async function setupTenant(pool: pg.Pool, material = testKeyMaterial(), name = "Acme"): Promise<Fixture> {
  const { tenantId } = await provisionTenant(pool, material, name);
  const tg = await provisionAdapterAccount(pool, material, tenantId, "TELEGRAM");
  const im = await provisionAdapterAccount(pool, material, tenantId, "IMESSAGE");
  const keys = new TenantKeys(material, tenantId);
  const recipientMappingId = await withTenantTx(pool, tenantId, async (c) => {
    await registerParty(c, keys, "tg:id:1001", { status: "ACTIVE", wallet: SENDER_WALLET, reason: "fixture sender" });
    await registerParty(c, keys, "im:id:1001", { status: "ACTIVE", wallet: SENDER_WALLET, reason: "fixture sender" });
    const r = await registerParty(c, keys, "tg:@bob", {
      status: "ACTIVE",
      wallet: RECIPIENT_WALLET,
      reason: "fixture",
    });
    await registerParty(c, keys, "tg:@carol", { status: "UNLINKED", reason: "fixture unlinked" });
    return r.mappingId;
  });
  return {
    material,
    tenantId,
    telegram: tg.adapterAccountId,
    imessage: im.adapterAccountId,
    recipientMappingId,
    deps: { pool, keys: material, deployment: DEPLOYMENT, policyDigest: () => POLICY_DIGEST },
  };
}

export function inOneDay(): string {
  return new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function payCommand(
  fx: Fixture,
  over: Partial<ChannelCommand> = {},
  payload: Record<string, unknown> = {},
): ChannelCommand {
  return {
    tenantId: fx.tenantId,
    adapterAccountId: fx.telegram,
    channel: "TELEGRAM",
    sourceEventId: "update-9001",
    sourceMessageId: "msg-77",
    conversationRef: "chat-555",
    senderPlatformId: "1001",
    command: "PAY",
    provenance: "EXPLICIT_COMMAND",
    payload: {
      recipientAlias: "tg:@bob",
      amountMinor: "5000000",
      asset: "USDC",
      purpose: "Dinner reimbursement",
      modePreference: "AUTO",
      expiresAt: inOneDay(),
      ...payload,
    },
    ...over,
  };
}
