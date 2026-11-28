// T-030 — cross-tenant isolation, enforced structurally by PostgreSQL row-level security.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import {
  acceptChannelCommand,
  exportSubject,
  getIntent,
  hexToBuf,
  retentionPurge,
  revokeIdentity,
  TenantKeys,
  withTenantTx,
  type IntentRecord,
} from "../src/index.ts";
import { payCommand, setupTenant, testKeyMaterial, type Fixture } from "./helpers.ts";

let db: TestDatabase;
let a: Fixture;
let b: Fixture;
let ia: IntentRecord;
let ib: IntentRecord;

beforeAll(async () => {
  db = await createTestDatabase();
  const material = testKeyMaterial(); // same deployment keys, different tenants
  a = await setupTenant(db.pool, material, "Tenant A");
  b = await setupTenant(db.pool, material, "Tenant B");
  // Colliding external message IDs, aliases, conversation refs and request IDs in both tenants.
  ia = ((await acceptChannelCommand(a.deps, payCommand(a, { sourceEventId: "collide-1" }))) as { intent: IntentRecord })
    .intent;
  ib = ((await acceptChannelCommand(b.deps, payCommand(b, { sourceEventId: "collide-1" }))) as { intent: IntentRecord })
    .intent;
});
afterAll(() => db.drop());

describe("T-030 cross-tenant isolation", () => {
  it("colliding external identifiers produce independent intents with tenant-scoped commitments", () => {
    expect(ia.intentId).not.toBe(ib.intentId);
    expect(ia.terms.tenantCommitment).not.toBe(ib.terms.tenantCommitment);
    expect(ia.terms.recipientCommitment).not.toBe(ib.terms.recipientCommitment);
    expect(ia.terms.conversationHash).not.toBe(ib.terms.conversationHash);
    expect(ia.sourceEventIdHash).not.toBe(ib.sourceEventIdHash);
  });

  it("a global operation digest cannot read another tenant's intent", async () => {
    const leaked = await withTenantTx(db.pool, b.tenantId, (c) => getIntent(c, b.tenantId, ia.intentId));
    expect(leaked).toBeNull();
    // Even a query that names tenant A explicitly returns nothing under tenant B's context.
    const forged = await withTenantTx(db.pool, b.tenantId, (c) =>
      c.query("SELECT * FROM payment_intents WHERE tenant_id = $1", [a.tenantId]),
    );
    expect(forged.rows).toHaveLength(0);
  });

  it("every tenant table is row-isolated for the runtime role", async () => {
    const tables = [
      "payment_intents",
      "intent_events",
      "channel_events",
      "channel_event_observations",
      "outbox_messages",
      "encrypted_identities",
      "recipients",
      "recipient_mapping_versions",
      "adapter_accounts",
      "tenants",
    ];
    for (const t of tables) {
      const rows = await withTenantTx(db.pool, b.tenantId, (c) => c.query(`SELECT DISTINCT tenant_id FROM ${t}`));
      expect(
        rows.rows.map((r) => r.tenant_id),
        t,
      ).toEqual([b.tenantId]);
    }
    const none = await withTenantTx(db.pool, crypto.randomUUID(), (c) =>
      c.query("SELECT count(*) FROM payment_intents"),
    );
    expect(Number(none.rows[0].count)).toBe(0);
  });

  it("writes into another tenant are refused by WITH CHECK", async () => {
    await expect(
      withTenantTx(db.pool, b.tenantId, (c) =>
        c.query("INSERT INTO lifecycle_events (tenant_id, action, actor) VALUES ($1, 'ACCESS_EXPORT', 'attacker')", [
          a.tenantId,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenantTx(db.pool, b.tenantId, (c) =>
        c.query("UPDATE payment_intents SET row_version = row_version WHERE intent_id = $1", [hexToBuf(ia.intentId)]),
      ),
    ).resolves.toMatchObject({ rowCount: 0 });
  });

  it("tenant A's adapter account cannot ingest under tenant B", async () => {
    await expect(
      acceptChannelCommand(b.deps, { ...payCommand(b, { sourceEventId: "cross" }), adapterAccountId: a.telegram }),
    ).rejects.toThrow(/adapter account is not valid/);
  });

  it("outbox routing stays inside the tenant", async () => {
    const r = await withTenantTx(db.pool, a.tenantId, (c) =>
      c.query("SELECT intent_id, adapter_account_id FROM outbox_messages"),
    );
    for (const row of r.rows) expect([a.telegram, a.imessage]).toContain(row.adapter_account_id);
  });

  it("encryption keys are tenant-scoped: tenant B's key cannot decrypt tenant A's ciphertext", () => {
    const ka = new TenantKeys(a.material, a.tenantId);
    const kb = new TenantKeys(b.material, b.tenantId);
    const sealed = ka.encrypt("chat-555", "CONVERSATION|x");
    expect(ka.decrypt(sealed.nonce, sealed.ciphertext, "CONVERSATION|x")).toBe("chat-555");
    expect(() => kb.decrypt(sealed.nonce, sealed.ciphertext, "CONVERSATION|x")).toThrow();
    expect(ka.commit("d", "x")).not.toBe(kb.commit("d", "x"));
  });

  it("a garbage tenant id is refused before any query", async () => {
    await expect(withTenantTx(db.pool, "'; DROP TABLE tenants; --", async () => 1)).rejects.toThrow(/UUID/);
  });
});

describe("NFR-08 data lifecycle", () => {
  it("exports, then crypto-shreds a subject while retaining financial evidence", async () => {
    const exported = await exportSubject(
      db.pool,
      a.material,
      a.tenantId,
      "CONVERSATION",
      "chat-555",
      "operator:privacy",
    );
    expect(exported.values).toEqual(["chat-555"]);
    const removed = await revokeIdentity(
      db.pool,
      a.material,
      a.tenantId,
      "CONVERSATION",
      "chat-555",
      "operator:privacy",
    );
    expect(removed).toBe(1);
    const after = await exportSubject(db.pool, a.material, a.tenantId, "CONVERSATION", "chat-555", "operator:privacy");
    expect(after.values).toEqual([]);
    const still = await withTenantTx(db.pool, a.tenantId, (c) => getIntent(c, a.tenantId, ia.intentId));
    expect(still?.terms.conversationHash).toBe(ia.terms.conversationHash);
    const log = await withTenantTx(db.pool, a.tenantId, (c) =>
      c.query("SELECT action FROM lifecycle_events ORDER BY lifecycle_id"),
    );
    expect(log.rows.map((r) => r.action)).toEqual(["ACCESS_EXPORT", "IDENTITY_REVOKED", "ACCESS_EXPORT"]);
    // Tenant B's identical raw identifier is unaffected.
    const bExport = await exportSubject(
      db.pool,
      b.material,
      b.tenantId,
      "CONVERSATION",
      "chat-555",
      "operator:privacy",
    );
    expect(bExport.values).toEqual(["chat-555"]);
  });

  it("retention purge removes only expired raw message identifiers and records the action", async () => {
    const purged = await retentionPurge(db.pool, b.tenantId, new Date(Date.now() + 1000), "job:retention");
    expect(purged).toBeGreaterThan(0);
    const kinds = await withTenantTx(db.pool, b.tenantId, (c) =>
      c.query("SELECT DISTINCT kind FROM encrypted_identities ORDER BY kind"),
    );
    expect(kinds.rows.map((r) => r.kind)).toEqual(["DELIVERY_TARGET", "RECIPIENT_ALIAS", "SENDER"]);
  });

  it("retention purge removes a reply address nothing needs any more, keeps one a live payment needs", async () => {
    const ids = await withTenantTx(db.pool, b.tenantId, async (c) => {
      const orphan = await c.query<{ identity_id: string }>(
        `INSERT INTO encrypted_identities (tenant_id, kind, subject_digest, key_version, nonce, ciphertext, created_at)
         VALUES ($1, 'DELIVERY_TARGET', $2, 1, $3, $4, now() - interval '40 days') RETURNING identity_id`,
        [b.tenantId, randomBytes(32), randomBytes(12), randomBytes(16)],
      );
      const live = await c.query<{ delivery_target_id: string }>(
        "SELECT delivery_target_id FROM payment_intents WHERE delivery_target_id IS NOT NULL AND state = 'DRAFT' LIMIT 1",
      );
      return { orphan: orphan.rows[0]!.identity_id, live: live.rows[0]!.delivery_target_id };
    });
    await retentionPurge(db.pool, b.tenantId, new Date(Date.now() + 1000), "job:retention");
    const left = await withTenantTx(db.pool, b.tenantId, (c) =>
      c.query<{ identity_id: string }>("SELECT identity_id FROM encrypted_identities WHERE kind = 'DELIVERY_TARGET'"),
    );
    const remaining = left.rows.map((r) => String(r.identity_id));
    expect(remaining).not.toContain(String(ids.orphan));
    expect(remaining).toContain(String(ids.live));
  });
});
