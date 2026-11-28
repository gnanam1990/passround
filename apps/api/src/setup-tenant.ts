// D-77: sets up a fresh server database for one tenant: the tenant row and, with Telegram, one adapter account (the
// Telegram webhook path is /v1/channel-events/telegram/<adapter id>). Safe to run again: existing rows are kept.
import type pg from "pg";
import { provisionAdapterAccount, provisionTenant, withAdminTx, type KeyMaterial } from "@passround/domain";

export interface TenantSetup {
  tenantId: string;
  /** False when the tenant already existed. */
  created: boolean;
  /** The active Telegram adapter account, or null when Telegram is not set up. */
  telegramAdapterId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function setupTenant(
  pool: pg.Pool,
  material: KeyMaterial,
  o: { tenantId: string; displayName: string; telegram: boolean },
): Promise<TenantSetup> {
  if (!UUID.test(o.tenantId)) throw new Error("tenantId must be a UUID");
  const exists = await withAdminTx(pool, (c) => c.query("SELECT 1 FROM tenants WHERE tenant_id = $1", [o.tenantId]));
  const created = exists.rowCount === 0;
  if (created) await provisionTenant(pool, material, o.displayName, o.tenantId);
  if (!o.telegram) return { tenantId: o.tenantId, created, telegramAdapterId: null };
  const found = await withAdminTx(pool, (c) =>
    c.query<{ id: string }>(
      `SELECT adapter_account_id::text AS id FROM adapter_accounts
        WHERE tenant_id = $1 AND channel = 'TELEGRAM' AND status = 'ACTIVE'
        ORDER BY adapter_account_id LIMIT 1`,
      [o.tenantId],
    ),
  );
  const telegramAdapterId =
    found.rows[0]?.id ?? (await provisionAdapterAccount(pool, material, o.tenantId, "TELEGRAM")).adapterAccountId;
  return { tenantId: o.tenantId, created, telegramAdapterId };
}
