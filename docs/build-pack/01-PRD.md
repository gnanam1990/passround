# Passround — Product requirements

## 1. Problem
Sending someone a tokenized stock today means asking for their wallet address, hoping they can legally hold it, and having no way back if they never collect it. In a group chat it is worse: nobody shares addresses there. Base asked builders for giftable stock with a message, an unlock date, an eligibility check before claim and a clean refund (idea 1.4). The live competitors send links and skip the eligibility check.

## 2. Product in one sentence
Gift a tokenized stock to anyone in your chat; they claim it with a passkey if they are eligible, on the day you choose, and anything not claimed comes back to you.

## 3. Users
| Persona | Who | Wants |
|---|---|---|
| **Sender** (Arun, Singapore) | Holds tokenized NVDA in Coinbase Wallet; runs a Telegram study group | Reward the group, birthday gifts, no address hunting |
| **Receiver** (Dewi, Indonesia) | No crypto wallet, uses Telegram | Claim in one minute without a seed phrase |
| **Ineligible receiver** (Sam, US) | Member of the same group | A clear "not available where you live", no surprise |
| **Group admin** | Runs a Discord server | Fair split, no bots draining slots |
| **Judge** | Base panel | Idea 1.4 beats shown live, real mainnet use, honest risk copy |
| **Owner** (KRATOS) | Operates the service | Small bounded risk, no custody of keys, clear permissions |

## 4. Goals and non-goals
Goals
- G1 A sender gives a stock from inside a chat in under 60 seconds of attention.
- G2 A receiver with no wallet claims in under 90 seconds, phone only.
- G3 Every claim passes a deterministic eligibility check; a final "not eligible" refunds the sender in the same flow.
- G4 Unclaimed or ineligible gifts always go back to the sender; the owner can never stop that.
- G5 Real mainnet use by distinct people, attributed with a Builder Code, shown on a public stats page.

Non-goals (v0.1)
- No buying, selling or swapping stocks; no price promises; no trading for anyone.
- No token, points, XP or mystery boxes.
- No KYC of our own and no ID documents.
- No Meta channels (Messenger, Instagram, WhatsApp) until platform rules are checked.
- No phone or email delivery in v0.1 (a link plus a short claim secret covers people outside the chat).

## 5. Rules
- A gift has 1 to 50 **slots**. One slot = one claim. A single-person gift has one slot.
- Amount is chosen in shares, converted to raw units at the current multiplier, and split equally: `perSlot = floor(totalRaw / slots)`. Only `perSlot × slots` is pulled; the remainder never leaves the sender.
- **Unlock date** (optional, `notBefore`): claims open at that time. **Expiry**: 1 to 30 days after unlock, default 7.
- **Who may claim**: a named chat user (bound by identity commitment), any member of the chat where it was posted, or anyone with the link and claim secret.
- One claim per person per gift.
- **Before the claim**: the receiver declares country and age 18+; the server adds a country signal and reads the token's transfer policy for the receiver's address. See `02-TDD.md` section 6 for the exact rules.
- **Not eligible, final** (declared country excluded, or receiver declines): that slot is refunded to the sender now.
- **Not eligible, retryable** (country signal excluded, policy blocks the address, unknown signal): the claim is refused, the slot stays open until expiry.
- **Before acceptance the sender owns the gift** and can cancel any unclaimed slot.
- **After expiry** anyone can trigger the refund of unclaimed slots; a keeper does it automatically.
- The owner can pause new gifts and lower caps at once; raising caps takes 2 days; claims, cancels and refunds are never paused.
- No fee during the quest.

## 6. User stories and acceptance criteria
**US1 — Set up and deposit.** As a sender I create a Passround account with a passkey and move a stock into it.
- AC1 Eligibility (country, 18+) is asked once before the first gift; US and excluded countries are refused.
- AC2 The account address is shown with a copy button and QR, with the warning "Send only Base tokenized stocks from a wallet you control".
- AC3 Holdings show in shares (`balanceOfUI`) with the ticker, name and icon from the API.

**US2 — Gift one person.** `/give 0.1 NVDA @dewi "Happy birthday" opens 3 Dec`.
- AC1 Before I approve I see: stock, shares, raw amount, unlock time in my timezone, expiry, who can claim, the risk notice.
- AC2 One passkey approval funds the gift; the bot posts a gift card in the chat with a Claim button.
- AC3 A gift message is at most 140 characters, plain text, escaped everywhere.

**US3 — Gift a group.** `/give 1 NVDA to this group 5 slots`.
- AC1 The card shows the slots left; each tap opens one slot for that person only.
- AC2 Remainder raw units stay with the sender; the card shows the exact share per slot.

**US4 — Claim.** As a receiver I tap Claim, make or use a passkey, answer two questions and receive the stock.
- AC1 Before the unlock time the page shows a countdown and refuses to claim.
- AC2 The claim lands in my own Passround account; the bot posts "claimed by <name>".
- AC3 Gas is sponsored; I need no ETH.

**US5 — Not eligible.** As Sam in the US I see "Tokenized stocks are not available where you live" and a button "Send it back".
- AC1 Declaring an excluded country refunds the slot to the sender at once and the sender is told why (no personal detail beyond "not eligible").
- AC2 A retryable refusal says what can change and keeps the slot open.

**US6 — Expiry.** Unclaimed slots return to the sender after expiry without anyone asking; the bot posts the refund.

**US7 — Cancel.** As a sender I cancel unclaimed slots any time before they are claimed.

**US8 — Corporate action.** If the stock's multiplier changes while a gift is open, the gift card and the receiver's claim page show the new share amount and a one-line notice with a link to the action.

**US9 — Stats.** A public page shows gifts, slots, claims, refunds (expired, ineligible, cancelled), distinct claimers, channels and stocks, each linking to chain evidence.

**US10 — Operate.** As owner I set per-stock caps, pause new gifts, rotate or revoke the compliance signer, and see open exposure per stock.

## 7. Features by module
| Module | Delivers |
|---|---|
| M00 | Repo, licence, CI, lift from Tyzer, `check:lift` guard |
| M01 | Spikes S1–S8, constants, decisions |
| M02 | `packages/stocks` (units, registry, corporate actions) and `packages/eligibility` (rules, typed data) |
| M03 | `PassroundVault`: assets, slots, unlock, tickets, verdict refunds, permissionless expiry refunds, caps with timelock; invariants |
| M04 | Base chain config, passkey accounts, bundler and paymaster path, Base Sepolia deploy with a test stock, Builder Code suffix |
| M05 | Server: gifts, slots, claim and eligibility API, tickets, reconciler, keeper refunds, corporate-action watcher |
| M06 | Telegram: `/give`, `/holdings`, `/gifts`, group slots, notices |
| M07 | Web app and pages: sign-in, holdings, give sheet, approval, claim, eligibility, states, stats, legal |
| M08 | Discord, Slack, LINE adapters (per S7) |
| M09 | Security review, mainnet deploy with tiny caps, BaseScan verification, owner permissions page, stats live |
| M10 | Real users, demo video, X thread, submission, release `v0.1.0` |

## 8. Money model
No fee during the quest. Later options (not built): a small flat fee per gift paid by the sender; company bonus and community-reward plans. No token.

## 9. Success metrics
- Distinct receivers who claimed on mainnet (target 30 by 10 Dec, stretch 100).
- Gifts created, slots claimed, refunds by reason, median claim time.
- Groups and channels used.
- Share of claims refused for eligibility (shows the gate works).

## 10. Risks and cuts
See `08-reference/risk-register.md` and `08-reference/cut-list.md`.

## 11. Changes after M01 (2026-11-28, see DECISIONS.md D-14, D-15)
- **Telegram is a plain bot.** Telegram's rules make Mini Apps with crypto TON-only, so the claim is not a Telegram
  Mini App: the gift card's button opens the Passround web claim page in the browser, where the receiver uses a passkey.
- **Channels in v0.1:** Telegram and web. Slack is dropped (its Marketplace excludes apps that enable crypto
  transactions). Discord and LINE are behind feature flags, off until the owner confirms their rules; LINE never in Japan.
