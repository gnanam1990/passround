# UI and UX spec — Base theme

Values read from base.org CSS and the Stocks Maxxing page on 28 Nov 2026. Base's own fonts (`baseSans`, `baseSansText`, `baseSansMono`) are proprietary: do not embed them. Use the fallback stack below (inferred, ⚠).

## 1. Tokens (`apps/web/src/styles.css`)
```css
:root {
  --pr-blue: #0000ff;            /* Base blue */
  --pr-blue-srgb: #002ef4;       /* fallback where #0000ff renders harsh */
  --pr-blue-60: #0052ff;
  --pr-blue-tint: #d3e1ff;
  --pr-bg: #ffffff;
  --pr-surface: #f8f8f8;
  --pr-border: #efefef;
  --pr-ink: #111111;
  --pr-ink-2: #6f6f6f;
  --pr-ink-3: #787878;
  --pr-success: #129961;
  --pr-warning: #e1591b;
  --pr-danger: #e13947;
  --pr-unlock: #ffe143;          /* unlock-date chip only */
  --pr-radius: 12px;
  --pr-radius-pill: 999px;
  --pr-font: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --pr-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --pr-tracking-tight: -0.025em;
}
@supports (color: color(display-p3 0 0 1)) { :root { --pr-blue: color(display-p3 0 0 1); } }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --pr-blue: #224bff; --pr-bg: #111111; --pr-surface: #262626; --pr-border: #2e2e2e;
    --pr-ink: #ffffff; --pr-ink-2: #9a9a9a; --pr-link: #5b8cff;
  }
}
:root[data-theme="dark"] { --pr-blue: #224bff; --pr-bg: #111111; --pr-surface: #262626; --pr-border: #2e2e2e; --pr-ink: #ffffff; --pr-ink-2: #9a9a9a; --pr-link: #5b8cff; }
body { background: var(--pr-bg); color: var(--pr-ink); font-family: var(--pr-font); }
```
Inside Telegram, read `Telegram.WebApp.colorScheme` and set `data-theme` (Tyzer's mini-app code does this).

## 2. Type and shape
- Headings weight 400, letter-spacing `-0.025em`; h1 28/36 px on phone, 36/44 px on desktop.
- Hero (landing only): uppercase, weight 900, 34 → 63 px, line-height 0.9, letter-spacing -0.01em, white on Base blue (as on the Stocks Maxxing page).
- Numbers (shares, raw units, times): mono, tabular.
- Cards: radius 12 px, 1 px border, no heavy shadow.
- Primary button: pill, 48 px high, Base blue, white text 15–16 px, padding 0 20 px, active scale 0.96. Secondary: surface background, ink text. Destructive ("Send it back"): outlined danger.
- 60/30/10: white/surface 60, ink 30, Base blue 10 (buttons, active states, one highlight per screen).

## 3. Components
Gift card (in chat and web): stock icon, ticker, name, shares per slot (UI units, up to 8 decimals trimmed), message, unlock chip (yellow) or "Open now", expiry, slots left (dots), button.
Stock chip: icon from `/images/{symbol}`, ticker in mono, name.
Share amount: "0.2 NVDA (tokenized)" with a small "raw 20000000" line in the details drawer.
Risk notice (on every page that leads to a transaction): "Tokenized stocks give economic exposure to a company's stock. They are not shares and carry no voting rights. Value can go down. Not available in the United States. Not investment advice."
Eligibility form: country select (searchable, ISO list), "I am 18 or older" checkbox, explanation line "We check this because tokenized stocks are not available everywhere. We store only your country code."
Status banners: success (green), retry (orange), final refusal (red), info (blue tint).

## 4. Screens and states
| Screen | Layout | States |
|---|---|---|
| Landing `/` | Blue hero "GIFT A STOCK IN ANY CHAT", three steps, bot links, live stats strip, non-US notice | loading stats, stats error (hide strip) |
| Sign in | passkey button, short why-passkey text | no passkey support → explain and link help; cancelled; error |
| Holdings `/me` | list of stocks in shares, account address + copy + QR, "Give" button per stock | empty ("Move a Base tokenized stock here from a wallet you control"), loading, RPC error with retry |
| Give sheet | stock, shares (with max), who (person/chat/link), message (140 counter), unlock (date-time, local tz), expiry (1–30 d), preview with raw split and remainder | validation errors inline; cap exceeded shows the cap |
| Approval `/a/:id` | the full preview, risk notice, passkey approve | expired approval, already approved, failure with retry |
| Gift card `/g/:code` | card, slot dots, Claim button | before unlock (countdown), open, all claimed, expired, cancelled, refunded |
| Eligibility step | form, privacy line | ELIGIBLE → claiming spinner → success; RETRY with reason and what to do; FINAL with "Send it back" |
| Claim success | share amount, "It is in your Passround account", link to holdings and BaseScan | — |
| Group admin view | per-slot state list (names shown as the platform shows them) | — |
| Stats `/stats` | counts with links, by channel, by stock, refunds by reason, "how these numbers are counted" | API down → cached time shown |
| Legal `/legal` | terms, privacy, risk, owner permissions, contract addresses | — |

## 5. Chat microcopy
- Gift posted (group): "🎁 Arun is gifting 1 NVDA (tokenized) to this group: 5 slots of 0.2. Opens Fri 18:00. Expires in 7 days."
- Claimed: "Dewi claimed slot 1 (0.2 NVDA)."
- Refusal shown only to the receiver; the group never sees a person's country.
- Refund to sender (DM): "Slot 2 came back to you: the receiver was not eligible." / "3 slots came back to you: the gift expired."
- Corporate action: "NVDA changed its share ratio. Your open gift now shows 0.21 NVDA per slot. Details: <link>."
- Never: "free money", "invest", "profit", "own shares", "dividends paid to you in cash".

## 6. Accessibility
- WCAG 2.2 AA: contrast (check Base blue on white for small text; use ink for body text), focus rings, 44 px targets, labels on every input, live regions for countdown and claim status, reduced motion respected.
- Times shown in the viewer's timezone with the UTC time on hover/tap.

## 7. Motion
Only a short scale on button press and a slot-dot fill when a slot is claimed. No confetti on transactions that might fail.
