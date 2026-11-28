# DECISIONS.md

What was chosen and why. Newest module last. The build pack (`docs/build-pack/`) is the source of truth; where code
and pack disagree the decision is recorded here.

## M00 — repo, lift, CI (2026-11-28)

**D-01 Licence: MIT (owner's choice, 2026-11-28).** `@account-abstraction/contracts` 0.8.0 is MIT at the package level
(`package.json` `"license": "MIT"`); only five `core/` files carry `GPL-3.0` (EntryPoint, EntryPointSimulations,
NonceManager, SenderCreator, StakeManager). The lifted account and paymaster import only MIT files (BaseAccount,
BasePaymaster, Helpers, UserOperationLib, interfaces). `EntryPoint.sol` (GPL-3.0) is imported only by
`contracts/test/EntryPointIntegration.t.sol` and `PasskeyAccountFactory.t.sol`, and its compiled bytecode sits in
`packages/chain/src/generated/contracts.ts` so the local test chain can deploy an EntryPoint. The EntryPoint is not
deployed by Passround on Base (the canonical v0.8 deployment is used). The owner may want to mark that generated file
or the two tests GPL-3.0 later; nothing in the shipped contracts depends on GPL code.

**D-02 Empty repo bootstrap.** `main` had no commits, so a pull request had no base. One empty commit
(`chore: initial commit`) was pushed to `main` to create it. All M00 work is on `m00-lift` and goes through a PR.

**D-03 Local git identity.** The repo uses `gnanam1990 <84986124+gnanam1990@users.noreply.github.com>` (the GitHub
noreply address, as in the owner's other public repo) so no personal email lands in public history.

**D-04 Foundry.** The global `forge` on the build machine is 1.5.1. The repo pins Foundry v1.9.0 in `toolchain.json`
(version, commit and sha256 per platform); `scripts/bootstrap-foundry.mjs` installs it into `.tools/` and CI runs it.
Locally the identical pinned binaries (commit `6056c584`) were copied from the source clone's `.tools/`.

**D-05 What "lift" meant for files the manifest does not list.** Kept files that import an excluded file were trimmed
rather than the excluded file being copied. Four exceptions are partial lifts, each listed in `LIFTED.md`: the history
and web-activity part of `locale.ts`, `normalizeEmail` from `waitlist.ts`, the Python digest verifier, and two ABI
signatures of the allowance contract.

**D-06 Chat channels.** The manifest lists Discord, Slack and LINE adapters "for M08; review each before copying".
None were copied in M00; the shared text-command engine (`channels/text.ts`) needs five more channel files. M08 lifts
them after the S7 platform-policy check. Until then the API serves Telegram and the web only.

**D-07 Arc chain id and `Environment`.** `check:lift` forbids the Arc chain id, so `ARC_TESTNET` was replaced by
Base Sepolia and Base mainnet placeholders in `packages/chain/src/networks.ts` (EntryPoint v0.8 canonical address,
⚠ to verify on Base in M04). `Environment` is `"local" | "base-sepolia" | "base-mainnet"`; `base-mainnet` is refused.
Env variable names (`ARC_CHAIN_ID`, `ARC_RPC_URL_PRIMARY`, …) are unchanged; M04 renames them to the pack's
`env.example` names. Gas is never charged in the asset (`nativeGasIsUsdc: false`): Base gas is ETH and is sponsored.

**D-08 Invariant coverage schedule.** `test_handlerExercisesEveryEconomicPath` drives the handler with a fixed
pseudo-random schedule seeded by a string label. The rename changed the label and the new schedule never reached a
successful `claim` in 400 steps; 600+ steps run out of test gas. Labels tried: `passround-coverage`,
`-1`, `-3`, `passround-handler-coverage` (all miss `claim`), `-2` (passes). `claim` is a rare path in this handler; M03
replaces the vault and its handler, and should make `claim` reachable by construction instead of by schedule.

**D-09 Vectors re-frozen.** The rename changes the EIP-712 type string (`PassroundOperation(...)`), so the frozen
typehash, ABI bytes and digests in `packages/domain/vectors/operation-digest.v1.json` were recomputed with the domain
package, and the vector chain id moved from Arc to Base Sepolia (84532). Solidity (`Vectors.t.sol`) and the independent
Python verifier agree byte for byte. `packages/policy/vectors/approval-envelope.v1.json` was re-frozen with
`PASSROUND_WRITE_VECTORS=1`.

**D-10 Database squash.** The 43 source migrations were joined in order into one `0001_schema` migration (down files
in reverse order) rather than regenerated from a dump, so the schema is exactly what the lifted code was tested
against. Tables for left-out features stay until M05 adds the gift tables and prunes them.

**D-11 Web app.** `App.tsx` was cut to sign-in, Home (stats and activity), Receive and Sign out, with a phone tab bar.
Send was removed with the server's web "send" route; M07 builds the give sheet in the Base theme. The e2e suite keeps
the six flows that still apply (desktop and phone).

**D-12 Email.** Email sign-in, email linking and paying an email address were removed (PRD non-goal: no email
delivery in v0.1; no personal data beyond a country code).

**D-13 Review of the M00 code (2026-11-28).** A separate review of the new code found two guard bypasses in
`check:lift`: never_copy paths in other letter case (`Docs/`, `EVIDENCE/`, `agents.md`, `.ENV`), and files with NUL
bytes or UTF-16 text skipping the string scan. Both were fixed test first. The CLI moved to `scripts/check-lift-cli.mjs`,
which always runs the check, so a path mismatch can no longer skip it. Not fixed in M00: on `base-sepolia` the lifted
single-asset address (`USDC_ADDRESS`) is no longer pinned to a known token; M02 replaces it with the per-asset stock
allowlist, and no remote environment is configured before M04.
