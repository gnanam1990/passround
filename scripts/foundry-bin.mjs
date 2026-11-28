// Resolves the pinned Foundry binaries installed by scripts/bootstrap-foundry.mjs.
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export function foundryBin(name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const pinned = join(repoRoot, ".tools", "foundry", exe);
  if (existsSync(pinned)) return pinned;
  throw new Error(`pinned ${name} not found at ${pinned}; run \`pnpm bootstrap\` first`);
}
