#!/usr/bin/env node
// Runs the pinned forge test suite with --json and writes a redacted evidence summary
// (commit, clean-tree flag, per-test status, fuzz/invariant run counts, exit code).
// Usage: node tools/harness/forge-report.mjs --out evidence/m02/forge.json [forge test args...]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { foundryBin } from "../../scripts/foundry-bin.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const out = args[outIdx + 1];
const extra = args.filter((_, i) => i !== outIdx && i !== outIdx + 1);
const r = spawnSync(foundryBin("forge"), ["test", "--json", ...extra], {
  cwd: join(root, "contracts"),
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
});
const jsonStart = r.stdout.indexOf("{");
const raw = JSON.parse(r.stdout.slice(jsonStart));
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const suites = Object.entries(raw).map(([name, s]) => ({
  suite: name.replace(/^.*?(test\/)/, "$1"),
  tests: Object.entries(s.test_results).map(([t, v]) => ({
    test: t,
    status: v.status,
    kind: Object.keys(v.kind ?? {})[0] ?? null,
    runs: v.kind?.Fuzz?.runs ?? v.kind?.Invariant?.runs ?? null,
    calls: v.kind?.Invariant?.calls ?? null,
  })),
}));
const all = suites.flatMap((s) => s.tests);
const summary = {
  recordKind: "CONTRACT_TEST_EVIDENCE",
  commit: git("rev-parse", "HEAD"),
  worktreeClean: git("status", "--porcelain") === "",
  command: `forge test --json ${extra.join(" ")}`.trim(),
  forge: execFileSync(foundryBin("forge"), ["--version"], { encoding: "utf8" }).split("\n")[0],
  chain: "forge in-process EVM (chain id 31337), deterministic fuzz seed from foundry.toml",
  exitCode: r.status,
  totals: {
    tests: all.length,
    passed: all.filter((t) => t.status === "Success").length,
    // An opt-in test (e.g. the BASE_FORK_RPC fork simulation) reports Skipped; it is neither pass nor failure.
    skipped: all.filter((t) => t.status === "Skipped").length,
    failed: all.filter((t) => t.status !== "Success" && t.status !== "Skipped").length,
  },
  suites,
};
mkdirSync(dirname(join(root, out)), { recursive: true });
writeFileSync(join(root, out), JSON.stringify(summary, null, 2) + "\n");
console.log(
  `${summary.totals.passed}/${summary.totals.tests} passed at ${summary.commit.slice(0, 7)} (clean=${summary.worktreeClean}) -> ${out}`,
);
process.exit(r.status ?? 1);
