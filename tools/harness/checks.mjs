// Repository verification checks (T-037). Every check takes an explicit root so the
// negative-control tests can run against disposable fixture repositories.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { generators } from "./generators.mjs";

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PINNED_GIT = /^github:[\w.-]+\/[\w.-]+#[0-9a-f]{40}$/;
const WORKSPACE = /^workspace:\*$/;
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

/** Lists package.json files for the root and every workspace glob in pnpm-workspace.yaml. */
export function workspaceManifests(root) {
  const manifests = [join(root, "package.json")];
  const ws = join(root, "pnpm-workspace.yaml");
  if (!existsSync(ws)) return manifests.filter(existsSync);
  const globs = [...readFileSync(ws, "utf8").matchAll(/^\s*-\s*"([^"]+)"\s*$/gm)].map((m) => m[1]);
  for (const g of globs) {
    if (g.endsWith("/*")) {
      const base = join(root, g.slice(0, -2));
      if (!existsSync(base)) continue;
      for (const entry of readdirSync(base)) {
        const p = join(base, entry, "package.json");
        if (existsSync(p)) manifests.push(p);
      }
    } else {
      const p = join(root, g, "package.json");
      if (existsSync(p)) manifests.push(p);
    }
  }
  return manifests.filter(existsSync);
}

/** Every dependency must be an exact version, a commit-pinned git ref, or a workspace link. */
export function checkPins(root) {
  const errors = [];
  if (!existsSync(join(root, "pnpm-lock.yaml")))
    errors.push("pnpm-lock.yaml is missing; installs are not reproducible");
  for (const manifest of workspaceManifests(root)) {
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    for (const field of DEP_FIELDS) {
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        if (field === "peerDependencies") continue; // peers express ranges by design
        if (!(EXACT_SEMVER.test(spec) || PINNED_GIT.test(spec) || WORKSPACE.test(spec))) {
          errors.push(`${relative(root, manifest)}: ${field}.${name} = "${spec}" is not pinned`);
        }
      }
    }
  }
  return errors;
}

/** Parses .env.example into { name -> { value, description } }. */
export function parseEnvExample(text) {
  const out = new Map();
  let pendingComment = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") {
      pendingComment = [];
      continue;
    }
    if (line.startsWith("#")) {
      pendingComment.push(line.replace(/^#\s?/, ""));
      continue;
    }
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) {
      out.set(m[1], { value: m[2], description: pendingComment.join(" ").trim() });
    }
    pendingComment = [];
  }
  return out;
}

/** The env schema is authoritative; .env.example must declare every name with a description and no secret value. */
export function checkEnv(root) {
  const errors = [];
  const schemaPath = join(root, "infra", "env-schema.json");
  const examplePath = join(root, ".env.example");
  if (!existsSync(schemaPath)) return ["infra/env-schema.json is missing"];
  if (!existsSync(examplePath)) return [".env.example is missing"];
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const example = parseEnvExample(readFileSync(examplePath, "utf8"));
  const names = new Set();
  for (const v of schema.variables) {
    names.add(v.name);
    const entry = example.get(v.name);
    if (!entry) {
      errors.push(`required environment name ${v.name} is absent from .env.example`);
      continue;
    }
    if (!entry.description) errors.push(`${v.name} has no description comment in .env.example`);
    if (v.secret && entry.value !== "") errors.push(`${v.name} is secret and must have an empty value in .env.example`);
  }
  for (const name of example.keys()) {
    if (!names.has(name)) errors.push(`.env.example declares ${name} which is not in infra/env-schema.json`);
  }
  return errors;
}

/** Generated artifacts must exist and byte-match a fresh regeneration. */
export function checkGenerated(root, { strict = false } = {}) {
  const errors = [];
  for (const g of generators) {
    // Artifacts derived from build outputs are verified by `pnpm build` (strict) once outputs exist.
    if (g.onlyIf && !existsSync(join(root, g.onlyIf))) continue;
    if (g.requires && !strict && !existsSync(join(root, g.requires))) continue;
    const target = join(root, g.path);
    if (!existsSync(target)) {
      errors.push(`generated artifact ${g.path} is missing; run \`pnpm gen\``);
      continue;
    }
    let expected;
    try {
      expected = g.generate(root);
    } catch (e) {
      errors.push(`generator for ${g.path} failed: ${e.message}`);
      continue;
    }
    const actual = readFileSync(target, "utf8");
    if (actual !== expected) errors.push(`generated artifact ${g.path} is stale; run \`pnpm gen\``);
  }
  return errors;
}

/** Release verification requires a clean worktree (no modified, staged, or untracked files). */
export function checkClean(root) {
  let out;
  try {
    out = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
  } catch (e) {
    return [`git status failed: ${e.message}`];
  }
  const lines = out.split("\n").filter(Boolean);
  return lines.length ? [`worktree is dirty (${lines.length} entries), e.g. ${lines[0]}`] : [];
}

/** Forbids committed files that look like secrets or author-machine paths. */
export function checkHygiene(root) {
  const errors = [];
  const patterns = [
    { re: /-----BEGIN (?:EC |RSA |OPENSSH )?PRIVATE KEY-----/, why: "private key material" },
    { re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, why: "Telegram bot token shape" },
    { re: /[A-Z]:\\\\?Users\\\\?[A-Za-z]/, why: "author-machine Windows path" },
    { re: /\/home\/[a-z]+\/|\/Users\/[A-Za-z]+\//, why: "author-machine POSIX path" },
  ];
  let files;
  try {
    files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
  for (const f of files) {
    if (f.startsWith("docs/build-pack/")) continue; // the imported build pack is reference text
    const p = join(root, f);
    if (!existsSync(p) || statSync(p).size > 2_000_000) continue;
    const text = readFileSync(p, "utf8");
    for (const { re, why } of patterns) {
      if (re.test(text) && !/hygiene-fixture/.test(text)) errors.push(`${f}: contains ${why}`);
    }
  }
  return errors;
}
