# M06 — Telegram

**Goal:** gifts and claims inside Telegram DMs and groups.

**Read first:** lifted `apps/telegram`, `04-UIUX-SPEC.md` 5, `docs/SPIKES.md` S4.

**Tests first:** command parsing through the adapter; group membership check for chat-audience gifts; card rendering escapes names and messages; one claim per Telegram user per gift; notices sent once.

**Steps**
1. Commands: `/start`, `/holdings`, `/give …` (person `@user`, `to this group N slots`, `link`), `/gifts` (my open gifts, cancel buttons), `/help`.
2. Gift card message with inline Claim buttons (one per open slot or one button that picks the next slot), updated in place as slots close.
3. Claim button → Telegram WebApp claim page with verified `initData`; identity = Telegram user id.
4. DM notices to sender: funded, claimed, refunded (reason), corporate action.
5. Group admin safety: the bot only posts cards for gifts made in that group; rate limit per group.
6. [HUMAN] owner creates the bot with BotFather and sets the token in the host env.

**Definition of Done**
- [ ] Playwright or scripted run on a real test group on Base Sepolia: group gift 3 slots, 2 claims, 1 refusal, 1 expiry refund; screenshots in `docs/evidence-public/` (no personal data).
- [ ] Bot texts follow the microcopy and banned-word list (test).
Commit: `feat: M06 Telegram gifts and group slots`. Post: 20-second screen recording draft.
