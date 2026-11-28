// The tenant setup for a fresh server database: it creates the tenant and one Telegram adapter account once, and a
// second run changes nothing and returns the same adapter id (the webhook path stays the same).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KeyMaterial } from "@passround/domain";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import { setupTenant } from "../src/setup-tenant.ts";

let db: TestDatabase;
const material: KeyMaterial = { kek: randomBytes(32), commitmentKey: randomBytes(32), keyVersion: 1 };
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db?.drop());

describe("setupTenant", () => {
  it("creates the tenant and a Telegram adapter once, and is safe to run again", async () => {
    const tenantId = randomUUID();
    const first = await setupTenant(db.pool, material, { tenantId, displayName: "Passround", telegram: true });
    expect(first).toMatchObject({ tenantId, created: true });
    expect(first.telegramAdapterId).toMatch(/^[0-9a-f-]{36}$/);

    const again = await setupTenant(db.pool, material, { tenantId, displayName: "Passround", telegram: true });
    expect(again).toEqual({ tenantId, created: false, telegramAdapterId: first.telegramAdapterId });

    const t = await db.pool.query(`SELECT status FROM tenants WHERE tenant_id = $1`, [tenantId]);
    expect(t.rows).toEqual([{ status: "ACTIVE" }]);
    const a = await db.pool.query(`SELECT channel, status FROM adapter_accounts WHERE tenant_id = $1`, [tenantId]);
    expect(a.rows).toEqual([{ channel: "TELEGRAM", status: "ACTIVE" }]);
  });

  it("makes no adapter account without Telegram, and refuses a bad tenant id", async () => {
    const tenantId = randomUUID();
    expect(await setupTenant(db.pool, material, { tenantId, displayName: "P", telegram: false })).toEqual({
      tenantId,
      created: true,
      telegramAdapterId: null,
    });
    await expect(
      setupTenant(db.pool, material, { tenantId: "nope", displayName: "P", telegram: false }),
    ).rejects.toThrow(/UUID/);
  });
});
