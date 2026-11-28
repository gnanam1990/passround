// T-037 — the migration entry point runs forward and backward on a real disposable PostgreSQL.
import { describe, expect, it } from "vitest";
import pg from "pg";
import { createTestDatabase } from "./testdb.ts";
import { loadMigrations, migrateDownTo, migrateUp } from "./migrate.ts";

describe("migration runner", () => {
  it("applies, rolls back and reapplies every migration", async () => {
    const db = await createTestDatabase({ migrate: false });
    try {
      const c = await db.pool.connect();
      try {
        const all = loadMigrations();
        expect(await migrateUp(c)).toEqual(all.map((m) => m.version));
        expect(await migrateUp(c)).toEqual([]); // idempotent
        expect(await migrateDownTo(c, 0)).toEqual(all.map((m) => m.version).reverse());
        expect(await migrateUp(c)).toEqual(all.map((m) => m.version));
      } finally {
        c.release();
      }
    } finally {
      await db.drop();
    }
  });

  it("the lifted history is squashed into one schema migration, followed by Passround's own", () => {
    const all = loadMigrations();
    expect(all.map((m) => `${m.version}_${m.name}`)).toEqual([
      "1_schema",
      "2_gifts",
      "3_gift_channels",
      "4_web_passkeys",
      "5_web_hardening",
    ]);
  });

  it("the migrations apply to an empty database and create the core and gift tables", async () => {
    const db = await createTestDatabase({ migrate: false });
    try {
      const c = await db.pool.connect();
      try {
        expect(await migrateUp(c)).toEqual([1, 2, 3, 4, 5]);
        const r = await c.query<{ table_name: string }>(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        );
        const tables = new Set(r.rows.map((x) => x.table_name));
        for (const t of [
          "tenants",
          "payment_intents",
          "intent_events",
          "outbox_messages",
          "schema_migrations",
          "gifts",
          "gift_slots",
          "eligibility_checks",
          "tickets",
          "gift_approvals",
          "gift_notices",
          "corporate_actions",
          "chain_cursors",
          "gift_cards",
          "gift_accounts",
        ])
          expect(tables, t).toContain(t);
      } finally {
        c.release();
      }
    } finally {
      await db.drop();
    }
  });

  it("fails closed when an applied migration file is edited", async () => {
    const db = await createTestDatabase();
    try {
      const c = new pg.Client({ connectionString: db.url });
      await c.connect();
      const tampered = loadMigrations().map((m, i) => (i === 0 ? { ...m, checksum: "0".repeat(64) } : m));
      await expect(migrateUp(c, tampered)).rejects.toThrow(/was edited after being applied/);
      await c.end();
    } finally {
      await db.drop();
    }
  });
});
