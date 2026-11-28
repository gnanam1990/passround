#!/usr/bin/env node
// Runs the GitHub Actions `ci` workflow locally: the exact `run:` steps of .github/workflows/ci.yml, in
// order, inside a fresh clone of the committed HEAD with a fresh package store. The workflow file is
// the single source of truth, so local CI and hosted CI cannot drift.
//
// Usage: pnpm ci:local [--ref <sha>] [--keep]
// Report: .ci-local/<sha>.json (gitignored).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Extracts `- run: <command>` steps from the workflow (single-line run steps only, by design). */
export function workflowRunSteps(yamlText) {
  const steps = [];
  for (const line of yamlText.split(/\r?\n/)) {
    const m = /^\s*-\s+run:\s*(.+?)\s*$/.exec(line);
    if (m) {
      if (m[1] === "|" || m[1] === ">") throw new Error("multi-line run steps are not supported by ci-local");
      steps.push(m[1]);
    }
  }
  return steps;
}

function sh(command, cwd, env) {
  const started = Date.now();
  const r = spawnSync(command, { cwd, shell: true, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  return { command, exitCode: r.status, durationMs: Date.now() - started, tail: out.split("\n").slice(-20).join("\n") };
}

function main() {
  const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" }).stdout.trim();
  const ref = opt("--ref") ?? git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain") !== "";
  const steps = workflowRunSteps(readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8"));
  if (!steps.length) throw new Error("no run steps found in ci.yml");

  const base = mkdtempSync(join(tmpdir(), "passround-ci-"));
  const work = join(base, "repo");
  const env = { ...process.env, CI: "true", npm_config_store_dir: join(base, "store") };
  delete env.npm_config_virtual_store_dir;

  const report = {
    recordKind: "LOCAL_CI_RUN",
    workflow: ".github/workflows/ci.yml",
    ref,
    sourceWorktreeDirty: dirty,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    startedAt: new Date().toISOString(),
    steps: [],
  };
  const record = (name, r) => {
    report.steps.push({ name, ...r, tail: r.tail.split(base).join("<ci-dir>") });
    console.log(`${r.exitCode === 0 ? "PASS" : "FAIL"} ${name} (${r.durationMs} ms)`);
    if (r.exitCode !== 0) console.log(r.tail);
    return r.exitCode === 0;
  };
  if (dirty) console.log("note: uncommitted changes are NOT included; CI runs the committed ref only");
  let ok = record(
    "checkout",
    sh(
      `git clone --quiet --no-hardlinks "${repo}" "${work}" && git -C "${work}" -c advice.detachedHead=false checkout --quiet ${ref}`,
      base,
      env,
    ),
  );
  for (const s of steps) {
    if (!ok) break;
    ok = record(s, sh(s, work, env));
  }
  report.finishedAt = new Date().toISOString();
  report.result = ok ? "PASS" : "FAIL";
  mkdirSync(join(repo, ".ci-local"), { recursive: true });
  const out = join(repo, ".ci-local", `${ref.slice(0, 12)}.json`);
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  if (!args.includes("--keep")) rmSync(base, { recursive: true, force: true });
  console.log(
    `local CI of ${ref.slice(0, 12)}: ${report.result} (${steps.length} workflow steps) -> .ci-local/${ref.slice(0, 12)}.json`,
  );
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
