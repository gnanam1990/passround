#!/usr/bin/env node
// `pnpm gen` writes generated artifacts; `--check` fails if any committed copy is missing or stale.
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generators } from "./generators.mjs";
import { checkGenerated } from "./checks.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
if (process.argv.includes("--check")) {
  const errors = checkGenerated(root, { strict: process.argv.includes("--strict") });
  for (const e of errors) console.error(`FAIL generated: ${e}`);
  process.exit(errors.length ? 1 : 0);
}
for (const g of generators) {
  if (g.onlyIf && !existsSync(join(root, g.onlyIf))) continue;
  const target = join(root, g.path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, g.generate(root));
  console.log(`generated ${g.path}`);
}
