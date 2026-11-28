// D-77, owner-run on a fresh server database: pnpm exec tsx --env-file=.env apps/api/scripts/setup-tenant.ts
// Migrates DATABASE_URL, then creates PASSROUND_TENANT_ID (and a Telegram adapter account when TELEGRAM_BOT_TOKEN is
// set). Safe to run again. Prints ids and the webhook path only: no keys, tokens or URLs with credentials.
import pg from "pg";
import { keyMaterialFromEnv } from "@passround/domain";
import { migrateUp } from "@passround/infra/migrate";
import { setupTenant } from "../src/setup-tenant.ts";

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL?.trim();
  const tenantId = process.env.PASSROUND_TENANT_ID?.trim();
  if (!url || !tenantId) throw new Error("DATABASE_URL and PASSROUND_TENANT_ID are required");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const applied = await migrateUp(client);
    console.log(`migrations applied: ${applied.length ? applied.join(", ") : "none (already up to date)"}`);
  } finally {
    await client.end();
  }
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const r = await setupTenant(pool, keyMaterialFromEnv(process.env), {
      tenantId,
      displayName: process.env.TENANT_DISPLAY_NAME?.trim() || "Passround",
      telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
    });
    console.log(`tenant ${r.tenantId}: ${r.created ? "created" : "already set up"}`);
    if (r.telegramAdapterId) console.log(`Telegram webhook path: /v1/channel-events/telegram/${r.telegramAdapterId}`);
  } finally {
    await pool.end();
  }
}

main().catch((e: unknown) => {
  console.error((e as Error).message.replace(/postgres(ql)?:\/\/\S+/g, "[database url]"));
  process.exitCode = 1;
});
