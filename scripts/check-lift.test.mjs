// Tests for scripts/check-lift.mjs: the guard that keeps private source-repo files and Arc-specific
// strings out of this public repo. The forbidden words are built from pieces so this file passes its own check.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkLift, forbiddenStrings, listRepoFiles } from "./check-lift.mjs";

const SOURCE_NAME = ["arc", "relay"].join("");
const SOURCE_CAMEL = ["Arc", "Relay"].join("");
const ARC_CHAIN_ID = ["5042", "002"].join("");
const ARC_RPC = ["rpc", "testnet", "arc"].join(".");

/** Runs the guard over an in-memory tree. */
function run(tree) {
  return checkLift({ files: Object.keys(tree), readFile: (path) => tree[path] });
}

const clean = {
  "README.md": "# Passround\n",
  "LIFTED.md": `Lifted from gnanam1990/${SOURCE_NAME} (${SOURCE_CAMEL}).\n`,
  "docs/build-pack/README.md": `Source: ${SOURCE_NAME}, chain ${ARC_CHAIN_ID}, ${ARC_RPC}\n`,
  "docs/posts/M00.md": "Day 1 of Passround\n",
  "docs/SPIKES.md": "# Spikes\n",
  ".env.example": "PUBLIC_BASE_URL=\n",
  "packages/domain/src/index.ts": "export const x = 1;\n",
};

describe("check-lift", () => {
  it("passes on a clean tree", () => {
    expect(run(clean)).toEqual([]);
  });

  it.each([
    "evidence/run-1.json",
    ".devin/config.yml",
    "AGENTS.md",
    "render.yaml",
    ".env",
    ".env.local",
    ".env.production",
    "data/users.csv",
    "docs/security/threat-model.md",
    "docs/release/checklist.md",
    "docs/operations/runbook.md",
    "docs/status/today.md",
    "docs/handoffs/note.md",
    "docs/decisions/DR-0001.md",
    "docs/spec/prd.md",
    "docs/anything-else.md",
    "docs/SPIKES.md.private",
    "apps/api/evidence/x.json",
  ])("fails when the never_copy path %s exists", (path) => {
    const problems = run({ ...clean, [path]: "x" });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ path, kind: "never_copy" });
  });

  it.each([
    ["source repo name", `import x from "@${SOURCE_NAME}/domain";`],
    ["source product name", `const name = "${SOURCE_CAMEL}ClaimVault";`],
    ["Arc chain id", `export const CHAIN_ID = ${ARC_CHAIN_ID};`],
    ["Arc RPC host", `const rpc = "https://${ARC_RPC}.network";`],
    ["upper-case source name", `ENV_${SOURCE_NAME.toUpperCase()}_KEY=1`],
  ])("fails when a file contains the %s", (_label, content) => {
    const problems = run({ ...clean, "apps/api/src/config.ts": content });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ path: "apps/api/src/config.ts", kind: "forbidden_string" });
  });

  it("allows the forbidden strings in LIFTED.md and docs/build-pack/ only", () => {
    const text = `${SOURCE_NAME} ${ARC_CHAIN_ID} ${ARC_RPC}`;
    expect(run({ ...clean, "LIFTED.md": text, "docs/build-pack/08-reference/x.json": text })).toEqual([]);
    expect(run({ ...clean, "docs/posts/M00.md": text })).toHaveLength(1);
    expect(run({ ...clean, "lifted.md": text })).toHaveLength(1);
  });

  it("reports the line number of each forbidden string", () => {
    const problems = run({ ...clean, "a.ts": `ok\nok\nconst id = ${ARC_CHAIN_ID};\n` });
    expect(problems[0]).toMatchObject({ path: "a.ts", line: 3 });
  });

  it.each(["Docs/security/x.md", "EVIDENCE/a.json", "agents.md", ".ENV", ".Devin/x", "Render.yaml", "DATA/x.csv"])(
    "matches never_copy paths whatever their case: %s",
    (path) => {
      expect(run({ ...clean, [path]: "x" })).toMatchObject([{ path, kind: "never_copy" }]);
    },
  );

  it("still scans a text file that has a NUL byte near the top", () => {
    expect(run({ ...clean, "a.ts": `\u0000\nconst x = "${SOURCE_NAME}";` })).toHaveLength(1);
  });

  it("scans UTF-16 text (as Windows PowerShell writes it)", () => {
    const utf16 = [...`id ${ARC_CHAIN_ID}`].map((ch) => `${ch}\u0000`).join("");
    expect(run({ ...clean, "notes.txt": `��${utf16}` })).toHaveLength(1);
  });

  it("finds the strings inside binary files too", () => {
    expect(run({ ...clean, "apps/web/src/logo.png": `\u0000\u0001${SOURCE_NAME}` })).toHaveLength(1);
  });

  it("the CLI always runs the check (no main-module detection that can fail open)", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.scripts["check:lift"]).toBe("node scripts/check-lift-cli.mjs");
    expect(readFileSync("scripts/check-lift-cli.mjs", "utf8")).toMatch(/^main\(\);$/m);
  });

  it("covers every never_copy entry in the build pack's lift manifest", () => {
    const manifest = JSON.parse(readFileSync("docs/build-pack/08-reference/lift-manifest.json", "utf8"));
    for (const entry of manifest.never_copy) {
      const path = entry.endsWith("/") ? `${entry}file.txt` : entry.replace("*", "local");
      expect(run({ ...clean, [path]: "x" }), entry).toHaveLength(1);
    }
  });

  it("exposes the forbidden strings it looks for", () => {
    expect(forbiddenStrings()).toEqual(expect.arrayContaining([ARC_CHAIN_ID, ARC_RPC]));
  });

  it("allows public evidence screenshots under docs/evidence-public/ (M06), but not other docs folders", () => {
    expect(run({ ...clean, "docs/evidence-public/m06-group-card.png": "png" })).toEqual([]);
    expect(run({ ...clean, "docs/evidence/m06.png": "png" })).toHaveLength(1);
  });

  it("passes on this repository's tree", () => {
    const files = listRepoFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(checkLift({ files })).toEqual([]);
  });
});
