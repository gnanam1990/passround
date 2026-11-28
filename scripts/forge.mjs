#!/usr/bin/env node
// Runs the pinned forge binary inside contracts/ with the given arguments.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { foundryBin, repoRoot } from "./foundry-bin.mjs";

const result = spawnSync(foundryBin("forge"), process.argv.slice(2), {
  cwd: join(repoRoot, "contracts"),
  stdio: "inherit",
});
process.exit(result.status ?? 1);
