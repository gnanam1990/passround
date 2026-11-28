// T-037 — repository baseline verification harness, including the planned negative controls.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkClean, checkEnv, checkGenerated, checkPins, parseEnvExample } from "../checks.mjs";
import { generateContractArtifacts } from "../generators.mjs";

const GENERATED = join("packages", "chain", "src", "generated", "contracts.ts");
const ARTIFACTS = [
  ["ClaimVault", "ClaimVault.sol"],
  ["ClaimVaultV3", "ClaimVaultV3.sol"],
  ["RecipientBindingRegistry", "RecipientBindingRegistry.sol"],
  ["PasskeyAccount", "PasskeyAccount.sol"],
  ["PasskeyAccountFactory", "PasskeyAccountFactory.sol"],
  ["SponsorPaymaster", "SponsorPaymaster.sol"],
  ["DevToken", "DevToken.sol"],
  ["EntryPoint", "EntryPoint.sol"],
];

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
let fx;

function git(...args) {
  return execFileSync("git", args, { cwd: fx, encoding: "utf8" });
}

beforeEach(() => {
  fx = mkdtempSync(join(tmpdir(), "passround-harness-"));
  for (const f of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", ".env.example"]) {
    cpSync(join(repo, f), join(fx, f));
  }
  mkdirSync(join(fx, "infra"), { recursive: true });
  cpSync(join(repo, "infra", "env-schema.json"), join(fx, "infra", "env-schema.json"));
  mkdirSync(join(fx, "packages", "domain"), { recursive: true });
  cpSync(join(repo, "packages", "domain", "package.json"), join(fx, "packages", "domain", "package.json"));
  // A minimal forge output, so the contract-artifact generator has something to read.
  for (const [name, file] of ARTIFACTS) {
    mkdirSync(join(fx, "contracts", "out", file), { recursive: true });
    writeFileSync(
      join(fx, "contracts", "out", file, `${name}.json`),
      JSON.stringify({ abi: [], bytecode: { object: "0x00" } }),
    );
  }
  mkdirSync(dirname(join(fx, GENERATED)), { recursive: true });
  writeFileSync(join(fx, GENERATED), generateContractArtifacts(fx));
});

afterEach(() => rmSync(fx, { recursive: true, force: true }));

describe("T-037 positive baseline", () => {
  it("the real repository passes pins, env and generated checks", () => {
    expect(checkPins(repo)).toEqual([]);
    expect(checkEnv(repo)).toEqual([]);
    expect(checkGenerated(repo)).toEqual([]);
  });

  it("a faithful fixture copy passes every non-release check", () => {
    expect(checkPins(fx)).toEqual([]);
    expect(checkEnv(fx)).toEqual([]);
    expect(checkGenerated(fx)).toEqual([]);
  });
});

describe("T-037 negative controls", () => {
  it("fails for an intentionally unpinned dependency", () => {
    const p = join(fx, "packages", "domain", "package.json");
    const pkg = JSON.parse(readFileSync(p, "utf8"));
    pkg.dependencies = { viem: "^2.0.0" };
    writeFileSync(p, JSON.stringify(pkg));
    const errors = checkPins(fx);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/viem = "\^2\.0\.0" is not pinned/);
  });

  it("fails for an unpinned git dependency and a missing lockfile", () => {
    const p = join(fx, "package.json");
    const pkg = JSON.parse(readFileSync(p, "utf8"));
    pkg.devDependencies["forge-std"] = "github:foundry-rs/forge-std#master";
    writeFileSync(p, JSON.stringify(pkg));
    rmSync(join(fx, "pnpm-lock.yaml"));
    const errors = checkPins(fx);
    expect(errors.some((e) => /pnpm-lock\.yaml is missing/.test(e))).toBe(true);
    expect(errors.some((e) => /forge-std/.test(e))).toBe(true);
  });

  it("fails for an absent required environment name", () => {
    const p = join(fx, ".env.example");
    const text = readFileSync(p, "utf8").replace(/^DATABASE_URL=.*$/m, "");
    writeFileSync(p, text);
    expect(checkEnv(fx)).toContain("required environment name DATABASE_URL is absent from .env.example");
  });

  it("fails when a secret carries a value or a name lacks a description", () => {
    const p = join(fx, ".env.example");
    let text = readFileSync(p, "utf8").replace(/^TELEGRAM_BOT_TOKEN=$/m, "TELEGRAM_BOT_TOKEN=do-not-commit");
    text += "\nUNDECLARED_NAME=\n";
    writeFileSync(p, text);
    const errors = checkEnv(fx);
    expect(errors).toContain("TELEGRAM_BOT_TOKEN is secret and must have an empty value in .env.example");
    expect(errors.some((e) => /UNDECLARED_NAME which is not in infra\/env-schema\.json/.test(e))).toBe(true);
  });

  it("fails for a missing generated artifact", () => {
    rmSync(join(fx, GENERATED));
    expect(checkGenerated(fx)[0]).toMatch(/generated\/contracts\.ts is missing/);
  });

  it("fails for a stale generated artifact", () => {
    writeFileSync(join(fx, GENERATED), "hand edited\n");
    expect(checkGenerated(fx)[0]).toMatch(/is stale/);
  });

  it("fails the release check on a dirty tree and passes once committed", () => {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "harness@example.invalid");
    git("config", "user.name", "harness");
    git("config", "core.autocrlf", "false");
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    expect(checkClean(fx)).toEqual([]);
    writeFileSync(join(fx, "untracked.txt"), "dirty");
    expect(checkClean(fx)[0]).toMatch(/worktree is dirty/);
  });
});

describe("env example parser", () => {
  it("associates the preceding comment block as the description", () => {
    const m = parseEnvExample("# one\n# two\nA_B=\n\nC=x\n");
    expect(m.get("A_B")).toEqual({ value: "", description: "one two" });
    expect(m.get("C")).toEqual({ value: "x", description: "" });
  });
});
