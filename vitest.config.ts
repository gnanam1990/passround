import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts", "tools/harness/test/**/*.test.mjs", "scripts/**/*.test.mjs"],
    exclude: ["**/node_modules/**", "docs/**", ".tools/**"],
    globalSetup: ["infra/db/global-setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: "forks",
  },
});
