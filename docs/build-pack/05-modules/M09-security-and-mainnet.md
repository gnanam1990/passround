# M09 — Security review, mainnet, stats

**Goal:** a reviewed, verified mainnet deployment with tiny caps and a live public stats page.

**Read first:** `02-TDD.md` 3.3, 3.5, 9; `03-TEST-PLAN.md` red-team table.

**Steps**
1. Self-review against the threat model and red-team table; write `docs/SECURITY-REVIEW.md` (public, no secrets) with each item and its test.
2. Run the full test suite, fuzz with more runs, and a fork test against live stock tokens (if S3 allows).
3. Choose 3 launch assets from the registry (supply > 0, liquid, no pending corporate action) and compute raw caps from NAV (`02-TDD.md` 3.5). Write them in `DECISIONS.md`.
4. [HUMAN] owner approves and runs the mainnet deploy (owner = owner's wallet; deployer key used once), funds the paymaster with a small ETH amount, sets the signer.
5. Verify every contract on BaseScan. Write `OWNER-PERMISSIONS.md` and the README "Live now" section.
6. First real gift and claim between two owner-controlled accounts with tiny amounts [HUMAN], then a refund after a 1-hour expiry.
7. Stats page live on mainnet.

**Definition of Done**
- [ ] Contracts verified; addresses in `deployments/base-mainnet.json` and README.
- [ ] One mainnet fund, claim, ineligible refund and expiry refund, hashes in `PROVEN.md`.
- [ ] Builder Code attribution visible (dashboard screenshot or decoded suffix).
- [ ] README honesty section complete.
Commit: `feat: M09 mainnet deployment with tiny caps`. Post: "Passround is live on Base mainnet" with BaseScan links.
