# M00 — Repo, lift from Tyzer, CI

**Goal:** a building, testing workspace in `gnanam1990/passround` made of the trimmed Tyzer code, with CI and a guard that keeps private files out.

**Read first:** `CLAUDE.md`, `08-reference/lift-manifest.json`, `00-context/04-builder-assets.md`.

**[HUMAN] before starting:** the owner chooses the licence. Check `@account-abstraction/contracts` licence in `../arcrelay/node_modules` or its package page first; if it is GPL-3.0, `contracts/` that inherit it must be GPL-3.0-compatible. Write the choice in `DECISIONS.md`.

**Tests first**
- `scripts/check-lift.test.mjs`: fails when any `never_copy` path or pattern exists; fails when a file contains `ArcRelay`, `arcrelay`, `5042002`, `rpc.testnet.arc` outside `LIFTED.md` and `docs/build-pack/` (the pack names the source repo on purpose); passes on the clean tree.
- Lifted package tests still run (delete only tests of removed features, and list each deleted test file in `LIFTED.md`).

**Steps**
1. Branch `m00-lift`. Record `../arcrelay` HEAD commit in `LIFTED.md`.
2. Copy every path in `copy`. Do not copy `never_copy` or `leave_out`.
3. Rename packages `@arcrelay/*` → `@passround/*`; EIP-712 domain names `ArcRelay…` → `Passround…`; product strings "Tyzer" → "Passround".
4. Trim `apps/api/src/server.ts`, `runtime.ts`, `workers.ts`, `me-routes.ts`: remove imports and routes for iMessage, allowance, console, x402, checkout, CCTP, bridge, gateway, ramp, docs pages, stats (rewritten later), and channels not kept.
5. Squash `infra/db` migrations into one schema file plus a test that the schema applies to an empty database.
6. Keep `Environment` but add `"base-sepolia" | "base-mainnet"` placeholders (real wiring is M04). Remove the 6-decimal preflight only behind a TODO pointing to M02 (do not delete logic you do not understand yet).
7. Add `scripts/check-lift.mjs` and the `pnpm check:lift` script.
8. CI `.github/workflows/ci.yml`: install, lint, typecheck, `pnpm test`, `pnpm check:lift`, `forge test` (Foundry 1.9+). PR template with Summary, Evidence, DoD, What is mocked.
9. README skeleton with the honesty sections (empty headings are fine) and the non-US notice.
10. After merge, protect `main` (`gh api -X PUT repos/gnanam1990/passround/branches/main/protection …` requiring the CI check and pull requests). The owner asked for this repo; this is allowed.

**Definition of Done**
- [ ] `pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm check:lift` pass; `forge test` passes.
- [ ] `LIFTED.md` lists source commit, every copied path, every deleted test.
- [ ] No `never_copy` path, no Arc chain id, no private document in the tree (`check:lift` green).
- [ ] LICENSE file matches the owner's choice.
- [ ] CI runs on the PR (or the owner's written go-ahead if billing still blocks Actions).

**Ship it:** see `CLAUDE.md` GitHub flow. Commit: `chore: M00 lift trimmed Tyzer workspace and CI`.

**Build-in-public post (draft only):** "Day 1 of Passround for #StocksMaxxing: started from our live chat-payments engine, cut it down to what stock gifts need. Public repo: github.com/gnanam1990/passround @buildonbase"
