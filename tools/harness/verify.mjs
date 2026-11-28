#!/usr/bin/env node
// Read-only repository gate. Usage: node tools/harness/verify.mjs [--release] [--root <dir>]
// --release additionally requires a clean worktree (DELIVERY.md review gates).
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkClean, checkEnv, checkGenerated, checkHygiene, checkPins } from "./checks.mjs";

const args = process.argv.slice(2);
const rootIdx = args.indexOf("--root");
const root = rootIdx >= 0 ? resolve(args[rootIdx + 1]) : join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const checks = [
  ["pins", checkPins],
  ["env", checkEnv],
  ["generated", checkGenerated],
  ["hygiene", checkHygiene],
];
if (args.includes("--release")) checks.push(["clean", checkClean]);

let failed = 0;
for (const [name, fn] of checks) {
  const errors = fn(root);
  if (errors.length) {
    failed += 1;
    for (const e of errors) console.error(`FAIL ${name}: ${e}`);
  } else {
    console.log(`PASS ${name}`);
  }
}
process.exit(failed ? 1 : 0);
