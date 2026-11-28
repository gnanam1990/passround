// Owner-run, integration phase only (INTEGRATION.md, M04): pnpm exec tsx --env-file=.env packages/chain/scripts/sepolia-gift-run.ts
import { join } from "node:path";
import { runOnSepolia } from "./sepolia-gift-run-lib.ts";

runOnSepolia(join(import.meta.dirname, "..", "..", ".."), process.env).catch((e: unknown) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
