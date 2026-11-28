# M03 — `PassroundVault`

**Goal:** the escrow contract in `02-TDD.md` section 3, with fuzz and invariant tests.

**Read first:** `02-TDD.md` 3 and 4, Tyzer `ClaimVault.sol` and `ClaimVaultV3.sol` (lifted in M00), `03-TEST-PLAN.md` contract section.

**Tests first:** all contract cases in the test plan, invariants 1–7, the shared vectors.

**Steps**
1. Start from the lifted ClaimVault: keep exact-delta `_pull` / `_push`, reentrancy guard, `block.timestamp` checks, channel codes, timelock helper.
2. Replace single `supportedAsset` with `AssetConfig` per asset and per-sender open accounting.
3. Add slots, `notBefore`, `audience`, `messageHash`.
4. Add `claim` with EIP-712 `ClaimTicket`, nonce and identity maps; `refundIneligible` with `IneligibleVerdict`; permissionless `refundExpired`; sender `cancel`.
5. Owner functions with delays per 3.3; `Ownable2Step`.
6. Use `transferWithMemo` / `transferFromWithMemo` through a minimal `IB20` interface; fall back to plain ERC-20 calls only in `MockERC20` tests.
7. `MockB20`: 8 decimals, settable `uiMultiplier`, `isAuthorized` hook that can block an address, per-feature pause, memo events, revert on transfer to itself.
8. Gas report for fund (1 and 50 slots), claim, refund.

**Definition of Done**
- [ ] All forge tests, fuzz (≥10,000 runs) and invariants (≥256 runs × depth 100) pass.
- [ ] No owner path moves gift funds (test enumerates every external function).
- [ ] Slither or equivalent static check run, findings triaged in `DECISIONS.md` (⚠ install only with owner OK if not present).
- [ ] NatSpec on every external function.
Commit: `feat: M03 PassroundVault with slots, tickets and refunds`. Post: the owner-permissions table.
