// `pnpm migrate:check`: applies every migration to a disposable real PostgreSQL, rolls all of
// them back, then re-applies them, proving forward and backward migrations both execute.
import pg from "pg";
import { startEmbeddedPostgres } from "./embedded.ts";
import { loadMigrations, migrateDownTo, migrateUp } from "./migrate.ts";

const server = await startEmbeddedPostgres();
let code = 0;
try {
  const client = new pg.Client({ connectionString: server.adminUrl });
  await client.connect();
  const all = loadMigrations();
  const up1 = await migrateUp(client, all);
  const down = await migrateDownTo(client, 0, all);
  const up2 = await migrateUp(client, all);
  await client.end();
  console.log(`migrations: ${all.length} files; up=${up1.join(",")} down=${down.join(",")} reup=${up2.join(",")}`);
  if (up1.length !== all.length || down.length !== all.length || up2.length !== all.length) {
    console.error("migration round trip incomplete");
    code = 1;
  }
} catch (e) {
  console.error(`migration check failed: ${(e as Error).message}`);
  code = 1;
} finally {
  await server.stop();
}
process.exitCode = code;
