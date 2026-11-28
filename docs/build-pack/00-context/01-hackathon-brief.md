# Hackathon brief — Base Stocks Maxxing Season

Read on 28 Nov 2026 from https://www.base.org/stocksmaxxing and https://www.base.org/stocksmaxxing/rules. Re-check both before submitting; the rules say dates, rewards and criteria may change.

## Facts
| Item | Value | Source |
|---|---|---|
| Sponsor | Coinbase Technologies, Inc. ("Base") | rules §1 |
| Period | 5 Nov – 12 Dec 2026 | rules §2, Quest page |
| Deadline time | Form by **11:59 PM UTC, 12 Dec 2026** | Quest page FAQ |
| Our track | **Meme and Community Economies** — "Build new ways to organize memes and communities around tokenized equities." USD 61,000 with 9 partners | Quest page |
| Other tracks | Agentic Stock Finance (USD 21,000), Programmable Stock Markets (USD 23,000) | Quest page |
| Total | USD 100,000+: USD 50,000 Base track prizes, USD 48,000 partner prizes, USD 6,000 build-in-public award (community vote) | Quest page FAQ |
| Partners | o1 Exchange, Bankr, Stonks Exchange, BaseStonk, Feel.cash, Hydropump by Hydrex, Clanker, Sento | Quest page |
| Entry | (1) public X post with a video demo, tagging @buildonbase; (2) the submission form with the X link and the track | rules §5 |
| Form | https://docs.google.com/forms/d/1zotYvkeAtDjR2MKk3qNxyNIAfJ_IPQtzTtjNhOAF8js/viewform (fields not read yet: open it early) | Quest page |
| Per track | One submission per team per track; one project wins in one track only | rules §5 |
| Existing code | Allowed, "including an existing live product that is extended during the Quest Period", if the form clearly describes what was built during the period | rules §6 |
| Testnet | Allowed; "Testnet Submissions will not be judged less favorably" | rules §5 |
| Team | 1–5 people, 18+, not resident in OFAC-sanctioned countries | rules §4 |
| Tokens | Teams that launched a token before are not eligible by default. Passround launches no token. | Quest page FAQ |
| Prizes | USDC on Base, after identity, sanctions and tax-form checks | rules §9–10 |

## Hard restrictions
- "Projects that enable trading for US users are not eligible." Passround blocks US users from claiming and from sending.
- Must comply with laws on securities, money transmission, consumer protection, sanctions and data protection (rules §6). This is the builder's duty.
- Must not misrepresent any endorsement by Base, a partner, the token issuer or a listed company.
- Must not claim rights in the underlying company, such as voting rights.
- No unnecessary personal data in the submission.

## Judging
- Rules §7: a panel chosen by Base scores against "the criteria included on the Quest Page, weighted equally unless the Quest Page sets different weights".
- The Quest page read on 28 Nov lists **no criteria**. Press coverage reported 50% traction (real onchain use), 25% product quality, 25% build in public (https://cryptobriefing.com/base-tokenized-stock-builder-competition/). ⚠ Not confirmed by Base. Treat traction as most important either way.
- Fewer than 3 eligible submissions in a track may mean fewer prizes there.

| Criterion (assumed) | What judges see | Modules |
|---|---|---|
| Traction | Mainnet gifts claimed by distinct real people, attributed by Builder Code; a public stats page with links to BaseScan | M09, M10 |
| Product quality | Gift and claim inside the chat in under a minute; passkey, no seed phrase; clear eligibility refusal and refund; risk notices | M03–M08 |
| Build in public | Public repo, one pull request per module, an X post per module tagging @buildonbase | all, M10 |
| Fit to idea 1.4 | Message, unlock date, eligibility check before claim, clear ownership before acceptance, expiry, refund when the receiver cannot legally receive | M03, M05, M07, demo |

## What Base asked for (idea 1.4), read on X
Source: https://x.com/buildonbase/status/2120841565950062839
- **1.4 Giftable stock collectibles:** a gift with a message and an optional unlock date; check recipient eligibility before claim; make ownership before acceptance clear, plus expiry and refunds when a recipient cannot legally receive. **Show us:** create → send → claim, plus an ineligible or expired claim that refunds cleanly.
- Related: 1.1 stock-quoted communities, 1.2 fees into a visible stock treasury, 1.3 stockholder clubs (not this product).

The demo must show all of 1.4's beats.

## Competitors (seen 28 Nov 2026; do not copy)
| Entrant | What it does | How Passround differs |
|---|---|---|
| giftedstock (@giftedstock) | Live on Base mainnet. Gift boxes of up to 20 assets, one link for up to 100,000 wallets, mystery boxes, XP. Docs show 31,925 boxes and 1,392 wallets. Bio says "Base Builder Quest winner". Link only; recipient needs a wallet. | Inside the chat (bot and buttons), passkey account made at claim, eligibility check before claim, unlock date, refund when ineligible |
| stockingbase (@stockingbase) | Live on Base mainnet. Stock gift links, "Lucky split" for group chats, passkey Base Account claim, 1 h – 365 d expiry with refund, US blocked at the site | In-chat flow instead of a link, per-claim eligibility check, unlock date, verdict-based refund |
| Moi (@ram_krish2000) | Gift link opened with email or Google sign-in; Base vault on Sepolia only | Chat-native, mainnet target |
| Bankr (@bankrbot) | Chat trading bot; transfers to X, Farcaster and Telegram handles (recipient needs a Bankr wallet); its stock example uses Robinhood Chain | No eligibility check before receipt, no claim-or-refund escrow, no unlock date |
| Ticker Wars | Small stock-token tips inside a game | Not a gifting product |

Links: https://x.com/giftedstock, https://giftedstock.com, https://stocking.live, https://x.com/stockingbase, https://docs.bankr.bot/docs/features/transfers.md. Scan limits: two X searches, account timelines and websites through summaries; more entrants may exist.

## The owner's other entry
The owner's project Granary is planned for the Agentic Stock Finance track. Two different projects in two tracks is allowed. Both share the 12 Dec deadline.

## Submission checklist (full version in `07-demo-and-submission/submission-checklist.md`)
- [ ] Live app URL and the bot handle(s), US blocked
- [ ] Public repo with an honest README (pre-existing vs built during the quest)
- [ ] X post with a video demo, tagging @buildonbase
- [ ] Submission form sent ([HUMAN])
