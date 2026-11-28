// Transaction boundaries. Runtime work always executes as the non-owner role passround_app with
// the tenant pinned via SET LOCAL, so PostgreSQL row-level security enforces INV-08 structurally.
import { createHash } from "node:crypto";
import type pg from "pg";
import { DomainError } from "./codes.ts";

export type Tx = pg.PoolClient;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function inTx<T>(pool: pg.Pool, setup: (c: Tx) => Promise<void>, fn: (c: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setup(client);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function withTenantTx<T>(pool: pg.Pool, tenantId: string, fn: (c: Tx) => Promise<T>): Promise<T> {
  if (!UUID.test(tenantId)) throw new DomainError("INVALID_REQUEST", "tenantId must be a UUID");
  return inTx(
    pool,
    async (c) => {
      await c.query("SET LOCAL ROLE passround_app");
      await c.query("SELECT set_config('passround.tenant_id', $1, true)", [tenantId]);
    },
    fn,
  );
}

/** Provisioning-only boundary (tenant and adapter account creation). Never used by request paths. */
export async function withAdminTx<T>(pool: pg.Pool, fn: (c: Tx) => Promise<T>): Promise<T> {
  return inTx(pool, async () => {}, fn);
}

export function hexToBuf(h: string): Buffer {
  return Buffer.from(h.startsWith("0x") ? h.slice(2) : h, "hex");
}

export function bufToHex(b: Buffer | Uint8Array): `0x${string}` {
  return `0x${Buffer.from(b).toString("hex")}`;
}

/**
 * Records a challenge as used, durably and across processes. Returns false if it was already used.
 * Only a SHA-256 digest is stored. Expired rows are pruned by the lifecycle job.
 */
export async function consumeChallengeOnce(
  c: Tx,
  purpose: string,
  challenge: string,
  ttlSeconds: number,
): Promise<boolean> {
  const digest = createHash("sha256").update(`${purpose}|${challenge}`, "utf8").digest();
  const r = await c.query(
    `INSERT INTO used_challenges (purpose, challenge_digest, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
     ON CONFLICT (purpose, challenge_digest) DO NOTHING`,
    [purpose, digest, ttlSeconds],
  );
  return r.rowCount === 1;
}
