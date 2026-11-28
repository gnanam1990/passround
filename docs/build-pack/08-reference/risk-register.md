# Risk register
| # | Risk | Likelihood | Impact | Response |
|---|---|---|---|---|
| R1 | Stock tokens block the vault (executor or holder policy) | Medium | High | S1 on day 1; fallback F2 claim-first |
| R2 | No working v0.8 bundler/paymaster on Base | Medium | High | S2; self-bundling relayer; F2 Coinbase Smart Wallet |
| R3 | A chat platform forbids the bot | Medium | Medium | S7; drop platform; Telegram + web minimum |
| R4 | Legal: securities or money-transmission questions | Unknown | High | No buying/selling, no custody of keys, non-US, small caps, clear copy; owner responsibility; not legal advice |
| R5 | US users lie and use VPNs | Medium | Medium | Declaration + signal + policy; documented limit |
| R6 | giftedstock and stockingbase already have traction | High | Medium | Lead with in-chat flow, eligibility and unlock dates; do not copy their features |
| R7 | GitHub Actions blocked by billing | High | Medium | Owner fixes billing; local evidence meanwhile |
| R8 | Same-week deadlines for other projects | High | High | Day plan buffer; cut list |
| R9 | Token paused or receiver/sender blocked during escrow | Low | Medium | Retryable states; UI explains; no admin rescue (by design) |
| R10 | Compliance signer key leak | Low | High | Caps, revoke at once, 2-day delay for a new signer, 10-minute tickets |
| R11 | Slot farming by bots in public groups | Medium | Medium | One claim per identity, membership checks, rate limits, named-only option |
| R12 | Tyzer code depends on removed features in hidden ways | Medium | Medium | M00 keeps tests; `check:lift`; delete carefully |
