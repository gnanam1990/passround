# M08 — Discord, Slack, LINE

**Goal:** the same gift and claim flow on each platform that S7 marked "yes", behind per-channel feature flags.

**Read first:** `docs/SPIKES.md` S7, Tyzer's lifted channel adapters, `02-TDD.md` 6.3 (identity).

**Tests first:** per adapter: command parsing, card rendering and escaping, identity commitment from the platform's verified user id, membership check for chat-audience gifts, notices once.

**Steps**
1. Discord: slash command `/give`, buttons on the card, claim link with signed state; identity = Discord user id; membership via guild/channel.
2. Slack: slash command, Block Kit card, claim link; identity = Slack user id + team id.
3. LINE: message command, Flex message card, LIFF or link claim; identity = LINE user id.
4. [HUMAN] owner creates each app and sets tokens.

**Definition of Done**
- [ ] One recorded Sepolia gift and claim per enabled platform, hashes in `PROVEN.md`.
- [ ] Disabled platforms documented with the S7 reason.
Commit: `feat: M08 Discord, Slack and LINE channels`. Post: one gift across three apps.
