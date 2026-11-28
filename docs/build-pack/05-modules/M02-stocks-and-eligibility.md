# M02 — `packages/stocks` and `packages/eligibility`

**Goal:** pure, table-tested libraries for units, splits, the stock registry, corporate actions, eligibility rules and typed data.

**Read first:** `02-TDD.md` sections 4 and 6, `03-TEST-PLAN.md` unit section, `08-reference/schemas/*`.

**Tests first:** every vector file row; parser cases; typed-data hash equality with a forge-generated vector (write `contracts/script/TypedDataVectors.s.sol` that prints hashes for fixed inputs, commit its output to `08-reference/schemas/typed-data-vectors.json` in the repo).

**Steps**
1. `packages/stocks`: `toUIAmount`, `fromUIAmount`, `splitRaw`, `parseShares(text, decimals=8)`, `formatShares(raw, m)`, `Registry` (fetch all pages, cache, by symbol/address), `readMultiplier(client, asset)`, `corporateActions(client, asset, fromBlock)`.
2. `packages/eligibility`: `evaluate(input, config) → { result, reason }` exactly per `02-TDD.md` 6.2; `claimTicketTypedData`, `verdictTypedData`; `identityCommitment(channel, userId, salt)`.
3. Replace the Tyzer USDC 6-decimal assumptions in `packages/domain/src/money.ts` and `requests.ts` with asset-aware amounts using `packages/stocks`; keep USDC code paths out (no USDC in v0.1).
4. Remove the startup 6-decimal preflight; add an asset-registry preflight instead (each enabled asset reports `decimals() == 8`).

**Definition of Done**
- [ ] 100% of vector rows pass in TS; typed-data hashes equal the forge output.
- [ ] No floating point in either package (lint rule or grep test).
- [ ] No "USDC" or `6` decimals left in domain money code (grep test).
Commit: `feat: M02 stock units and eligibility rules`. Post: the raw vs UI units explainer with the multiplier example.
