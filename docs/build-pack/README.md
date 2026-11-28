# Passround — build pack (START HERE)

Passround lets a person send a tokenized stock to anyone inside the chat app they already use. The receiver claims it with a passkey. Before the claim, Passround checks that the receiver may hold the stock. A gift can carry a message and an unlock date. If the receiver is not eligible, or never claims, the stock goes back to the sender. A gift can also be split into equal slots for a group chat.

- Hackathon: **Base Stocks Maxxing Season**, track **Meme and Community Economies**, answering Base's own idea **1.4 "Giftable stock"**.
- Deadline: **12 Dec 2026, 23:59 UTC**. The day plan finishes on 11 Dec, 12:00 UTC.
- Repo: public **`gnanam1990/passround`** (created on 28 Nov 2026, empty).
- Source code: Passround is a trimmed port of the owner's private product **Tyzer** (`gnanam1990/arcrelay`: USDC in chat, passkeys, claim and refund, on Arc). You copy only what `08-reference/lift-manifest.json` lists, then change it for stocks on Base.

## The idea in 30 seconds
Arun is in a Telegram group. He types `/give 1 NVDA to this group, 5 slots, opens Friday`. He approves with his passkey. On Friday five buttons appear. Dewi taps one, makes a passkey in ten seconds, says she lives in Indonesia and is over 18, and 0.2 of a tokenized NVDA lands in her new account. Sam says he lives in the US, so Passround refuses his claim and his slot stays open. A slot nobody claims goes back to Arun after the expiry. Every step is a Base transaction with a Builder Code, and a public stats page counts them.

## How to use this pack in a new chat
1. `gh repo clone gnanam1990/passround` and open the folder.
2. Unzip this pack into `docs/build-pack/`.
3. Copy `docs/build-pack/CLAUDE.md` to the repo root.
4. Clone the source next to it, read-only: `gh repo clone gnanam1990/arcrelay ../arcrelay`. Never push to it. Never copy anything in the manifest's `never_copy` list.
5. Paste `docs/build-pack/06-prompts/00-bootstrap.md`. Then paste one module prompt at a time, M00 to M10, and only start the next after the previous pull request is merged.

## Reading order
1. `00-context/01-hackathon-brief.md`
2. `00-context/05-feasibility-and-gaps.md`
3. `00-context/02-sponsor-docs-digest.md`
4. `00-context/03-research-evidence.md`, `00-context/04-builder-assets.md`
5. `01-PRD.md`, `02-TDD.md`, `03-TEST-PLAN.md`, `04-UIUX-SPEC.md`
6. `05-modules/` and `06-prompts/`
7. `08-reference/day-plan.md`, `cut-list.md`, `risk-register.md`, `lift-manifest.json`, `glossary.md`
8. `07-demo-and-submission/` (from M09 on)

## Non-negotiables
- No US users. Every claim passes the eligibility check, or it is refused. A final "not eligible" answer refunds the sender.
- Passround never buys, sells or swaps a stock. It only moves stock the sender already holds.
- Code decides every amount, recipient, time and eligibility result. There is no LLM call in this product.
- The vault stores and pays **raw token units**. Share counts are for display only.
- Time rules use `block.timestamp`, never `block.number` (Base makes five blocks a second since the Denim upgrade).
- Claims and refunds can never be paused by the owner. The owner can only pause new gifts.
- Test first. One module per branch and pull request. Never push to `main`. Never merge on red CI.
- Stop and ask at every [HUMAN] step.
- Never copy Tyzer's security documents, evidence files, runbooks or decision records into this public repo.
- Never say "own shares", "voting rights" or "investment advice", and never promise a return.

## Not verified yet (day-1 spikes in M01)
- **S1** The vault contract can hold and move a real Coinbase stock token on Base mainnet (issuer policies might block contracts).
- **S2** A bundler and paymaster path for Tyzer's ERC-4337 EntryPoint v0.8 passkey account on Base. The Coinbase paymaster is documented for v0.6 only.
- **S7** Which chat platforms allow a bot that moves tokenized stocks.
See `00-context/05-feasibility-and-gaps.md` for every fallback.
