# Test plan — write these first

## Unit (Vitest)
`packages/stocks`
- `toUIAmount` / `fromUIAmount` pass every row of `ui-units-vectors.json` (multipliers 1, 8, 1.5588, 1.000377; zero; max uint96).
- `splitRaw(totalRaw, slots)` passes `split-vectors.json`; refuses `slots = 0`, `slots > 50`, `perSlot = 0`.
- Share string parser: "0.1", "1", "0.00000001" ok; "1e3", "-1", "0.000000001" (more than 8 places), "" refused.
- Registry parser handles pagination and ignores records without an address.
- Corporate-action reader maps `ANNOUNCED` / `APPLIED` and ignores numeric event ids (uses the URI UUID).

`packages/eligibility`
- Every row of `eligibility-vectors.json` gives the expected result and reason.
- Rule order: a declined receiver in an excluded country returns `DECLINED`.
- Country codes are upper-cased and validated; unknown codes refused.
- Typed data for `ClaimTicket` and `IneligibleVerdict` matches the Solidity hash (shared vector file written by a forge script).

`packages/domain`
- Command parser: `/give 0.1 NVDA @dewi "msg" opens 2026-12-03 18:00 expires 7d`, `/give 1 NVDA to this group 5 slots`, unknown ticker, message over 140 chars, unlock in the past, expiry over 30 days.
- Gift state machine: DRAFT → APPROVED → FUNDED → CLOSED; slot transitions only to one terminal state.

## Contract (forge, with `MockB20`)
- fund: happy path; each cap; unlisted asset; paused funding; window too short/long; duplicate giftId; balance-delta mismatch (fee-on-transfer mock) reverts.
- claim: before unlock reverts; after expiry reverts; wrong signer; expired ticket; reused nonce; second claim by same identity; `msg.sender != recipient`; token policy blocks recipient → revert, slot still OPEN; token paused → revert, slot OPEN.
- refundIneligible: valid verdict pays sender; verdict from revoked signer reverts; slot not OPEN reverts.
- refundExpired: only after expiry; anyone can call; mixed slot list with one closed slot reverts as a whole.
- cancel: only sender; only OPEN slots.
- owner: cap raise needs 2 days; lowering immediate; signer change needs 2 days; revoke immediate and stops claims but not refunds; pause blocks only `fund`.
- multiplier change mid-escrow: raw paid equals raw pulled.
- Fuzz: random amounts, slots, times.
- Invariants 1–7 from `02-TDD.md` 3.4 with a handler that funds, claims, refunds, cancels, warps time and changes multipliers.
- Fork test (S1/S3, if Foundry supports it): run fund → claim → refund against a live stock token on a mainnet fork.

## Integration (Vitest + embedded Postgres + anvil)
- Draft → approval → funded → card posted (fake adapter).
- Claim flow with a real WebAuthn test credential (lifted Tyzer harness), eligibility ELIGIBLE → ticket → claim user op → SlotClaimed reconciled.
- Ineligible final → verdict → refundIneligible → sender notified.
- Expiry worker refunds all open slots once (idempotent across restarts).
- Corporate-action watcher notifies once per gift.
- Rate limits: 20 claim attempts per identity per hour.

## End to end (Playwright, desktop and 390 px phone)
- Sign in with passkey (virtual authenticator), see holdings in shares.
- Give sheet → approval → gift card.
- Claim page: countdown before unlock; eligible claim; US refusal with "Send it back"; expired state; cancelled state.
- Stats page numbers match the API.
- Accessibility: axe on every page, no serious violations.

## Red-team cases
| Case | Expected |
|---|---|
| Gift message `<img src=x onerror=alert(1)>` and Telegram markdown | rendered as text everywhere |
| Ticket for slot 1 used for slot 2 | revert |
| Ticket signed for chain 84532 used on 8453 | revert (domain) |
| Same Telegram user with two passkey accounts | second claim refused (identity) |
| Group gift claimed from outside the chat | refused (membership check) |
| Declared "ID", signal "US" | RETRY, no ticket |
| Declared "US" | final refund, sender sees only "not eligible" |
| Owner key tries to move vault funds | no such function |
| Paused funding, then refund after expiry | refund works |
| 10,000 claim requests per minute | rate limited, no signer calls beyond limit |

## Demo acceptance run (before recording)
1. Group gift with 3 slots, unlock in 2 minutes, expiry 1 hour (testnet) or the real minimums (mainnet).
2. Countdown shown; claim refused before unlock.
3. Receiver A claims (eligible).
4. Receiver B declares US → refund of that slot, sender notified.
5. Slot 3 left unclaimed → expiry refund (testnet short window).
6. One-person gift with a message on a second channel.
7. Stats page and BaseScan links match.
