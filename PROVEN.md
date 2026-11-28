# PROVEN.md

What was actually run. A claim that is not here is not proven. Newest module last.

## M00 — repo, lift, CI (2026-11-28)

Machine: Windows 11, Node 22.23.1, pnpm 10.34.9, Foundry v1.9.0 (commit `6056c584`, pinned in `toolchain.json`).
Source baseline before the lift: `pnpm test` in the source clone at `5db6004` passed 78 files / 699 tests (exit 0).

| Command (repo root, branch `m00-lift`) | Exit | Result |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | lockfile in sync |
| `pnpm check:lift` | 0 | no never_copy path, no source-repo or Arc string; negative control (temp file with the Arc chain id) exits 1 |
| `pnpm verify` | 0 | pins, env, generated, hygiene: PASS |
| `pnpm format` | 0 | Prettier and `forge fmt --check` clean |
| `pnpm lint` | 0 | ESLint, 0 problems |
| `pnpm typecheck` | 0 | workspace and web app |
| `pnpm test` | 0 | Vitest: 24 files, 232 tests passed (after the review fixes; 222 before) |
| `pnpm test:contracts` | 0 | forge: 8 suites, 76 tests passed (incl. 5 invariants, 128 runs × depth 64) |
| `pnpm migrate:check` | 0 | 1 migration: up, down, re-up |
| `pnpm build` | 0 | forge build, strict generated check, web build |
| `pnpm test:web` | 0 | Playwright: 12 passed (6 flows × desktop and phone) |
| `python -I tools/vectors/verify_digest.py packages/domain/vectors/operation-digest.v1.json` | 0 | 7 PASS (2 valid, 5 invalid) |

Test-first evidence:
- `scripts/check-lift.test.mjs` failed before `scripts/check-lift.mjs` existed (module not found), then 28/29 passed with
  the real tree failing on 6 Arc chain-id lines, then 29/29 after the chain fix. After the review, 10 new cases (letter case, NUL, UTF-16, binary, CLI) failed first, then 39/39.
- `infra/db/migrate.test.ts` new tests failed on the 43-file history (`expected [ Array(43) ] to deeply equal [ '1_schema' ]`),
  then passed after the squash.

No transactions were sent. Nothing was deployed.
