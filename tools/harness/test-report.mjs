#!/usr/bin/env node
// Runs vitest for the given paths and writes a redacted, machine-readable evidence summary:
// exact commit, clean-tree flag, command, exit code, per-test status. Absolute paths are removed.
// Usage: node tools/harness/test-report.mjs --out evidence/m01/vitest.json <paths...>
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const out = args[outIdx + 1];
const paths = args.filter((_, i) => i !== outIdx && i !== outIdx + 1);
const tmp = mkdtempSync(join(tmpdir(), "passround-vitest-"));
const raw = join(tmp, "report.json");
const cmd = ["exec", "vitest", "run", "--reporter=json", `--outputFile=${raw}`, ...paths];
const r = spawnSync("pnpm", cmd, { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
const report = JSON.parse(readFileSync(raw, "utf8"));
rmSync(tmp, { recursive: true, force: true });
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const summary = {
  recordKind: "TEST_EVIDENCE",
  commit: git("rev-parse", "HEAD"),
  worktreeClean: git("status", "--porcelain") === "",
  command: `pnpm ${["exec", "vitest", "run", ...paths].join(" ")}`,
  exitCode: r.status,
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  totals: {
    files: report.numTotalTestSuites,
    tests: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests + report.numTodoTests,
  },
  files: report.testResults.map((f) => ({
    file: relative(root, f.name).replaceAll("\\", "/"),
    status: f.status,
    tests: f.assertionResults.map((t) => ({ title: [...t.ancestorTitles, t.title].join(" > "), status: t.status })),
  })),
};
mkdirSync(dirname(join(root, out)), { recursive: true });
writeFileSync(join(root, out), JSON.stringify(summary, null, 2) + "\n");
console.log(
  `${summary.totals.passed}/${summary.totals.tests} passed at ${summary.commit.slice(0, 7)} (clean=${summary.worktreeClean}) -> ${out}`,
);
process.exit(r.status ?? 1);
