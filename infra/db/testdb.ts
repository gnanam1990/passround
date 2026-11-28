// Creates an isolated, fully migrated database on the shared disposable test server.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { migrateUp } from "./migrate.ts";

export interface TestDatabase {
  url: string;
  pool: pg.Pool;
  drop(): Promise<void>;
}

function adminUrl(): string {
  const url = process.env.PASSROUND_TEST_PG_ADMIN_URL;
  if (!url) throw new Error("PASSROUND_TEST_PG_ADMIN_URL is not set; run tests through vitest global setup");
  return url;
}

export async function createTestDatabase(opts: { migrate?: boolean } = {}): Promise<TestDatabase> {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(adminUrl());
  u.pathname = `/${name}`;
  const url = u.toString();
  if (opts.migrate !== false) {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await migrateUp(c);
    await c.end();
  }
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  return {
    url,
    pool,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: adminUrl() });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}
