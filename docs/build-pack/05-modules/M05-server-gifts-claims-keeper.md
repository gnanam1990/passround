# M05 — Server: gifts, claims, eligibility, workers

**Goal:** the API and workers in `02-TDD.md` section 7, wired to the Sepolia deployment.

**Read first:** `02-TDD.md` 6–8, lifted `packages/domain`, `policy`, `reconciliation`, `apps/api`.

**Tests first:** integration cases in the test plan (draft → funded, claim with WebAuthn test credential, final refusal refund, expiry worker idempotency, corporate-action notice once, rate limits); schema validation of every route.

**Steps**
1. Migration for the tables in 7.1.
2. Gift draft service: parse command (from adapters), resolve stock by ticker from the registry, convert shares → raw, split, validate caps (read from chain), build the approval (lifted approval page) with the batch user op.
3. Reconciler: add vault event decoding; update gifts and slots; outbox notices.
4. Claim API: start (WebAuthn challenge), eligibility (rules + signals + policy read), ticket signing with the compliance signer (key from env, never logged), decline → verdict → relayer `refundIneligible`.
5. Workers: expiry refunder, corporate-action watcher, registry refresher.
6. Privacy: no IP stored; eligibility rows deleted 30 days after close (job + test).
7. `/v1/public/stats` from chain events (not from the DB alone): counts plus tx links.

**Definition of Done**
- [ ] All integration tests green against anvil and against Base Sepolia in a tagged run (hashes in `PROVEN.md`).
- [ ] No route accepts unvalidated input; error envelope everywhere.
- [ ] Logs contain no keys, tickets' signatures or IPs (log redaction test).
Commit: `feat: M05 gift, claim and keeper services`. Post: the eligibility rules table.
