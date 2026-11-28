// Expand/contract SQL migration runner. Each migration is NNNN_name.up.sql with a matching
// NNNN_name.down.sql. Applied migrations are checksummed; editing an applied file fails closed.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");

export interface Migration {
  version: number;
  name: string;
  up: string;
  down: string;
  checksum: string;
}

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".up.sql"))
    .sort();
  return files.map((f) => {
    const m = /^(\d{4})_([a-z0-9_]+)\.up\.sql$/.exec(f);
    if (!m) throw new Error(`invalid migration file name: ${f}`);
    const base = f.slice(0, -".up.sql".length);
    const up = readFileSync(join(dir, f), "utf8");
    const down = readFileSync(join(dir, `${base}.down.sql`), "utf8");
    return {
      version: Number(m[1]),
      name: m[2]!,
      up,
      down,
      checksum: createHash("sha256").update(up).digest("hex"),
    };
  });
}

const LEDGER = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  name text NOT NULL,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

type Queryable = Pick<pg.Client, "query">;

export async function migrateUp(client: Queryable, migrations = loadMigrations()): Promise<number[]> {
  await client.query(LEDGER);
  await client.query("SELECT pg_advisory_lock(727001)");
  try {
    const { rows } = await client.query<{ version: number; checksum: string }>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version",
    );
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    const done: number[] = [];
    for (const m of migrations) {
      const existing = applied.get(m.version);
      if (existing !== undefined) {
        if (existing !== m.checksum) throw new Error(`migration ${m.version}_${m.name} was edited after being applied`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(m.up);
        await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
          m.version,
          m.name,
          m.checksum,
        ]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
      done.push(m.version);
    }
    return done;
  } finally {
    await client.query("SELECT pg_advisory_unlock(727001)");
  }
}

export async function migrateDownTo(
  client: Queryable,
  target: number,
  migrations = loadMigrations(),
): Promise<number[]> {
  await client.query(LEDGER);
  const { rows } = await client.query<{ version: number }>(
    "SELECT version FROM schema_migrations ORDER BY version DESC",
  );
  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  const undone: number[] = [];
  for (const { version } of rows) {
    if (version <= target) break;
    const m = byVersion.get(version);
    if (!m) throw new Error(`no down migration available for applied version ${version}`);
    await client.query("BEGIN");
    try {
      await client.query(m.down);
      await client.query("DELETE FROM schema_migrations WHERE version = $1", [version]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    }
    undone.push(version);
  }
  return undone;
}
