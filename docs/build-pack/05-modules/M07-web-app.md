# M07 — Web app and pages

**Goal:** every screen in `04-UIUX-SPEC.md` section 4 in the Base theme, phone first.

**Read first:** `04-UIUX-SPEC.md`, `08-reference/skills/web-app-shipping/SKILL.md`, lifted `apps/web` and `apps/api/src/pages.ts`, `web/miniapp.js`.

**Tests first:** Playwright flows in the test plan at 390 px and desktop; axe checks; banned-word copy test; risk notice present on every transaction page.

**Steps**
1. Replace Tyzer tokens with the Base tokens; remove screens not in the spec.
2. Holdings with shares (`formatShares`), icons from the registry, deposit address + QR.
3. Give sheet with live preview (raw split, remainder, caps).
4. Gift card / claim page with countdown, slot dots, eligibility step, states.
5. Stats and legal pages; owner permissions and contract addresses from deployment files.
6. Landing page with the hero and live stats strip.

**Definition of Done**
- [ ] All Playwright and axe checks pass on desktop and phone.
- [ ] Lighthouse mobile performance ≥ 85 on landing and claim page (record numbers).
- [ ] No horizontal scroll at 360 px.
Commit: `feat: M07 web app in Base theme`. Post: before/after of the claim page.
