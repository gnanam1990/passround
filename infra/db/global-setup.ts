// Vitest global setup: one disposable PostgreSQL server per test run. Each test file then
// creates its own isolated database through createTestDatabase().
import { startEmbeddedPostgres, type RunningPostgres } from "./embedded.ts";

let running: RunningPostgres | undefined;

export async function setup(): Promise<void> {
  if (process.env.PASSROUND_TEST_PG_ADMIN_URL) return; // externally provided server
  running = await startEmbeddedPostgres();
  process.env.PASSROUND_TEST_PG_ADMIN_URL = running.adminUrl;
}

export async function teardown(): Promise<void> {
  await running?.stop();
}
