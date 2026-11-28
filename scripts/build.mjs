#!/usr/bin/env node
// Builds every owned artifact: contract bytecode/ABI (forge build), then verifies that
// committed generated files match a fresh regeneration, then typechecks the TS workspace.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { foundryBin, repoRoot } from "./foundry-bin.mjs";

function run(cmd, args, cwd = repoRoot) {
  console.log(`$ ${[cmd, ...args].join(" ")}`);
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && !cmd.endsWith(".exe"),
  });
  if (r.status !== 0) {
    console.error(`build step failed (exit ${r.status}): ${cmd}`);
    process.exit(r.status ?? 1);
  }
}

run(foundryBin("forge"), ["build", "--sizes"], join(repoRoot, "contracts"));
run("node", ["tools/harness/generate.mjs", "--check", "--strict"]);
run("pnpm", ["exec", "tsc", "-p", "tsconfig.json", "--noEmit"]);
// DR-0025: the React web app (typechecked with its own JSX config, then built into apps/web/dist).
run("pnpm", ["--filter", "@passround/web", "exec", "tsc", "-p", "tsconfig.json", "--noEmit"]);
run("pnpm", ["--filter", "@passround/web", "run", "build"]);
console.log("build: all owned artifacts built and generated files verified");
