#!/usr/bin/env node
// Clean-checkout reproducibility machinery (supplied by M00, executed for T-034 by M09).
// Clones the exact committed HEAD into a fresh directory, installs only from the lockfile
// with a fresh package store, bootstraps the pinned Foundry release, runs every gate, and
// writes a machine-readable report with tool versions, exit codes and artifact hashes.
//
// Usage: node scripts/clean-checkout.mjs [--ref <sha>] [--steps a,b,c] [--out <report.json>]
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};

// Evidence must not carry author-machine paths: replace them with stable placeholders.
const redactions = [];
function redact(text) {
  let out = text;
  for (const [from, to] of redactions) out = out.split(from).join(to);
  return out;
}

function sh(cmd, cmdArgs, cwd, env = {}) {
  const started = Date.now();
  const r = spawnSync(cmd, cmdArgs, {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    command: redact([cmd, ...cmdArgs].join(" ")),
    exitCode: r.status,
    durationMs: Date.now() - started,
    tail: redact(`${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").slice(-25).join("\n")),
  };
}

const ref = opt("--ref", sh("git", ["rev-parse", "HEAD"], repo).tail.trim());
const dirty = sh("git", ["status", "--porcelain"], repo).tail.trim();
const stepsWanted = opt("--steps", "install,bootstrap,verify,format,lint,typecheck,test,contracts,migrate,build").split(
  ",",
);

const base = mkdtempSync(join(tmpdir(), "passround-cc-"));
const work = join(base, "repo");
const store = join(base, "store");
redactions.push([work, "<checkout>"], [base, "<checkout-base>"], [repo, "<source-repo>"]);
redactions.push([work.replaceAll("\\", "/"), "<checkout>"], [repo.replaceAll("\\", "/"), "<source-repo>"]);
const env = { npm_config_virtual_store_dir: "", npm_config_store_dir: store, CI: "true" };
delete process.env.npm_config_virtual_store_dir;

const report = {
  recordKind: "CLEAN_CHECKOUT_EVIDENCE",
  sourceRef: ref,
  sourceWorktreeDirtyAtRun: dirty.length > 0,
  platform: `${process.platform}-${process.arch}`,
  node: process.version,
  startedAt: new Date().toISOString(),
  steps: [],
  artifacts: [],
};

function step(name, cmd, cmdArgs, cwd = work) {
  const mandatory = name === "clone" || name === "checkout" || name === "install" || name === "bootstrap";
  if (!mandatory && !stepsWanted.includes(name)) return true;
  const r = sh(cmd, cmdArgs, cwd, env);
  report.steps.push({ name, ...r });
  console.log(`${r.exitCode === 0 ? "PASS" : "FAIL"} ${name} (${r.durationMs} ms): ${r.command}`);
  if (r.exitCode !== 0) console.log(r.tail);
  return r.exitCode === 0;
}

let ok = step("clone", "git", ["clone", "--quiet", "--no-hardlinks", repo, work], base);
ok = ok && step("checkout", "git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", ref]);
if (ok) {
  report.pnpm = sh("pnpm", ["--version"], work, env).tail.trim();
  ok = step("install", "pnpm", ["install", "--frozen-lockfile"]);
  ok = ok && step("bootstrap", "node", ["scripts/bootstrap-foundry.mjs"]);
  const gates = [
    ["verify", "pnpm", ["verify:release"]],
    ["format", "pnpm", ["format"]],
    ["lint", "pnpm", ["lint"]],
    ["typecheck", "pnpm", ["typecheck"]],
    ["test", "pnpm", ["test"]],
    ["contracts", "pnpm", ["test:contracts"]],
    ["migrate", "pnpm", ["migrate:check"]],
    ["build", "pnpm", ["build"]],
  ];
  for (const [name, cmd, a] of gates) if (ok) ok = step(name, cmd, a);
  // Clean-tree after build: generated outputs must be gitignored or byte-identical.
  if (ok) {
    const st = sh("git", ["status", "--porcelain"], work);
    report.postBuildWorktreeClean = st.tail.trim() === "";
    if (!report.postBuildWorktreeClean) {
      ok = false;
      console.log(`FAIL post-build worktree dirty:\n${st.tail}`);
    }
  }
  const outDir = join(work, "contracts", "out");
  if (existsSync(outDir)) {
    const walk = (d) =>
      readdirSync(d).flatMap((f) => {
        const p = join(d, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    for (const f of walk(outDir).filter((p) =>
      /\/(ClaimVault|RecipientBindingRegistry)\.json$/.test(p.replaceAll("\\", "/")),
    )) {
      report.artifacts.push({
        path: relative(work, f).replaceAll("\\", "/"),
        sha256: createHash("sha256").update(readFileSync(f)).digest("hex"),
      });
    }
  }
}
report.finishedAt = new Date().toISOString();
report.result = ok ? "PASS" : "FAIL";
const out = opt("--out", null);
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(`report written to ${out}`);
}
if (!args.includes("--keep")) rmSync(base, { recursive: true, force: true });
console.log(`clean checkout of ${ref}: ${report.result}`);
process.exit(ok ? 0 : 1);
