// Tenant and adapter-account provisioning (admin boundary only).
import type pg from "pg";
import type { Hex } from "viem";
import type { Channel } from "./codes.ts";
import { hexToBuf, withAdminTx } from "./db.ts";
import { DOMAINS, TenantKeys, type KeyMaterial } from "./keys.ts";

export interface ProvisionedTenant {
  tenantId: string;
  tenantCommitment: Hex;
}

export async function provisionTenant(
  pool: pg.Pool,
  material: KeyMaterial,
  displayName: string,
  tenantId: string = crypto.randomUUID(),
): Promise<ProvisionedTenant> {
  const keys = new TenantKeys(material, tenantId);
  const tenantCommitment = keys.commit(DOMAINS.tenant, tenantId);
  await withAdminTx(pool, (c) =>
    c.query("INSERT INTO tenants (tenant_id, tenant_commitment, display_name) VALUES ($1, $2, $3)", [
      tenantId,
      hexToBuf(tenantCommitment),
      displayName,
    ]),
  );
  return { tenantId, tenantCommitment };
}

export async function provisionAdapterAccount(
  pool: pg.Pool,
  material: KeyMaterial,
  tenantId: string,
  channel: Channel,
  adapterAccountId: string = crypto.randomUUID(),
): Promise<{ adapterAccountId: string; adapterAccountCommitment: Hex }> {
  const keys = new TenantKeys(material, tenantId);
  const adapterAccountCommitment = keys.commit(DOMAINS.adapterAccount, adapterAccountId);
  await withAdminTx(pool, (c) =>
    c.query(
      `INSERT INTO adapter_accounts (tenant_id, adapter_account_id, channel, adapter_account_commitment)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, adapterAccountId, channel, hexToBuf(adapterAccountCommitment)],
    ),
  );
  return { adapterAccountId, adapterAccountCommitment };
}
