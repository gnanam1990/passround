// Telegram Mini App pages (FR-02, FR-04, FR-05, NFR-05): wallet setup, recipient invitation, passkey
// approval, claim, release and refund. Server-rendered shells with no inline script: behaviour lives in
// /assets/miniapp.js (same origin) and the only third-party script is Telegram's WebApp SDK, both
// admitted by a per-response nonce. Every value shown is fetched from the API, which decoded it from
// the exact envelope; the pages never compute money or state. Styling follows the Telegram theme
// (--tg-theme-* variables set by the SDK) with light and dark fallbacks for the system browser.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

export function cspFor(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://telegram.org`,
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors https://web.telegram.org",
  ].join("; ");
}

export function newNonce(): string {
  return randomBytes(16).toString("base64");
}

/** The Mini App behaviour script, served at /assets/miniapp.js. */
export const MINIAPP_JS = readFileSync(new URL("./web/miniapp.js", import.meta.url), "utf8");

const STYLE = `
:root{--hero-bg:#2c3a35;--hero-fg:#f6f2ea;--hero-muted:rgba(246,242,234,.66);--hero-line:rgba(246,242,234,.14);--bg:#f1eee6;--card:#f8f6f1;--panel:#e3e4dd;--fg:#42524c;--muted:#6f7a75;--dim:#9aa39e;--accent:#e88b65;--accent-2:#ee9f7f;--accent-fg:#3a1c0e;--link:#a5583a;--line:rgba(66,82,76,.12);--line-2:rgba(66,82,76,.2);--ok:#2f8a5f;--ok-bg:rgba(47,138,95,.12);--warn:#9a6a1c;--warn-bg:rgba(154,106,28,.12);--tint:rgba(232,139,101,.12);--shadow:0 1px 2px rgba(66,82,76,.05),0 10px 26px rgba(66,82,76,.07);--r:20px;color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-scheme=light]){--hero-bg:#efe9dc;--hero-fg:#26302c;--hero-muted:rgba(38,48,44,.62);--hero-line:rgba(38,48,44,.14);--bg:#202724;--card:#29332f;--panel:#323e3a;--fg:#f1eee6;--muted:#a8aca6;--dim:#727a76;--accent:#e88b65;--accent-2:#f0a585;--accent-fg:#3a1c0e;--link:#f0a585;--line:rgba(241,238,230,.09);--line-2:rgba(241,238,230,.16);--ok:#6cc79a;--ok-bg:rgba(108,199,154,.12);--warn:#e3b45c;--warn-bg:rgba(227,180,92,.12);--tint:rgba(232,139,101,.14);--shadow:none;color-scheme:dark}}
:root[data-scheme=dark]{--hero-bg:#efe9dc;--hero-fg:#26302c;--hero-muted:rgba(38,48,44,.62);--hero-line:rgba(38,48,44,.14);--bg:#202724;--card:#29332f;--panel:#323e3a;--fg:#f1eee6;--muted:#a8aca6;--dim:#727a76;--accent:#e88b65;--accent-2:#f0a585;--accent-fg:#3a1c0e;--link:#f0a585;--line:rgba(241,238,230,.09);--line-2:rgba(241,238,230,.16);--ok:#6cc79a;--ok-bg:rgba(108,199,154,.12);--warn:#e3b45c;--warn-bg:rgba(227,180,92,.12);--tint:rgba(232,139,101,.14);--shadow:none;color-scheme:dark}
.theme-anim,.theme-anim *{transition:background-color .45s ease,border-color .45s ease,color .45s ease!important}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;background:var(--bg);color:var(--fg);-webkit-font-smoothing:antialiased}
::selection{background:var(--accent);color:var(--accent-fg)}
main{max-width:520px;min-height:100vh;margin:0 auto;padding:12px 16px 0;display:flex;flex-direction:column;gap:12px}
[hidden]{display:none!important}.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.top{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:2px}
.brand{display:flex;align-items:center;gap:9px;font-weight:750;letter-spacing:-.02em}.brand svg{width:28px;height:28px}
.top-r{display:flex;align-items:center;gap:8px}
.net{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--muted);font-size:.75rem;font-weight:650}
.net::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--ok)}
.lamp{appearance:none;display:grid;place-items:center;width:36px;height:36px;padding:0;border:1px solid var(--line);border-radius:11px;background:var(--card);color:var(--fg);cursor:pointer}
.lamp svg{width:22px;height:22px;overflow:visible}.lamp .bulb{fill:var(--panel)}:root[data-scheme=light] .lamp .bulb{fill:var(--accent)}
.lamp .cord{transition:transform .35s cubic-bezier(.3,1.6,.5,1)}.lamp:active .cord{transform:translateY(3px)}
.hero{position:relative;overflow:hidden;border-radius:22px;padding:20px 20px 22px;color:var(--fg);background:var(--panel);border:1px solid var(--line)}
.hero::before{content:"";position:absolute;inset:0;pointer-events:none;background-image:radial-gradient(var(--line-2) 1.2px,transparent 1.3px);background-size:20px 20px;-webkit-mask-image:linear-gradient(160deg,#000,transparent 75%);mask-image:linear-gradient(160deg,#000,transparent 75%)}
.hero::after{content:"";position:absolute;right:-46px;bottom:-62px;width:132px;height:132px;border-radius:50%;background:var(--accent);opacity:.95;pointer-events:none}
.hero>*{position:relative}
.hero-icon{width:44px;height:44px;margin-bottom:14px;border-radius:13px;display:grid;place-items:center;background:var(--accent);color:var(--accent-fg)}
.hero-icon svg{width:23px;height:23px}
.hero h1{margin:0;font-size:.9rem;font-weight:650;letter-spacing:.01em;color:var(--muted)}
.amount{margin:4px 0 0;min-height:2.9rem;font-size:2.7rem;line-height:1.1;font-weight:800;letter-spacing:-.045em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;max-width:calc(100% - 60px)}
.amount.text{font-size:1.75rem;letter-spacing:-.03em;padding-top:.35rem}
.amount .unit{margin-left:8px;font-size:1.05rem;font-weight:650;letter-spacing:0;color:var(--muted)}
.sub{margin:6px 0 0;min-height:1.4em;font-size:.95rem;color:var(--muted);max-width:calc(100% - 70px)}
.steps{list-style:none;margin:0;padding:14px 8px 12px;display:flex;background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow)}
.steps li{flex:1;position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;font-size:.78rem;color:var(--muted);text-align:center}
.steps li::before{content:"";position:absolute;top:12px;right:50%;width:100%;height:2px;background:var(--line-2)}
.steps li:first-child::before{display:none}
.steps li::after{content:"";position:absolute;top:12px;right:50%;width:100%;height:2px;background:var(--accent);transform:scaleX(0);transform-origin:left;transition:transform .7s cubic-bezier(.2,.8,.2,1)}
.steps li:first-child::after{display:none}.steps li.done::after,.steps li.current::after{transform:scaleX(1)}
.dot{position:relative;z-index:1;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;background:var(--card);border:2px solid var(--line-2);font-size:.75rem;font-weight:750}
.steps li.current{color:var(--fg);font-weight:650}
.steps li.current .dot{border-color:var(--accent);color:var(--accent);box-shadow:0 0 0 4px var(--tint);animation:ring 1.8s ease-out infinite}
.steps li.done .dot{background:var(--accent);border-color:var(--accent);color:var(--accent-fg);animation:pop .45s cubic-bezier(.2,.8,.2,1) both}
.steps li.done .n{display:none}.steps li.done .dot::after{content:"✓"}
.card{padding:4px 16px;background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow)}
.card h2{margin:12px 0 0;font-size:.72rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
dl{margin:0}.row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--line)}
dl>.row:last-child{border-bottom:0}
dt{flex:0 0 auto;max-width:42%;color:var(--muted);font-size:.9rem}
dd{min-width:0;margin:0;text-align:right;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
dd.mono{font:500 .82rem/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.copy.done{color:var(--ok);border-color:var(--ok);animation:pop .35s both}
.copy{display:inline-flex;align-items:center;min-height:36px;margin:4px 0 0 8px;padding:4px 10px;border:1px solid var(--line-2);border-radius:10px;background:transparent;color:var(--link);font:650 .75rem system-ui,sans-serif;cursor:pointer;vertical-align:middle}
details.tech{border-top:1px solid var(--line)}
details.tech summary{display:flex;align-items:center;min-height:44px;color:var(--link);font-size:.88rem;font-weight:650;cursor:pointer;list-style:none}
details.tech summary::-webkit-details-marker{display:none}
details.tech summary::after{content:"›";margin-left:8px;font-size:1.1rem;transition:transform .2s}
details.tech[open] summary::after{transform:rotate(90deg)}
.sk{display:inline-block;width:60%;height:1em;border-radius:6px;vertical-align:middle;background:linear-gradient(90deg,var(--line),var(--line-2),var(--line));background-size:200% 100%;animation:sh 1.2s linear infinite}
.sk.w40{width:40%}.sk.w70{width:70%}
.hero .sk{width:150px;height:2.2rem}
.trust{display:flex;align-items:flex-start;gap:10px;margin:0;padding:12px 14px;border-radius:14px;background:var(--tint);border:1px solid var(--tint);font-size:.88rem;line-height:1.45}
.trust svg{flex:0 0 18px;width:18px;height:18px;margin-top:1px;color:var(--accent)}
#status{display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border:1px solid var(--line);border-radius:14px;background:var(--card);font-size:.92rem}
#status:empty{display:none}
#status::before{content:"";flex:0 0 10px;width:10px;height:10px;margin-top:6px;border-radius:50%;background:var(--accent);animation:pulse 1.4s ease-in-out infinite}
#status.ok{border-color:transparent;background:var(--ok-bg);color:var(--ok)}#status.ok::before{background:var(--ok);animation:none}
#status.warn{border-color:transparent;background:var(--warn-bg);color:var(--warn)}#status.warn::before{background:var(--warn);animation:none}
.actions{position:sticky;bottom:0;margin:auto -16px 0;padding:14px 16px calc(12px + env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:10px;background:linear-gradient(to bottom,transparent,var(--bg) 26%)}
.actions:has(.extra),.actions:has(.another){position:relative;background:none}
.btn{position:relative;overflow:hidden;isolation:isolate;appearance:none;width:100%;min-height:52px;display:inline-flex;align-items:center;justify-content:center;gap:10px;border:0;border-radius:14px;background:var(--accent);color:var(--accent-fg);font:inherit;font-size:1.02rem;font-weight:700;letter-spacing:-.01em;cursor:pointer;transition:transform .12s,background-color .2s}
.btn:hover:not([disabled]):not(.secondary){background:var(--accent-2)}
.btn:active{transform:scale(.985)}
.ripple{position:absolute;border-radius:50%;background:rgba(255,255,255,.35);transform:scale(0);animation:ripple .6s ease-out forwards;pointer-events:none}
.btn.secondary{background:transparent;color:var(--fg);border:1.5px solid var(--line-2)}
.extra{display:flex;flex-direction:column;gap:10px}
.another{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--r);background:var(--card);border:1px solid var(--line);box-shadow:var(--shadow);animation:rise .45s cubic-bezier(.2,.8,.2,1) both}
.another-title{margin:0;font-weight:750;font-size:1.02rem}
.another .qr{align-self:center;width:min(220px,70vw);aspect-ratio:1;padding:10px;border-radius:16px;background:#fffdf8}
.another .qr svg{display:block;width:100%;height:100%}
.another-steps{margin:0;padding-left:1.2em;display:grid;gap:6px;font-size:.9rem;line-height:1.4}
#computer-tip{text-align:center}
.field{width:100%;min-height:48px;border-radius:12px;border:1.5px solid var(--line-2);background:var(--card);color:var(--fg);font:inherit;font-size:1rem;padding:0 14px;outline:none}
.field:focus{border-color:var(--accent);box-shadow:0 0 0 4px var(--tint)}
.linkcode{font:700 1.75rem/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;text-align:center;margin:12px 0 4px;color:var(--accent)}
.linked{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid var(--line)}
.linked button{appearance:none;border:0;background:none;color:var(--link);font:inherit;font-weight:650;cursor:pointer;padding:6px}
.hint{color:var(--muted);font-size:.88rem;margin:0}
.btn[disabled]{opacity:.5;cursor:default}
.btn[aria-busy=true]::before{content:"";width:18px;height:18px;border-radius:50%;border:2.5px solid currentColor;border-right-color:transparent;animation:spin .8s linear infinite}
.fine{margin:2px 0 0;text-align:center;font-size:.75rem;color:var(--muted)}
button:focus-visible,summary:focus-visible,.field:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
@keyframes sh{to{background-position:-200% 0}}@keyframes rise{from{opacity:0;transform:translateY(16px)}}@keyframes flow{to{stroke-dashoffset:-20}}@keyframes digit{from{opacity:0;transform:translateY(.55em) rotateX(-70deg)}}@keyframes ripple{to{transform:scale(2.4);opacity:0}}@keyframes ring{0%{box-shadow:0 0 0 0 rgba(255,106,20,.45)}100%{box-shadow:0 0 0 10px rgba(255,106,20,0)}}@keyframes pop{0%{transform:scale(.6)}60%{transform:scale(1.15)}100%{transform:scale(1)}}@keyframes halo{0%{box-shadow:0 0 0 0 rgba(63,214,143,.6)}100%{box-shadow:0 0 0 20px rgba(63,214,143,0)}}@keyframes draw{from{stroke-dashoffset:1}}@keyframes spark{0%{opacity:1;transform:rotate(var(--a)) translateY(0) scale(1)}70%{opacity:1}100%{opacity:0;transform:rotate(var(--a)) translateY(calc(var(--d) * -1)) scale(.3)}}@keyframes sun{from{transform:translateY(60px)}}
main>*{animation:rise .6s cubic-bezier(.2,.8,.2,1) both}main>:nth-child(2){animation-delay:.06s}main>:nth-child(3){animation-delay:.12s}main>:nth-child(4){animation-delay:.18s}main>:nth-child(5){animation-delay:.24s}main>:nth-child(6){animation-delay:.3s}main>:nth-child(7){animation-delay:.36s}
.hero::after{animation:sun 1.2s cubic-bezier(.2,.8,.2,1) .2s both}
.hero>.relay{position:absolute;right:-6px;top:6px;width:190px;height:100px;pointer-events:none}.relay .track{fill:none;stroke:var(--accent);stroke-width:1.6;stroke-dasharray:3 7;opacity:.7;animation:flow 1.4s linear infinite}.relay .end{fill:var(--accent)}.relay .pulse{fill:var(--accent)}
.amount{perspective:420px}.amount .d,.amount .unit,.amount .fade{display:inline-block;animation:digit .6s cubic-bezier(.2,.8,.2,1) both}
.row{animation:rise .45s cubic-bezier(.2,.8,.2,1) both}#status{animation:rise .4s cubic-bezier(.2,.8,.2,1) both}
.hero-icon{position:relative}.hero.won::after{background:var(--ok)}.hero.won .hero-icon{background:var(--ok);color:#fff;animation:pop .5s cubic-bezier(.2,.8,.2,1) both,halo 1.6s ease-out .3s 2}.tick{stroke-dasharray:1;animation:draw .6s ease .15s both}.spark{position:absolute;left:50%;top:50%;width:6px;height:6px;margin:-3px;border-radius:50%;background:var(--accent);opacity:0;animation:spark 1s cubic-bezier(.2,.8,.2,1) both}.spark:nth-child(odd){background:var(--ok)}
@keyframes spin{to{transform:rotate(1turn)}}@keyframes pulse{50%{opacity:.35}}
body[data-page=approve] main{gap:10px}
body[data-page=approve] .hero{padding:14px 16px 16px}
body[data-page=approve] .hero-icon{width:36px;height:36px;margin-bottom:8px;border-radius:11px}
body[data-page=approve] .relay{width:150px;height:80px}
body[data-page=approve] .amount{font-size:2.3rem;min-height:2.5rem}
body[data-page=approve] .steps{padding:8px 8px 6px}
body[data-page=approve] .row{padding:10px 0}
body[data-page=approve] .trust{padding:9px 12px;font-size:.82rem}
body[data-page=approve] .hero:not(.won) .hero-icon{display:none}
body[data-page=approve] .steps:not(.go){display:none}
body[data-page=approve] .fine{display:none}
.hero{background:var(--hero-bg);color:var(--hero-fg);border-color:transparent;box-shadow:0 22px 44px -24px rgba(30,40,36,.7)}
.hero::before{background-image:radial-gradient(var(--hero-line) 1.2px,transparent 1.3px)}
.hero h1,.hero .sub,.hero .amount .unit{color:var(--hero-muted)}
.hero h1,.hero .amount{max-width:calc(100% - 96px)}
.hero .sk{background:linear-gradient(90deg,var(--hero-line),rgba(127,127,127,.28),var(--hero-line));background-size:200% 100%}
.hero::after{right:-40px;bottom:-58px;width:124px;height:124px;box-shadow:0 0 0 14px rgba(232,139,101,.16),0 0 0 30px rgba(232,139,101,.07)}
.badge{position:absolute;right:12px;top:12px;width:84px;height:84px;pointer-events:none;animation:spin 26s linear infinite}
.badge text{font:750 8.6px system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.16em;fill:var(--hero-muted)}
.badge .core{fill:var(--accent)}.badge .spark-c{fill:var(--hero-bg)}
.hero:has(.flow)::after{display:none}
body[data-page=approve] .badge{width:68px;height:68px;right:10px;top:10px}
body[data-page=approve] .hero h1,body[data-page=approve] .hero .amount{max-width:calc(100% - 80px)}
.flow{display:flex;align-items:center;gap:10px;margin:14px 0 2px}
.who{display:flex;flex-direction:column;align-items:center;gap:4px;min-width:0;max-width:34%;font-size:.75rem;font-weight:650;color:var(--hero-muted)}
.who span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.who b{position:relative;width:38px;height:38px;border-radius:50%;display:grid;place-items:center;font-size:.95rem;background:var(--hero-line);color:var(--hero-fg);border:1.5px solid var(--hero-line)}
.who.to b{background:var(--accent);color:var(--accent-fg);border-color:transparent}
.who.to b::after{content:"✓";position:absolute;inset:-1.5px;border-radius:50%;display:grid;place-items:center;background:var(--ok);color:#fff;font-size:1rem;transform:scale(0);transition:transform .45s cubic-bezier(.3,1.6,.5,1) .55s}
.flow.done .who.to b::after{transform:scale(1)}
.lane{position:relative;flex:1;height:2px;margin-bottom:18px;background-image:linear-gradient(90deg,var(--hero-muted) 50%,transparent 50%);background-size:9px 2px;opacity:.9;animation:dash 1.1s linear infinite}
.coin{position:absolute;top:50%;left:0;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px rgba(232,139,101,.25);animation:glide 2.6s cubic-bezier(.45,0,.55,1) infinite}
.flow.go .coin{animation-duration:1.1s}
.flow.done .coin{animation:none;left:100%;background:var(--ok);box-shadow:0 0 0 5px rgba(63,214,143,.25);transition:left .5s}
.flow.done .lane{animation:none}
@keyframes dash{to{background-position:9px 0}}
@keyframes glide{0%{left:0;opacity:0}12%{opacity:1}88%{opacity:1}100%{left:100%;opacity:0}}
.quick{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.qbtn{appearance:none;display:flex;align-items:center;justify-content:center;gap:8px;min-height:48px;padding:0 12px;border:1px solid var(--line);border-radius:14px;background:var(--card);color:var(--fg);font:inherit;font-size:.92rem;font-weight:650;cursor:pointer;box-shadow:var(--shadow);transition:transform .12s}
.qbtn:active{transform:scale(.97)}.qbtn svg{width:18px;height:18px;color:var(--accent)}
.qbtn.done{color:var(--ok);border-color:var(--ok)}.qbtn.done svg{color:var(--ok)}
.chats{padding:4px 16px 8px}.chats .linked:first-of-type{border-top:0}
.app{display:inline-flex;align-items:center;gap:10px;font-weight:600}
.app i{width:30px;height:30px;border-radius:10px;display:grid;place-items:center;font-style:normal;font-size:.8rem;font-weight:750;background:var(--tint);color:var(--link)}
.app small{font-weight:500;color:var(--muted)}
.btn:not(.secondary):not([disabled])::after{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(110deg,transparent 35%,rgba(255,255,255,.38) 50%,transparent 65%);transform:translateX(-130%);animation:shine 3.6s ease-in-out 1.2s infinite}
@keyframes shine{0%,65%{transform:translateX(-130%)}100%{transform:translateX(130%)}}
.confetti{position:fixed;inset:0;z-index:50;pointer-events:none;overflow:hidden}
.confetti i{position:absolute;left:50%;top:22%;width:8px;height:13px;border-radius:2px;background:var(--accent);opacity:0;animation:burst 2s cubic-bezier(.15,.7,.3,1) var(--d) both}
.confetti i:nth-child(3n){background:var(--ok);width:7px;height:7px;border-radius:50%}
.confetti i:nth-child(3n+1){background:var(--hero-bg)}
@keyframes burst{0%{opacity:1;transform:translate(0,0) rotate(0)}35%{opacity:1;transform:translate(calc(var(--x)*.7),calc(var(--u)*-1)) rotate(calc(var(--r)*.4))}100%{opacity:0;transform:translate(var(--x),var(--y)) rotate(var(--r))}}
.hero.won{animation:won .9s cubic-bezier(.2,.8,.2,1) both}
@keyframes won{0%{transform:scale(1)}35%{transform:scale(1.025)}100%{transform:scale(1)}}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}`;

type PageKind = "approve" | "invite" | "wallet" | "claim" | "refund" | "release" | "allowance" | "allowance-stop";

const COPY: Record<PageKind, { title: string; heading: string; lead: string; button: string; steps: string[] }> = {
  approve: {
    title: "Review payment",
    heading: "Review payment",
    lead: "Check every field. Your passkey signs exactly this payment and nothing else.",
    button: "Approve with passkey",
    steps: ["Review", "Sign", "Settled"],
  },
  invite: {
    title: "Connect wallet",
    heading: "Connect your wallet",
    lead: "Connecting your wallet lets the sender approve a payment to it. This page cannot move money.",
    button: "Connect with passkey",
    steps: ["Wallet", "Connect", "Done"],
  },
  wallet: {
    title: "Your wallet",
    heading: "Your Passround wallet",
    lead: "A smart account on Base that only your passkey controls. Passround never holds your key.",
    button: "Create passkey wallet",
    steps: [],
  },
  claim: {
    title: "Claim payment",
    heading: "Claim payment",
    lead: "Claiming moves the escrowed USDC to your connected wallet only. No other destination is possible.",
    button: "Claim with passkey",
    steps: ["Funded", "Claim", "Received"],
  },
  release: {
    title: "Release payment",
    heading: "Release payment",
    lead: "The recipient connected a wallet. Check it, then release the held USDC to it with your passkey. Only you can release.",
    button: "Release with passkey",
    steps: ["Held", "Wallet", "Released"],
  },
  allowance: {
    title: "Small-payment allowance",
    heading: "Allow small payments",
    lead: "Small repeat payments go through within these limits without your passkey each time (Face ID in Telegram, or your Mac in Messages). Limits are enforced onchain; a first payment to anyone still needs your passkey.",
    button: "Allow with passkey",
    steps: ["Review", "Sign", "Active"],
  },
  "allowance-stop": {
    title: "Stop allowance",
    heading: "Stop small-payment allowance",
    lead: "Ends the allowance onchain and sets the USDC approval to zero. Every payment needs your passkey again.",
    button: "Stop with passkey",
    steps: ["Review", "Sign", "Stopped"],
  },
  refund: {
    title: "Refund payment",
    heading: "Refund payment",
    lead: "This payment expired unclaimed. Refunding returns the USDC to your wallet only.",
    button: "Refund with passkey",
    steps: ["Expired", "Refund", "Returned"],
  },
};

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICON: Record<PageKind, string> = {
  allowance: svg('<path d="M12 2v20"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>'),
  "allowance-stop": svg('<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>'),
  approve: svg('<path d="M21 3 10 14"/><path d="m21 3-7 18-4-7-7-4 18-7Z"/>'),
  invite: svg(
    '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  ),
  wallet: svg(
    '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H18a1 1 0 0 1 1 1v2"/><path d="M3 7.5v10A2.5 2.5 0 0 0 5.5 20H20a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1H5.5A2.5 2.5 0 0 1 3 7.5Z"/><circle cx="16.5" cy="14.5" r="1.2" fill="currentColor"/>',
  ),
  claim: svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'),
  release: svg('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>'),
  refund: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
};

/** A slowly turning badge in the hero's corner (display only). */
const BADGE = `<svg class="badge" viewBox="0 0 100 100" aria-hidden="true"><defs><path id="badge-path" d="M50 50m-38 0a38 38 0 1 1 76 0a38 38 0 1 1-76 0"/></defs><text><textPath href="#badge-path" textLength="236">PASSROUND · PASSKEY · STOCKS ON BASE ·</textPath></text><circle class="core" cx="50" cy="50" r="17"/><path class="spark-c" d="M50 39l2.6 8.4L61 50l-8.4 2.6L50 61l-2.6-8.4L39 50l8.4-2.6Z"/></svg>`;

const SHIELD = svg('<path d="M12 3 5 6v5c0 4.5 3 8.5 7 10 4-1.5 7-5.5 7-10V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>');

const LOGO = `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M14 6h36a10 10 0 0 1 10 10v26a10 10 0 0 1-10 10H26l-10 8v-8h-2A10 10 0 0 1 4 42V16A10 10 0 0 1 14 6z" fill="#e88b65"/><path d="M20 19h24M32 19v17" fill="none" stroke="#fff8f2" stroke-width="6" stroke-linecap="round"/><circle cx="32" cy="44" r="4" fill="#fff8f2"/></svg>`;

const LAMP = `<button class="lamp" id="lamp" type="button" aria-label="Switch light or dark mode"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 1v5"/><path d="M5 14a7 7 0 0 1 14 0Z" fill="currentColor"/><circle class="bulb" cx="12" cy="17" r="2.6" stroke="none"/><g class="cord"><path d="M17 14v5"/><circle cx="17" cy="20.5" r="1.3" fill="currentColor"/></g></svg></button>`;

const SKELETON = ["w40", "", "w70"]
  .map((w) => `<div class="row"><dt><span class="sk w40"></span></dt><dd><span class="sk ${w}"></span></dd></div>`)
  .join("");

function steps(labels: string[]): string {
  if (labels.length === 0) return "";
  const items = labels
    .map(
      (l, i) =>
        `<li${i === 0 ? ' class="current" aria-current="step"' : ""}><span class="dot"><span class="n">${i + 1}</span></span><span class="lbl">${l}</span></li>`,
    )
    .join("");
  return `<ol class="steps" id="steps" aria-label="Progress">${items}</ol>`;
}

function shell(kind: PageKind, id: string, nonce: string): string {
  const c = COPY[kind];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark"><title>${c.title} — Passround</title><style>${STYLE}</style>
<script nonce="${nonce}" src="https://telegram.org/js/telegram-web-app.js"></script></head>
<body data-page="${kind}" data-id="${id}"><main>
<header class="top"><div class="brand">${LOGO}<span>Passround</span></div><div class="top-r"><span class="net" id="net">Base</span>${LAMP}</div></header>
<section class="hero" aria-labelledby="title">
${BADGE}
<div class="hero-icon">${ICON[kind]}</div>
<h1 id="title">${c.heading}</h1>
<p class="amount" id="amount"><span class="sk"></span></p>
<p class="sub" id="sub"></p>
</section>
${steps(c.steps)}
<section class="card" aria-labelledby="details-h">
<h2 id="details-h">Details</h2>
<dl id="review" aria-busy="true">${SKELETON}</dl>
<details class="tech" id="techbox" hidden><summary>Technical details</summary><dl id="tech"></dl></details>
</section>
<p class="trust">${SHIELD}<span>${c.lead}</span></p>
<div id="status" role="status" aria-live="polite"></div>
<div class="actions">
<button id="primary" class="btn" type="button" disabled>${c.button}</button>
<button id="browser" class="btn secondary" type="button" hidden>Continue in browser</button>
<p class="fine">Signed with your passkey · Settles in USDC on Base</p>
</div>
</main><script nonce="${nonce}" src="/assets/miniapp.js"></script></body></html>`;
}

export function approvalPage(intentId: string, nonce: string): string {
  return shell("approve", intentId, nonce);
}

export function invitationPage(invitationId: string, nonce: string): string {
  return shell("invite", invitationId, nonce);
}

export function walletPage(nonce: string): string {
  return shell("wallet", "", nonce);
}

export function actionPage(kind: "claim" | "refund" | "release", intentId: string, nonce: string): string {
  return shell(kind, intentId, nonce);
}

/** DR-0008: grant (resource = session key address) or stop the small-payment allowance. */
export function allowancePage(kind: "allowance" | "allowance-stop", signer: string, nonce: string): string {
  return shell(kind, signer, nonce);
}

// ------------------------------------------------------------------ DR-0023 web dashboard

/** The dashboard behaviour script, served at /assets/me.js. */
export const ME_JS = readFileSync(new URL("./web/me.js", import.meta.url), "utf8");

/** /me: sign in with the wallet passkey, then balance, username, chats and activity (filled by /assets/me.js). */
export function mePage(nonce: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark"><title>My Passround</title><style>${STYLE}
.act{list-style:none;margin:0;padding:0}.act li{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(127,127,127,.18)}
.act li:last-child{border-bottom:0}.act .who{font-weight:600}.act .meta{font-size:.82rem;opacity:.7}.act .amt{font-weight:600;white-space:nowrap;text-align:right}
.act .in{color:var(--ok)}.empty{opacity:.7;padding:8px 0}</style></head>
<body data-page="me"><main>
<header class="top"><div class="brand">${LOGO}<span>Passround</span></div><div class="top-r"><span class="net" id="net">Base</span>${LAMP}</div></header>
<section class="hero" aria-labelledby="title">
<h1 id="title">My Passround</h1>
<p class="amount" id="amount"><span class="sk"></span></p>
<p class="sub" id="sub">Your wallet, your username and every payment, from every chat app.</p>
</section>
<section class="card" id="profile" hidden aria-labelledby="profile-h"><h2 id="profile-h">Wallet</h2><dl id="details"></dl></section>
<section class="card" id="send" hidden aria-labelledby="send-h"><h2 id="send-h">Send</h2>
<p class="hint">To a Passround username (like @name.arc) or a 0x address. You review and approve it with your passkey next.</p>
<input id="to" class="field" placeholder="@name.arc or 0x…" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="64">
<input id="amt" class="field" placeholder="Amount in USDC, e.g. 5" inputmode="decimal" autocomplete="off" maxlength="16">
<input id="note" class="field" placeholder="Note (optional)" autocomplete="off" maxlength="140">
<button id="sendbtn" class="btn" type="button">Review and approve</button></section>
<section class="card" id="activity" hidden aria-labelledby="act-h"><h2 id="act-h">Activity</h2><ul class="act" id="items"></ul>
<button id="more" class="btn secondary" type="button" hidden>Show older payments</button></section>
<div id="status" role="status" aria-live="polite"></div>
<div class="actions">
<button id="primary" class="btn" type="button" hidden>Sign in with passkey</button>
<button id="logout" class="btn secondary" type="button" hidden>Sign out</button>
<p class="fine">Sign in with the passkey of your Passround wallet. Every payment is approved with your passkey on the next page.</p>
</div>
</main><script nonce="${nonce}" src="/assets/me.js"></script></body></html>`;
}
