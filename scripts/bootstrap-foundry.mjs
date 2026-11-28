#!/usr/bin/env node
// Downloads the pinned Foundry release into .tools/foundry and verifies its SHA-256
// against toolchain.json before extracting. Fails closed on any digest mismatch.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const toolchain = JSON.parse(readFileSync(join(root, "toolchain.json"), "utf8"));
const platformKey = `${process.platform}-${process.arch}`;
const asset = toolchain.foundry.assets[platformKey];
if (!asset || !asset.sha256) {
  console.error(`No pinned Foundry asset for ${platformKey}`);
  process.exit(2);
}
const dir = join(root, ".tools", "foundry");
const exe = process.platform === "win32" ? "forge.exe" : "forge";
const marker = join(dir, ".version");
if (existsSync(join(dir, exe)) && existsSync(marker) && readFileSync(marker, "utf8").trim() === asset.sha256) {
  console.log(`foundry ${toolchain.foundry.version} already present`);
  process.exit(0);
}
mkdirSync(dir, { recursive: true });
const url = `https://github.com/foundry-rs/foundry/releases/download/${toolchain.foundry.version}/${asset.file}`;
console.log(`downloading ${url}`);
const res = await fetch(url);
if (!res.ok) {
  console.error(`download failed: HTTP ${res.status}`);
  process.exit(3);
}
const buf = Buffer.from(await res.arrayBuffer());
const digest = createHash("sha256").update(buf).digest("hex");
if (digest !== asset.sha256) {
  console.error(`SHA-256 mismatch: expected ${asset.sha256}, got ${digest}`);
  process.exit(4);
}
const archive = join(root, ".tools", asset.file);
writeFileSync(archive, buf);
// On Windows use the system bsdtar: GNU tar from Git Bash parses "C:" as a remote host.
const tar =
  process.platform === "win32" ? join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "tar.exe") : "tar";
execFileSync(tar, [asset.file.endsWith(".zip") ? "-xf" : "-xzf", archive, "-C", dir], { stdio: "inherit" });
rmSync(archive);
writeFileSync(marker, asset.sha256 + "\n");
console.log(`foundry ${toolchain.foundry.version} installed to .tools/foundry (sha256 verified)`);
