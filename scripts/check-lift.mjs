// check:lift — keeps private files of the source repo and Arc-specific strings out of this public repo.
// Fails (exit 1) when a never_copy path from docs/build-pack/08-reference/lift-manifest.json exists, or when a
// file outside LIFTED.md and docs/build-pack/ names the source repo, the Arc chain id or the Arc RPC host.
// Scans what git would commit: tracked files plus untracked files that are not ignored.
// The command-line entry point is scripts/check-lift-cli.mjs.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// Built from pieces so this file passes its own check.
const FORBIDDEN = [["arc", "relay"].join(""), ["5042", "002"].join(""), ["rpc", "testnet", "arc"].join(".")];

/** Files allowed to name the source repo: the lift record and the imported build pack (exact case only). */
const STRING_ALLOWED = [(p) => p === "LIFTED.md", (p) => p.startsWith("docs/build-pack/")];

/** Paths under docs/ that belong to this repo (folders end in /). Everything else under docs/ is never_copy. */
const DOCS_ALLOWED = ["docs/build-pack/", "docs/posts/", "docs/evidence-public/", "docs/SPIKES.md"];

export function forbiddenStrings() {
  return [...FORBIDDEN];
}

/** Returns the never_copy rule a path breaks, or null. Case-insensitive: Windows checkouts ignore case. */
function neverCopyRule(rawPath) {
  const path = rawPath.toLowerCase();
  const segments = path.split("/");
  const dirs = segments.slice(0, -1);
  const base = segments.at(-1) ?? "";
  if (dirs.includes("evidence")) return "evidence/";
  if (dirs.includes(".devin")) return ".devin/";
  if (path.startsWith("data/")) return "data/";
  const docsAllowed = (d) => (d.endsWith("/") ? rawPath.startsWith(d) : rawPath === d);
  if (path.startsWith("docs/") && !DOCS_ALLOWED.some(docsAllowed)) return "docs/";
  if (base === "agents.md") return "AGENTS.md";
  if (base === "render.yaml") return "render.yaml";
  if (base === ".env") return ".env";
  if (base.startsWith(".env.") && base !== ".env.example") return ".env.*";
  return null;
}

/**
 * The text to scan. NUL bytes are removed so UTF-16 text (as Windows PowerShell writes it) and ASCII inside binary
 * files are scanned too; no file is skipped as "binary".
 */
function scannable(content) {
  return content.replaceAll("\u0000", "");
}

function defaultReadFile(path) {
  return readFileSync(join(repoRoot, path), "utf8");
}

/**
 * Pure check over a list of repo-relative paths (forward slashes).
 * @returns {{ path: string, kind: "never_copy" | "forbidden_string", rule: string, line?: number }[]}
 */
export function checkLift({ files, readFile = defaultReadFile }) {
  const problems = [];
  for (const path of files) {
    const rule = neverCopyRule(path);
    if (rule) {
      problems.push({ path, kind: "never_copy", rule });
      continue;
    }
    if (STRING_ALLOWED.some((allowed) => allowed(path))) continue;
    const content = readFile(path);
    if (typeof content !== "string") continue;
    for (const [index, text] of scannable(content).split("\n").entries()) {
      const lower = text.toLowerCase();
      const hit = FORBIDDEN.find((word) => lower.includes(word));
      if (hit) problems.push({ path, kind: "forbidden_string", rule: hit, line: index + 1 });
    }
  }
  return problems;
}

/** Paths git would commit, relative to the repo root. */
export function listRepoFiles(root = repoRoot) {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
  });
  return out
    .split("\u0000")
    .filter(Boolean)
    .filter((p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile());
}

/** Runs the check on this repository and sets the exit code. */
export function main() {
  const problems = checkLift({ files: listRepoFiles() });
  if (problems.length === 0) {
    console.log("check:lift ok — no never_copy path and no source-repo or Arc strings");
    return;
  }
  for (const p of problems) {
    const where = p.line ? `${p.path}:${p.line}` : p.path;
    console.error(`check:lift ${p.kind}: ${where} (${p.rule})`);
  }
  console.error(`check:lift failed: ${problems.length} problem(s)`);
  process.exitCode = 1;
}
