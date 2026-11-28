// Passround Mini App pages (served at /assets/miniapp.js). Every value shown comes from the API, which
// decoded it from the exact envelope; this script never builds calldata or decides state. It runs in
// Telegram's web view (initData auth) or, after a handoff, in the system browser (handoff token).
(function () {
  "use strict";
  const tg = window.Telegram && window.Telegram.WebApp;
  if (tg && tg.ready) tg.ready();
  const initData = tg && tg.initData ? tg.initData : "";
  const query = new URLSearchParams(location.search);
  const frag = new URLSearchParams(location.hash.slice(1));
  const adapter = query.get("adapter") || "";
  // DR-0021: the link token (h) and invitation token (t) leave the address bar and history once read. They are
  // kept for this tab only (sessionStorage), so a reload still works and closing the tab forgets them.
  const kept = "passround.frag." + location.pathname;
  try {
    const store = window.sessionStorage;
    if (frag.get("h") || frag.get("t")) store.setItem(kept, location.hash.slice(1));
    else if (!frag.get("as")) new URLSearchParams(store.getItem(kept) || "").forEach((v, k) => frag.set(k, v));
  } catch {
    // storage blocked: the page still works until it is reloaded
  }
  const handoff = frag.get("h") || "";
  // iMessage companion app (ASWebAuthenticationSession): a short app session in the fragment (DR-0004).
  const appSession = frag.get("as") || "";
  const AUTH = handoff
    ? "Passround-Handoff " + handoff
    : appSession
      ? "Passround-AppSession " + appSession
      : initData
        ? "tma " + initData
        : "";
  // Keep bearer tokens out of history once read.
  if (location.hash) window.history.replaceState(null, "", location.pathname + location.search);
  /** Back to the iMessage companion app with the final state (fixed callback; no return URL is accepted). */
  function backToApp(state) {
    if (appSession) setTimeout(() => (location.href = "passround-auth://approved#" + encodeURIComponent(state)), 1200);
  }
  const page = document.body.dataset.page || "";
  const id = document.body.dataset.id || "";
  const $ = (x) => document.getElementById(x);

  // ---------------------------------------------------------- look: light or dark (DR-0026)
  // The person's own choice (the lamp, shared with /me through localStorage) wins; else Telegram's scheme; else
  // the system setting (CSS media query). Display only.
  const THEME_KEY = "passround-theme";
  function savedTheme() {
    try {
      const v = window.localStorage.getItem(THEME_KEY);
      return v === "light" || v === "dark" ? v : "";
    } catch {
      return "";
    }
  }
  function paintChrome() {
    const dark = document.documentElement.dataset.scheme
      ? document.documentElement.dataset.scheme === "dark"
      : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    try {
      if (tg && initData && tg.setHeaderColor) tg.setHeaderColor(dark ? "#202724" : "#f1eee6");
      if (tg && initData && tg.setBackgroundColor) tg.setBackgroundColor(dark ? "#202724" : "#f1eee6");
    } catch {
      /* older Telegram clients */
    }
  }
  function applyScheme() {
    const own = savedTheme();
    if (own) document.documentElement.dataset.scheme = own;
    else if (tg && tg.colorScheme) document.documentElement.dataset.scheme = tg.colorScheme;
    paintChrome();
  }
  applyScheme();
  if (tg && initData) {
    try {
      if (tg.onEvent) tg.onEvent("themeChanged", applyScheme);
      if (tg.expand) tg.expand();
    } catch {
      /* older Telegram clients */
    }
  }
  const lampBtn = document.getElementById("lamp");
  if (lampBtn)
    lampBtn.addEventListener("click", () => {
      const root = document.documentElement;
      const isDark = root.dataset.scheme
        ? root.dataset.scheme === "dark"
        : window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      root.classList.add("theme-anim");
      setTimeout(() => root.classList.remove("theme-anim"), 500);
      root.dataset.scheme = isDark ? "light" : "dark";
      try {
        window.localStorage.setItem(THEME_KEY, root.dataset.scheme);
      } catch {
        /* not saved; works for this visit */
      }
      paintChrome();
    });
  function haptic(kind) {
    try {
      if (tg && tg.HapticFeedback) tg.HapticFeedback.notificationOccurred(kind);
    } catch {
      /* not available */
    }
  }

  const LABEL = {
    DRAFT: "Draft. No money has moved.",
    APPROVAL_REQUIRED: "Waiting for your approval.",
    AUTHORIZED: "Approved. Not sent yet.",
    SUBMITTING: "Sending to Base. Not settled yet.",
    SUBMITTED: "Sent. Waiting for Base confirmation.",
    UNKNOWN: "Checking Base. Do not pay again.",
    CONFIRMED: "Paid. Confirmed on Base.",
    CLAIMABLE: "Funded. Held until the recipient claims or it expires.",
    CLAIMED: "Claimed. Confirmed on Base.",
    RESERVED: "Held for the recipient until you release it or it expires.",
    RELEASABLE: "The recipient connected a wallet. Confirm it to release.",
    REFUNDABLE: "Expired unclaimed. The sender can refund.",
    REFUNDED: "Refunded. Confirmed on Base.",
    CANCELLED: "Cancelled. Returned to the sender.",
    REVERTED: "Not completed. No money moved.",
    REJECTED: "Rejected. No money moved.",
    FAILED: "Not sent. No money moved.",
    EXPIRED: "Expired. No money moved.",
  };
  const GOOD = new Set(["CONFIRMED", "CLAIMABLE", "CLAIMED", "RESERVED", "RELEASABLE", "REFUNDED"]);
  const BAD = new Set(["REVERTED", "REJECTED", "FAILED", "EXPIRED", "CANCELLED", "UNKNOWN"]);
  /** Progress step shown for an intent state, per page (index into that page's step list). */
  const STATE_STEP = {
    claim: { CLAIMABLE: 1, CLAIMED: 3, REFUNDABLE: 1, REFUNDED: 3 },
    refund: { REFUNDABLE: 1, REFUNDED: 3 },
    release: { RESERVED: 1, RELEASABLE: 2, CONFIRMED: 3 },
    approve: { CONFIRMED: 3, CLAIMABLE: 3, RESERVED: 3, RELEASABLE: 3 },
  };

  // ------------------------------------------------------------ rendering
  /** tone: undefined (in progress), "ok", or "warn" / true (problem). */
  function say(text, tone) {
    const s = $("status");
    s.textContent = text;
    s.className = tone === true || tone === "warn" ? "warn" : tone === "ok" ? "ok" : "";
  }
  /** The amount rolls in digit by digit; it always shows the exact final string (never a count-up). */
  function hero(amount, sub) {
    const a = $("amount");
    a.textContent = "";
    const text = amount || "";
    const m = /^(.*?)\s*(USDC)$/.exec(text);
    a.classList.toggle("text", !m);
    const sr = document.createElement("span");
    sr.className = "vh";
    sr.textContent = text;
    const vis = document.createElement("span");
    vis.setAttribute("aria-hidden", "true");
    if (m) {
      Array.from(m[1]).forEach((ch, i) => {
        const d = document.createElement("span");
        d.className = "d";
        d.textContent = ch;
        d.style.animationDelay = i * 45 + "ms";
        vis.append(d);
      });
      const u = document.createElement("span");
      u.className = "unit";
      u.textContent = m[2];
      u.style.animationDelay = m[1].length * 45 + 80 + "ms";
      vis.append(u);
    } else {
      const f = document.createElement("span");
      f.className = "fade";
      f.textContent = text;
      vis.append(f);
    }
    a.append(sr, vis);
    if (sub !== undefined) $("sub").textContent = sub;
  }
  const TICK =
    '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="tick" pathLength="1" d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  /** Success moment: the hero icon turns into a drawn check with a spark burst. */
  function celebrate() {
    const h = document.querySelector(".hero");
    if (!h || h.classList.contains("won")) return;
    h.classList.add("won");
    const ic = h.querySelector(".hero-icon");
    ic.innerHTML = TICK;
    for (let i = 0; i < 14; i++) {
      const sp = document.createElement("span");
      sp.className = "spark";
      sp.style.setProperty("--a", (i * 360) / 14 + "deg");
      sp.style.setProperty("--d", 30 + (i % 3) * 7 + "px");
      sp.style.animationDelay = (i % 2) * 70 + "ms";
      ic.append(sp);
    }
    if ($("flow")) $("flow").classList.add("done");
    const WON = {
      approve: "Payment sent",
      release: "Payment released",
      claim: "Payment received",
      refund: "Money returned",
    };
    if (WON[page] && $("title")) $("title").textContent = WON[page];
    confetti();
    haptic("success");
  }
  /** A short burst of paper in the page's colours (display only; skipped with reduced motion). */
  function confetti() {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = document.createElement("div");
    box.className = "confetti";
    box.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 34; i++) {
      const c = document.createElement("i");
      const side = i % 2 ? 1 : -1;
      c.style.setProperty("--x", side * (30 + Math.random() * 170) + "px");
      c.style.setProperty("--u", 60 + Math.random() * 110 + "px");
      c.style.setProperty("--y", 260 + Math.random() * 420 + "px");
      c.style.setProperty("--r", Math.random() * 720 - 360 + "deg");
      c.style.setProperty("--d", Math.random() * 180 + "ms");
      box.append(c);
    }
    document.body.append(box);
    setTimeout(() => box.remove(), 2600);
  }
  /** You → recipient, with a coin on the way (display only: the names come from the API's review). */
  function flow(toLabel, fromLabel) {
    const h = document.querySelector(".hero");
    if (!h || $("flow")) return;
    const f = document.createElement("div");
    f.id = "flow";
    f.className = "flow";
    f.setAttribute("aria-hidden", "true");
    const who = (cls, letter, label) => {
      const w = document.createElement("div");
      w.className = "who " + cls;
      const b = document.createElement("b");
      b.textContent = letter;
      const t = document.createElement("span");
      t.textContent = label;
      w.append(b, t);
      return w;
    };
    const lane = document.createElement("div");
    lane.className = "lane";
    const coin = document.createElement("i");
    coin.className = "coin";
    lane.append(coin);
    const name = String(toLabel || "");
    const letter = (name.replace(/^@/, "").charAt(0) || "?").toUpperCase();
    const from = String(fromLabel || "You");
    f.append(who("me", from.charAt(0).toUpperCase(), from), lane, who("to", letter, name));
    h.append(f);
  }
  const ICON_COPY =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>';
  const ICON_OPEN =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>';
  /** Copy the address, and (inside the chat app) open the full app: the two things people do here most. */
  function quickActions(w) {
    if ($("quick")) return;
    const q = document.createElement("div");
    q.id = "quick";
    q.className = "quick";
    const qbtn = (icon, text) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "qbtn";
      b.innerHTML = icon;
      const t = document.createElement("span");
      t.textContent = text;
      b.append(t);
      return [b, t];
    };
    const [copy, ct] = qbtn(ICON_COPY, "Copy address");
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(w.account);
        ct.textContent = "Copied";
        copy.classList.add("done");
        haptic("success");
        setTimeout(() => {
          ct.textContent = "Copy address";
          copy.classList.remove("done");
        }, 1600);
      } catch {
        ct.textContent = short(w.account);
      }
    };
    q.append(copy);
    if (!handoff) {
      const [open] = qbtn(ICON_OPEN, "Open full app");
      open.onclick = () => (location.href = "/me");
      q.append(open);
    } else q.style.gridTemplateColumns = "1fr";
    document.querySelector(".hero").insertAdjacentElement("afterend", q);
  }
  // Press ripple + light haptic on every main button.
  document.addEventListener("pointerdown", (e) => {
    const b = e.target && e.target.closest ? e.target.closest(".btn") : null;
    if (!b || b.disabled) return;
    const r = b.getBoundingClientRect();
    const size = Math.max(r.width, r.height);
    const sp = document.createElement("span");
    sp.className = "ripple";
    sp.style.width = sp.style.height = size + "px";
    sp.style.left = e.clientX - r.left - size / 2 + "px";
    sp.style.top = e.clientY - r.top - size / 2 + "px";
    b.append(sp);
    setTimeout(() => sp.remove(), 650);
    try {
      if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred("light");
    } catch {
      /* not available */
    }
  });
  // Reduced motion also stops the SVG relay pulse (CSS cannot pause SMIL).
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.querySelectorAll("svg").forEach((x) => x.pauseAnimations && x.pauseAnimations());
  }
  function setStep(i) {
    const ol = $("steps");
    if (!ol) return;
    // The approve page shows the progress bar only once signing has started (one screen before that).
    if (i > 0) ol.classList.add("go");
    Array.from(ol.children).forEach((li, k) => {
      li.classList.toggle("done", k < i);
      li.classList.toggle("current", k === i);
      if (k === i) li.setAttribute("aria-current", "step");
      else li.removeAttribute("aria-current");
    });
  }
  function stepLabel(i, text) {
    const ol = $("steps");
    const li = ol && ol.children[i];
    if (li) li.querySelector(".lbl").textContent = text;
  }
  function stepFor(state) {
    const m = STATE_STEP[page];
    if (m && m[state] !== undefined) setStep(m[state]);
  }
  function busy(btn, on) {
    btn.disabled = on;
    btn.setAttribute("aria-busy", on ? "true" : "false");
  }
  function netName(chainId) {
    return String(chainId) === "8453" ? "Base" : String(chainId) === "84532" ? "Base Sepolia" : "Chain " + chainId;
  }
  function short(addr) {
    return addr && addr.length > 14 ? addr.slice(0, 6) + "…" + addr.slice(-4) : addr || "";
  }
  function when(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }

  const ADDR = /^0x[0-9a-fA-F]{40}$/;
  const HASH = /^0x[0-9a-fA-F]{64}$/;
  function copyButton(value) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "copy";
    b.textContent = "Copy";
    b.setAttribute("aria-label", "Copy address");
    b.onclick = async () => {
      try {
        await navigator.clipboard.writeText(value);
        b.textContent = "Copied";
        b.classList.add("done");
        haptic("success");
        setTimeout(() => {
          b.textContent = "Copy";
          b.classList.remove("done");
        }, 1600);
      } catch {
        b.textContent = "Select to copy";
      }
    };
    return b;
  }
  /** Each entry: [label, value, { tech?: true }]. Technical rows go into the folded section. */
  function rows(list) {
    const main = $("review");
    const tech = $("tech");
    main.textContent = "";
    tech.textContent = "";
    let anyTech = false;
    let anyMore = false;
    let n = 0;
    for (const [k, v, opt] of list) {
      const row = document.createElement("div");
      row.className = "row";
      row.style.animationDelay = n++ * 50 + "ms";
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      const text = String(v);
      dd.textContent = opt && opt.short ? short(text) : text;
      if (opt && opt.short) dd.title = text;
      if (ADDR.test(text) || HASH.test(text)) dd.classList.add("mono");
      if (ADDR.test(text)) dd.append(copyButton(text));
      row.append(dt, dd);
      if (opt && (opt.tech || opt.more)) {
        tech.append(row);
        anyTech = true;
        anyMore = anyMore || Boolean(opt.more);
      } else main.append(row);
    }
    main.removeAttribute("aria-busy");
    $("techbox").hidden = !anyTech;
    $("techbox").querySelector("summary").textContent = anyMore ? "More details" : "Technical details";
  }

  // ------------------------------------------------------------ helpers
  function b64u(buf) {
    let bin = "";
    for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function fromB64u(s) {
    const t = s.replace(/-/g, "+").replace(/_/g, "/");
    const padded = t + "===".slice((t.length + 3) % 4);
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  }
  function hexToBytes(h) {
    return Uint8Array.from(
      h
        .slice(2)
        .match(/../g)
        .map((x) => parseInt(x, 16)),
    );
  }
  /** Integer minor units (6 decimals) to a display string, without floating point. */
  function usdc(minor) {
    const s = String(minor)
      .replace(/^0+(?=\d)/, "")
      .padStart(7, "0");
    const whole = s.slice(0, -6).replace(/^0+(?=\d)/, "");
    const frac = s.slice(-6).replace(/0+$/, "");
    return (frac ? whole + "." + frac : whole) + " USDC";
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function api(method, path, payload) {
    const headers = { authorization: AUTH, "x-passround-adapter": adapter };
    if (payload !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET") headers["idempotency-key"] = crypto.randomUUID();
    const r = await fetch(path, {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    let j = {};
    try {
      j = await r.json();
    } catch {
      /* empty body */
    }
    if (!r.ok) throw Object.assign(new Error(j.message || "Request failed (" + r.status + ")"), { status: r.status });
    return j;
  }

  function feeText(f) {
    if (!f) return "Shown before signing";
    if (f.paidBy === "SPONSOR") return "Sponsored (0 USDC)";
    if (f.maxChargeMinor && f.maxChargeMinor !== "0") return "Up to " + usdc(f.maxChargeMinor) + " from your account";
    return "Paid by your account";
  }

  // DR-0032: who connected the wallet a reservation is released to: the name the sender paid, the app that proved
  // it, and when. Shown as text only (never HTML).
  function connectedText(r) {
    const who = r.name ? r.name + " on " + r.app : r.app || "The recipient";
    const when = r.connectedAt ? ", connected " + new Date(r.connectedAt).toLocaleString() : "";
    return who + when;
  }

  // DR-0041: a passkey works only on the host it was made for. During a domain move a wallet made on the old
  // host signs there: this same page reopens on that host, and the link token goes along in the fragment.
  function onPasskeyHost(rpId) {
    const h = location.hostname;
    if (!rpId || h === rpId || h.endsWith("." + rpId)) return true;
    const hash = frag.toString();
    location.replace("https://" + rpId + location.pathname + location.search + (hash ? "#" + hash : ""));
    return false;
  }

  async function passkeyGet(challengeHex, rpId, credentialIds) {
    if (!onPasskeyHost(rpId)) return new Promise(() => {});
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: hexToBytes(challengeHex),
        rpId,
        userVerification: "required",
        allowCredentials: (credentialIds || []).map((c) => ({ type: "public-key", id: fromB64u(c) })),
        timeout: 120000,
      },
    });
    const a = cred.response;
    return {
      credentialId: b64u(cred.rawId),
      authenticatorData: b64u(a.authenticatorData),
      clientDataJSON: b64u(a.clientDataJSON),
      signature: b64u(a.signature),
    };
  }

  async function passkeyCreate(ch) {
    const cred = await navigator.credentials.create({
      publicKey: {
        rp: { id: ch.rpId, name: "Passround" },
        user: { id: fromB64u(ch.userHandle), name: ch.userName, displayName: ch.userName },
        challenge: hexToBytes(ch.challenge),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        attestation: "none",
        timeout: 120000,
      },
    });
    const r = cred.response;
    if (typeof r.getPublicKey !== "function" || typeof r.getAuthenticatorData !== "function") {
      throw new Error("This browser cannot create a Passround passkey. Update it or use another browser.");
    }
    return {
      credentialId: b64u(cred.rawId),
      clientDataJSON: b64u(r.clientDataJSON),
      authenticatorData: b64u(r.getAuthenticatorData()),
      publicKey: b64u(r.getPublicKey()),
      publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
    };
  }

  /** Telegram's web view often cannot use passkeys; continue the same step in the system browser. */
  function offerBrowser(purpose, resource, extraFragment) {
    if (handoff || !tg || !initData) return;
    const b = $("browser");
    b.hidden = false;
    b.onclick = async () => {
      busy(b, true);
      try {
        const j = await api("POST", "/v1/handoff", { purpose, resource });
        tg.openLink(j.url + (extraFragment ? "&" + extraFragment : ""));
        say("Continue in your browser. You can close this window.");
      } catch (e) {
        say(e.message, true);
      }
      busy(b, false);
    };
  }
  function passkeyProblem(purpose, resource, extraFragment) {
    haptic("warning");
    say(
      "The passkey step did not complete. Nothing was sent." +
        (handoff ? "" : " If passkeys do not work inside Telegram on this device, continue in your browser.") +
        ($("another") || $("another-phone") ? " Or use another phone that has your passkey." : ""),
      true,
    );
    offerBrowser(purpose, resource, extraFragment);
    if (handoff) wayOutToo();
  }
  function noPasskeys() {
    return !window.PublicKeyCredential || !navigator.credentials;
  }

  // ------------------------------------------------- DR-0071: approve on another phone
  // A phone or browser with no passkey hands the same step to a phone that has the wallet's passkey: a QR code and
  // the link. Only that wallet's own passkey can approve there. The link carries no key and expires (10 minutes).
  let qrLoad = null;
  /** The QR drawer (/assets/mini-qr.js), loaded on first use under this page's script nonce. */
  function loadQr() {
    if (window.PassroundQr) return Promise.resolve(window.PassroundQr);
    if (!qrLoad)
      qrLoad = new Promise((res, rej) => {
        const own = document.querySelector('script[src="/assets/miniapp.js"]');
        const el = document.createElement("script");
        el.nonce = own ? own.nonce : "";
        el.src = "/assets/mini-qr.js";
        el.onload = () => (window.PassroundQr ? res(window.PassroundQr) : rej(new Error("The QR code did not load.")));
        el.onerror = () => {
          qrLoad = null;
          rej(new Error("The QR code did not load. Check your connection and try again."));
        };
        document.head.appendChild(el);
      });
    return qrLoad;
  }
  /** When a handoff link stops working (its claims are readable; only the server's MAC makes them valid). */
  function handoffExpiry(token) {
    try {
      const c = JSON.parse(atob(String(token).split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
      return typeof c.e === "number" ? new Date(c.e * 1000) : null;
    } catch {
      return null;
    }
  }
  /** The link for another phone: this page's own link in a browser, or a fresh one inside Telegram. */
  async function anotherPhoneLink(purpose, resource, extraFragment) {
    if (handoff) {
      const t = frag.get("t");
      return location.origin + location.pathname + location.search + "#h=" + handoff + (t ? "&t=" + t : "");
    }
    if (tg && initData) {
      const j = await api("POST", "/v1/handoff", { purpose, resource });
      return j.url + (extraFragment ? "&" + extraFragment : "");
    }
    return null;
  }
  /** "Use another phone", under the step's own buttons. Not for iMessage, whose app session stays in its app. */
  function anotherPhoneButton(purpose, resource, extraFragment) {
    if (appSession || (!handoff && !(tg && initData)) || $("another")) return null;
    const b = makeButton("Use another phone", true);
    b.id = "another";
    b.onclick = () => showAnotherPhone(purpose, resource, extraFragment);
    const browser = $("browser");
    (browser && !browser.hidden ? browser : $("primary")).insertAdjacentElement("afterend", b);
    return b;
  }
  async function showAnotherPhone(purpose, resource, extraFragment) {
    const b = $("another");
    if (b) busy(b, true);
    try {
      const [link, qr] = await Promise.all([anotherPhoneLink(purpose, resource, extraFragment), loadQr()]);
      if (!link) return;
      let box = $("another-phone");
      if (!box) {
        box = document.createElement("div");
        box.id = "another-phone";
        box.className = "another";
        (b || $("primary")).insertAdjacentElement("afterend", box);
      }
      box.textContent = "";
      const title = document.createElement("p");
      title.className = "another-title";
      title.textContent = page === "approve" ? "Approve on another phone" : "Continue on another phone";
      const drawing = qr.qrDrawing(link);
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "-2 -2 " + (drawing.n + 4) + " " + (drawing.n + 4));
      svg.setAttribute("shape-rendering", "crispEdges");
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", "QR code of the link for another phone");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", drawing.d);
      path.setAttribute("fill", "#18160f");
      svg.append(path);
      const code = document.createElement("div");
      code.className = "qr";
      code.append(svg);
      const steps = document.createElement("ol");
      steps.className = "another-steps";
      for (const line of [
        "Scan this with the phone that has your Passround passkey, or send yourself the link.",
        page === "approve"
          ? "Check the payment there, then approve with that phone's fingerprint, face or PIN."
          : "Finish there with that phone's fingerprint, face or PIN.",
        "This page and your chat update when it is done.",
      ]) {
        const li = document.createElement("li");
        li.textContent = line;
        steps.append(li);
      }
      const until = handoffExpiry(new URLSearchParams(link.split("#")[1] || "").get("h"));
      const fine = document.createElement("p");
      fine.className = "hint";
      fine.textContent =
        (until
          ? "The link works until " + until.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + ". "
          : "") + "It holds no key: only your own passkey can approve. Show it only to yourself.";
      const copy = makeButton("Copy link", true);
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(link);
          say("Link copied. Open it on the other phone.", "ok");
        } catch {
          say("Copy did not work here. Scan the QR code instead.", true);
        }
      };
      box.append(title, code, steps, fine, copy);
      if (b) b.hidden = true;
      box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      say(e.message, true);
    } finally {
      if (b) busy(b, false);
    }
  }

  // ------------------------------------------------- DR-0058: small payments approved with Face ID in Telegram
  // The phone's session key lives only in Telegram's Face ID token on this device: it is read back only after a
  // successful Face ID check, used to sign one DR-0008 AllowancePayment, and never kept or sent anywhere. Its
  // address (not secret) is remembered here so the page knows which allowance is this phone's.
  const bm = tg && tg.BiometricManager;
  const FACEID_ADDR = "passround.faceid.address";
  function faceIdReady() {
    if (!bm || !initData || handoff || !(tg.isVersionAtLeast && tg.isVersionAtLeast("7.2")))
      return Promise.resolve(false);
    if (bm.isInited) return Promise.resolve(Boolean(bm.isBiometricAvailable));
    return new Promise((res) => bm.init(() => res(Boolean(bm.isBiometricAvailable))));
  }
  /** Calls a BiometricManager method and resolves with its callback's arguments. */
  function bmCall(method, ...args) {
    return new Promise((res) => bm[method](...args, (...r) => res(r)));
  }
  let signerLoad = null;
  /** The signer (/assets/tg-sign.js), loaded on first use under this page's script nonce. */
  function loadSigner() {
    if (window.PassroundSign) return Promise.resolve(window.PassroundSign);
    if (!signerLoad)
      signerLoad = new Promise((res, rej) => {
        const own = document.querySelector('script[src="/assets/miniapp.js"]');
        const el = document.createElement("script");
        el.nonce = own ? own.nonce : "";
        el.src = "/assets/tg-sign.js";
        el.onload = () =>
          window.PassroundSign ? res(window.PassroundSign) : rej(new Error("The Face ID signer did not load."));
        el.onerror = () => {
          signerLoad = null;
          rej(new Error("The Face ID signer did not load. Nothing was sent."));
        };
        document.head.appendChild(el);
      });
    return signerLoad;
  }
  function savedFaceIdAddress() {
    try {
      return window.localStorage.getItem(FACEID_ADDR) || "";
    } catch {
      return "";
    }
  }
  function rememberFaceIdAddress(addr) {
    try {
      if (addr) window.localStorage.setItem(FACEID_ADDR, addr);
      else window.localStorage.removeItem(FACEID_ADDR);
    } catch {
      /* storage blocked: the status line is then less precise, payments still verify onchain */
    }
  }

  /** Wallet page: turn Face ID payments on (once, with the passkey in the browser) or off. */
  async function faceIdSection() {
    if (!(await faceIdReady())) return;
    let st;
    try {
      st = await api("GET", "/v1/allowance");
    } catch {
      return; // the allowance is not switched on here
    }
    let box = $("faceid");
    if (!box) {
      box = document.createElement("div");
      box.id = "faceid";
      box.className = "extra";
      ($("extra") || $("primary")).insertAdjacentElement("afterend", box);
    }
    box.textContent = "";
    const mine = faceIdIsMine(st);
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = mine
      ? "Face ID payments are on: up to " +
        usdc(st.perPaymentMinor) +
        " each, " +
        usdc(st.remainingMinor) +
        " left until " +
        when(st.expiresAt) +
        ". A first payment to anyone still needs your passkey."
      : "Approve small repeat payments with Face ID right here in Telegram, within limits your passkey sets once in your browser. A first payment to anyone still needs your passkey.";
    if (mine) {
      const stop = makeButton("Stop Face ID payments", true);
      stop.onclick = async () => {
        busy(stop, true);
        try {
          await bmCall("updateBiometricToken", "");
          rememberFaceIdAddress("");
          const j = await api("POST", "/v1/handoff", { purpose: "allowance-stop", resource: "-" });
          tg.openLink(j.url);
          say("The Face ID key is deleted from this phone. Cancel the allowance onchain in your browser too.", "ok");
        } catch (e) {
          say(e.message, true);
        }
        busy(stop, false);
      };
      box.append(hint, stop);
      return;
    }
    const on = makeButton("Approve small payments with Face ID", true);
    on.onclick = () => setUpFaceId(on);
    box.append(hint, on);
  }

  /** Is this phone's Face ID key the wallet's live allowance key? (st = GET /v1/allowance) */
  function faceIdIsMine(st) {
    return Boolean(
      st.active && bm.isBiometricTokenSaved && savedFaceIdAddress() === String(st.signer || "").toLowerCase(),
    );
  }

  /**
   * One-time set-up: a new key goes into Telegram's Face ID store on this phone, then the system browser opens so the
   * passkey sets the limits onchain. The page checks again when the person comes back to Telegram.
   */
  async function setUpFaceId(btn) {
    busy(btn, true);
    try {
      const [granted] = bm.isAccessGranted
        ? [true]
        : await bmCall("requestAccess", { reason: "Passround uses Face ID to approve small payments in Telegram." });
      if (!granted) throw new Error("Face ID access was not allowed. You can allow it in Telegram's settings.");
      const S = await loadSigner();
      const key = S.newKey();
      const addr = S.addressOf(key).toLowerCase();
      const [saved] = await bmCall("updateBiometricToken", key);
      if (!saved) throw new Error("Telegram did not keep the Face ID key. Nothing was set up.");
      rememberFaceIdAddress(addr);
      const j = await api("POST", "/v1/handoff", { purpose: "allowance", resource: addr });
      tg.openLink(j.url);
      say("Your browser opens: tap Allow with passkey there once. Then come back to Telegram.", "ok");
    } catch (e) {
      say(e.message, true);
    }
    busy(btn, false);
  }

  /** Runs fn each time the person comes back to Telegram (for example from the browser step). */
  function onReturn(fn) {
    let last = 0;
    const run = () => {
      if (document.visibilityState === "hidden" || Date.now() - last < 1500) return;
      last = Date.now();
      void Promise.resolve()
        .then(fn)
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", run);
    if (tg && tg.onEvent) tg.onEvent("activated", run);
  }

  /** Browser step finished: one tap back to the chat app the step came from. */
  /** The chat app a back link opens: only the server's fixed shapes (as validBackLink checks them), or the website. */
  function backApp(url) {
    if (!url) return "";
    if (url === "/me") return "my wallet";
    if (/^\/checkout\/[0-9a-f-]{36}$/.test(url)) return "checkout";
    if (/^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}$/.test(url)) return "Telegram";
    if (/^https:\/\/discord\.com\/channels\/(?:@me|\d{5,25})\/\d{5,25}$/.test(url)) return "Discord";
    if (/^https:\/\/line\.me\/R\/(?:oaMessage\/%40[a-z0-9._-]{2,40}\/|nv\/chat)$/.test(url)) return "LINE";
    return "";
  }

  /**
   * The way out once a step is over (done, failed, or impossible): back to the chat app the link came from when
   * known; inside Telegram, Done closes the Mini App; otherwise the website, and a line saying the page can close.
   * The step's own buttons go away, so nothing invites a second attempt.
   */
  function nextSteps(url, keep = false) {
    if (!keep) {
      for (const x of ["primary", "browser", "another", "another-phone", "computer-tip"]) if ($(x)) $(x).hidden = true;
      const trust = document.querySelector(".trust");
      if (trust) trust.hidden = true;
    }
    if ($("next-steps")) return;
    const box = document.createElement("div");
    box.id = "next-steps";
    box.style.display = "grid";
    box.style.gap = "10px";
    const app = backApp(url);
    if (app) {
      const b = makeButton("Back to " + app, false);
      b.id = "back";
      b.onclick = () => (location.href = url);
      box.append(b);
    }
    if (tg && initData && !handoff && tg.close) {
      const d = makeButton("Done", Boolean(app));
      d.onclick = () => tg.close();
      box.append(d);
    } else if (app !== "my wallet") {
      const m = makeButton("Open my wallet", Boolean(app));
      m.onclick = () => (location.href = "/me");
      box.append(m);
      if (!app) {
        const hint = document.createElement("p");
        hint.className = "fine";
        hint.style.display = "block";
        hint.textContent = "You can close this page and go back to your chat.";
        box.append(hint);
      }
    }
    // While the step can still be done, the way out sits under its button; once it is over, it takes its place.
    if (keep) $("primary").parentNode.insertBefore(box, $("primary").nextSibling);
    else $("primary").parentNode.insertBefore(box, $("primary"));
  }
  /** Where this page's way out leads (set when the page loads; null when the link came from no known app). */
  let pageBackTo = null;
  /** A step that can still be tried (passkey cancelled, refused): its button stays, with a way out under it. */
  function wayOutToo() {
    nextSteps(pageBackTo, true);
  }
  /** Kept for the pages that already called it: the same way out. */
  function backButton(url) {
    nextSteps(url);
  }

  /**
   * Whether this payment can still be approved: only while it waits for approval. After an unclear or failed
   * outcome the approve button never comes back (INV-06: an unknown outcome is not permission to try again).
   */
  async function stillApprovable() {
    try {
      const s = await api("GET", "/v1/intents/" + id);
      return s.state === "APPROVAL_REQUIRED" || s.state === "DRAFT";
    } catch {
      return false;
    }
  }

  /**
   * Approve page inside Telegram: Face ID when this phone holds the live key and the server offers it; else say
   * why not, or offer the one-time set-up when Face ID could cover a payment like this one.
   */
  async function faceIdOnApprove(j) {
    if ($("faceid-pay") || !(await faceIdReady())) return;
    const v = j.review;
    let st;
    try {
      st = await api("GET", "/v1/allowance");
    } catch {
      return; // the allowance is not switched on here
    }
    const old = $("faceid-setup");
    if (faceIdIsMine(st)) {
      if (old) old.remove();
      if (j.allowance) return faceIdButton(j);
      return say(
        "Face ID covers repeat payments to people you have paid before, up to " +
          usdc(st.perPaymentMinor) +
          " each (" +
          usdc(st.remainingMinor) +
          " left). This one needs your passkey in your browser.",
      );
    }
    const small =
      (v.mode === "TRANSFER" || v.mode === "DIRECT") && BigInt(v.amountMinor) <= BigInt(st.offer.perPaymentMinor);
    if (!small || old) return;
    // One line of text and one more button next to "Approve in browser", so the page still fits one screen.
    say(
      "Skip the browser next time: set up Face ID for repeat payments up to " +
        usdc(st.offer.perPaymentMinor) +
        ". Your passkey sets that limit once.",
    );
    const on = makeButton("Set up Face ID payments", true);
    on.id = "faceid-setup";
    on.onclick = () => setUpFaceId(on);
    $("browser").insertAdjacentElement("afterend", on);
  }

  /** Approve page: "Approve with Face ID" when the server offers the allowance and this phone holds the key. */
  async function faceIdButton(j) {
    const o = j.allowance;
    const v = j.review;
    if (!o || String(o.intentId).toLowerCase() !== id.toLowerCase()) return;
    if (!(await faceIdReady()) || !bm.isBiometricTokenSaved) return;
    // The key signs exactly the terms this page shows.
    if (v.recipient && String(v.recipient).toLowerCase() !== String(o.to).toLowerCase()) return;
    if ($("faceid-pay")) return;
    const f = makeButton("Approve with Face ID", false);
    f.id = "faceid-pay";
    const actions = $("primary").parentNode;
    actions.insertBefore(f, actions.firstChild);
    $("primary").className = "btn secondary";
    $("browser").className = "btn secondary";
    say("A small repeat payment: approve it here with Face ID, within your allowance.");
    f.onclick = async () => {
      busy(f, true);
      try {
        const [ok, key] = await bmCall("authenticate", {
          reason: ("Pay " + v.amountDisplay + " with Passround").slice(0, 128),
        });
        if (!ok || !key) throw new Error("Face ID did not complete. Nothing was sent.");
        const S = await loadSigner();
        const signature = await S.signAllowance(key, o);
        setStep(1);
        await api("POST", "/v1/intents/" + id + "/allowance", { deadline: o.deadline, signature });
        setStep(2);
        say("Approved with Face ID. Sending to Base — not settled yet.");
        const end = await watchIntent(id, ["CONFIRMED", "REVERTED", "FAILED", "REJECTED", "EXPIRED"]);
        // Paid, failed or still unknown: every way to approve this payment goes, and the way out appears.
        f.hidden = true;
        if ($("faceid-setup")) $("faceid-setup").remove();
        nextSteps(j.backTo);
        void end;
      } catch (e) {
        say(e.message || "The Face ID payment did not go through. Nothing was sent.", true);
        busy(f, false);
        if (!(await stillApprovable())) {
          f.hidden = true;
          nextSteps(j.backTo);
        }
      }
    };
  }

  async function watchIntent(intentId, finals) {
    for (let i = 0; i < 60; i++) {
      await sleep(3000);
      try {
        const j = await api("GET", "/v1/intents/" + intentId);
        const final = finals.includes(j.state);
        const tone = BAD.has(j.state) ? "warn" : final && GOOD.has(j.state) ? "ok" : undefined;
        const text = LABEL[j.state] || "Status: " + j.state;
        say(text, tone);
        $("sub").textContent = text;
        stepFor(j.state);
        if (final) {
          if (tone === "ok") celebrate();
          else haptic("warning");
          return j.state;
        }
      } catch {
        /* keep polling */
      }
    }
    say("Still checking Base. You can close this; the chat will be updated.");
    return null;
  }

  async function createWallet(purpose, resource, extraFragment) {
    if (noPasskeys()) return passkeyProblem(purpose, resource, extraFragment);
    const ch = await api("POST", "/v1/wallet/challenge", {});
    let registration;
    try {
      registration = await passkeyCreate(ch);
    } catch (e) {
      if (e && e.message && e.message.startsWith("This browser")) return say(e.message, true);
      return passkeyProblem(purpose, resource, extraFragment);
    }
    say("Creating your wallet on Base…");
    return api("POST", "/v1/wallet", { token: ch.token, registration });
  }

  // --------------------------------------------------------------- DR-0012: one wallet, one username

  const CHANNEL_NAMES = {
    TELEGRAM: "Telegram",
    IMESSAGE: "iMessage",
    WHATSAPP: "WhatsApp",
    DISCORD: "Discord",
    SLACK: "Slack",
    SMS: "SMS",
    MESSENGER: "Messenger",
    INSTAGRAM: "Instagram",
    REDDIT: "Reddit",
    X: "X",
    WEB: "Web",
    GOOGLE_CHAT: "Google Chat",
    TEAMS: "Microsoft Teams",
    LINE: "LINE",
    VIBER: "Viber",
    WECHAT: "WeChat",
    RCS: "RCS",
    XMTP: "XMTP",
  };

  /** Proves the wallet with its passkey over a fresh challenge bound to this chat. */
  async function walletProof(credentialIds) {
    const ch = await api("POST", "/v1/wallet/challenge", {});
    const a = await passkeyGet(ch.challenge, ch.rpId, credentialIds || []);
    return {
      token: ch.token,
      credentialId: a.credentialId,
      assertion: { authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature },
    };
  }

  function extraBox() {
    let box = $("extra");
    if (!box) {
      box = document.createElement("div");
      box.id = "extra";
      box.className = "extra";
      $("primary").insertAdjacentElement("afterend", box);
    }
    box.textContent = "";
    return box;
  }

  function makeButton(text, secondary) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = secondary ? "btn secondary" : "btn";
    b.textContent = text;
    return b;
  }

  function walletExtras(w) {
    const box = extraBox();
    if (!w.username) {
      const label = document.createElement("p");
      label.className = "hint";
      label.textContent = "Claim a username so people can pay you from any chat app, like @yourname.arc.";
      const input = document.createElement("input");
      input.id = "username";
      input.className = "field";
      input.placeholder = "yourname";
      input.autocomplete = "off";
      input.autocapitalize = "off";
      input.spellcheck = false;
      input.maxLength = 24;
      const claim = makeButton("Claim username", true);
      claim.onclick = async () => {
        busy(claim, true);
        try {
          const proof = await walletProof(w.credentialIds);
          const r = await api("POST", "/v1/username", { username: input.value, ...proof });
          celebrate();
          say("Your username is " + r.username + ". People can pay you from any chat with it.", "ok");
          busy(claim, false);
          return walletPage();
        } catch (e) {
          say(e.message, true);
        }
        busy(claim, false);
      };
      box.append(label, input, claim);
    }
    const ids = w.identities || [];
    if (ids.length) {
      const card = document.createElement("section");
      card.className = "card chats";
      const head = document.createElement("h2");
      head.textContent = "Chats that use this wallet";
      card.append(head);
      box.append(card);
      for (const it of ids) {
        const row = document.createElement("div");
        row.className = "linked";
        const name = document.createElement("span");
        name.className = "app";
        const appName = CHANNEL_NAMES[it.channel] || it.channel;
        const ini = document.createElement("i");
        ini.textContent = String(appName).charAt(0);
        name.append(ini, appName);
        if (it.thisChat) {
          const here = document.createElement("small");
          here.textContent = "(this chat)";
          name.append(" ", here);
        }
        row.append(name);
        if (ids.length > 1) {
          const un = document.createElement("button");
          un.type = "button";
          un.textContent = "Unlink";
          un.onclick = async () => {
            un.disabled = true;
            try {
              const proof = await walletProof(w.credentialIds);
              await api("POST", "/v1/wallet/unlink", { linkId: it.linkId, ...proof });
              say((CHANNEL_NAMES[it.channel] || it.channel) + " is no longer linked to this wallet.", "ok");
              return walletPage();
            } catch (e) {
              say(e.message, true);
            }
            un.disabled = false;
          };
          row.append(un);
        }
        card.append(row);
      }
    }
    // DR-0019: a new chat joins this wallet only with a one-time code shown here, in a chat that already uses it.
    const more = makeButton("Link another chat app", true);
    more.onclick = async () => {
      busy(more, true);
      try {
        const r = await api("POST", "/v1/wallet/link-code", {});
        const code = document.createElement("p");
        code.className = "linkcode";
        code.textContent = r.code;
        const how = document.createElement("p");
        how.className = "hint";
        how.textContent =
          'In the other chat app, send "wallet" to Passround, open the page it sends you and type this code ' +
          "(valid 10 minutes, once). Never type it on a page someone else sent you.";
        more.replaceWith(code, how);
        return;
      } catch (e) {
        say(e.message, true);
      }
      busy(more, false);
    };
    box.append(more);
    // DR-0022: a chat that got its own wallet before DR-0012 moves onto the owner's main wallet.
    if (!w.username) box.append(moveButton(w));
  }

  function moveButton(w) {
    const app = CHANNEL_NAMES[w.channel] || w.channel || "chat";
    const start = makeButton("Move this " + app + " chat to my main wallet", true);
    start.onclick = () => {
      const label = document.createElement("p");
      label.className = "hint";
      label.textContent =
        'Use one wallet for every chat. In a chat that uses your main wallet, send "wallet" and tap ' +
        '"Link another chat app", then type the code here. You will sign twice: first with this ' +
        "chat's wallet passkey, then with your main wallet's passkey.";
      const balance = BigInt(w.usdcBalanceMinor || "0");
      if (balance > 0n) {
        label.textContent =
          "This wallet still holds " +
          usdc(w.usdcBalanceMinor) +
          ". Pay it to your main wallet first (for example: pay @yourname.arc " +
          usdc(w.usdcBalanceMinor).replace(/ USDC$/, "") +
          "), then come back to move this chat.";
        start.replaceWith(label);
        return;
      }
      const codeInput = document.createElement("input");
      codeInput.id = "movecode";
      codeInput.className = "field";
      codeInput.placeholder = "ABCD-EFGH";
      codeInput.autocomplete = "one-time-code";
      codeInput.autocapitalize = "characters";
      codeInput.spellcheck = false;
      codeInput.maxLength = 9;
      const go = makeButton("Move this " + app + " chat", false);
      go.onclick = async () => {
        busy(go, true);
        try {
          if (!/^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(codeInput.value.trim()))
            throw new Error("Type the 8-letter code from a chat that uses your main wallet.");
          // Telegram's web view often cannot use passkeys: offer the same page in the browser (the code stays valid).
          if (noPasskeys()) {
            busy(go, false);
            return passkeyProblem("wallet", "-");
          }
          // The code says which wallet is the main one; checked first, so a wrong code costs no passkey step.
          const main = await api("POST", "/v1/wallet/link-code/check", { linkCode: codeInput.value.trim() });
          let from, to;
          try {
            say("Step 1 of 2: sign with this chat's current wallet passkey.");
            from = await walletProof(w.credentialIds);
            say("Step 2 of 2: sign with your main wallet's passkey.");
            to = await walletProof(main.credentialIds);
          } catch {
            busy(go, false);
            return passkeyProblem("wallet", "-");
          }
          await api("POST", "/v1/wallet/move", { linkCode: codeInput.value.trim(), from, to });
          celebrate();
          say("This " + app + " chat now uses your main wallet.", "ok");
          busy(go, false);
          return walletPage();
        } catch (e) {
          say(e.message, true);
        }
        busy(go, false);
      };
      start.replaceWith(label, codeInput, go);
    };
    return start;
  }

  // --------------------------------------------------------------- pages

  async function walletPage() {
    const w = await api("GET", "/v1/wallet");
    const btn = $("primary");
    if (w.network) $("net").textContent = w.network;
    if (w.account) {
      hero(usdc(w.usdcBalanceMinor), w.username ? w.username : "Wallet " + short(w.account));
      quickActions(w);
      rows([
        ["Username", w.username || "Not claimed yet"],
        ["Wallet", w.account, { short: true }],
        ["Balance", usdc(w.usdcBalanceMinor)],
        ["Network", w.network],
        ["Signs with", "Your passkey on this device"],
      ]);
      btn.hidden = true;
      if (w.faucetHint) say(w.faucetHint);
      walletExtras(w);
      void faceIdSection().catch(() => {});
      // Back from the browser step: show the new Face ID status.
      if (!handoff) onReturn(faceIdSection);
      // In the browser (a link from a chat), the way back; inside Telegram its own Close is always there.
      else nextSteps(w.backTo);
      return;
    }
    hero("No wallet yet", "Create one, or use the wallet you already have on another chat app.");
    rows([
      ["Wallet", "Not set up"],
      ["Network", w.network || "Base"],
    ]);
    // DR-0012: one wallet for every chat. Linking needs the existing wallet's passkey and (DR-0019) a one-time
    // code from a chat that already uses that wallet, so a page forwarded from a stranger's chat cannot link.
    const box = extraBox();
    const app = CHANNEL_NAMES[w.channel] || w.channel || "this chat app";
    const label = document.createElement("p");
    label.className = "hint";
    label.textContent =
      'Already have a Passround wallet? In a chat that uses it, send "wallet" and tap "Link another chat app". ' +
      "Type the code here to use that wallet from this " +
      app +
      " chat.";
    // Security scan F26: say which chat account this page acts for. A page someone forwarded acts for them.
    const who = document.createElement("p");
    who.className = "hint";
    who.textContent =
      "This page links " +
      (w.chatAccount || "this chat account") +
      " on " +
      app +
      ". If that is not you, stop here: someone sent you their own link.";
    const codeInput = document.createElement("input");
    codeInput.id = "linkcode";
    codeInput.className = "field";
    codeInput.placeholder = "ABCD-EFGH";
    codeInput.autocomplete = "one-time-code";
    codeInput.autocapitalize = "characters";
    codeInput.spellcheck = false;
    codeInput.maxLength = 9;
    const link = makeButton("Link this " + app + " chat to my wallet", true);
    link.onclick = async () => {
      busy(link, true);
      try {
        if (!/^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(codeInput.value.trim()))
          throw new Error("Type the 8-letter code from a chat that already uses your wallet.");
        if (noPasskeys()) return passkeyProblem("wallet", "-");
        const main = await api("POST", "/v1/wallet/link-code/check", { linkCode: codeInput.value.trim() });
        const proof = await walletProof(main.credentialIds);
        await api("POST", "/v1/wallet/link", { linkCode: codeInput.value.trim(), ...proof });
        celebrate();
        say("This chat now uses your existing wallet.", "ok");
        busy(link, false);
        return walletPage();
      } catch (e) {
        say(e.message, true);
      }
      busy(link, false);
    };
    box.append(who, label, codeInput, link);
    btn.textContent = "Create a new wallet";
    btn.disabled = false;
    btn.onclick = async () => {
      busy(btn, true);
      try {
        const r = await createWallet("wallet", "-");
        if (r && r.account) {
          celebrate();
          say("Wallet ready.", "ok");
          busy(btn, false);
          return walletPage();
        }
      } catch (e) {
        say(e.message, true);
      }
      busy(btn, false);
    };
  }

  async function approvePage() {
    const [j, cur] = await Promise.all([
      api("GET", "/v1/intents/" + id + "/approval"),
      api("GET", "/v1/intents/" + id).catch(() => null),
    ]);
    pageBackTo = j.backTo || null;
    const v = j.review;
    const reserve = v.mode === "RESERVE";
    $("net").textContent = netName(v.chainId);
    if (reserve) stepLabel(2, "Held");
    const transfer = v.mode === "TRANSFER";
    hero(
      v.amountDisplay,
      reserve
        ? "Held for the recipient until you release it"
        : transfer
          ? "Sent straight to this address. It can't be undone: check it"
          : v.mode === "CLAIM"
            ? "Escrowed until the recipient claims it"
            : "Paid straight to the recipient's wallet",
    );
    flow(j.recipientUsername || short(transfer ? v.recipient : v.recipientWalletFingerprint));
    const to =
      v.recipientMappingVersion && v.recipientMappingVersion !== "0"
        ? v.recipientWalletFingerprint + " (mapping v" + v.recipientMappingVersion + ")"
        : v.recipientWalletFingerprint;
    // One screen: who, how much, the fee. Everything else is one tap away under "More details". A direct transfer
    // with no verified username keeps its full address in view, since that address is the only check there is.
    const more = { more: true };
    rows([
      j.recipientUsername ? ["To", j.recipientUsername + " ✓ verified"] : ["To", transfer ? v.recipient : to],
      ["Amount", v.amountDisplay],
      ["Network fee", feeText(j.networkFee)],
      ...(j.recipientUsername ? [["Address", transfer ? v.recipient : to, more]] : []),
      [
        "Type",
        reserve
          ? "Held until you release"
          : transfer
            ? "Direct transfer (irreversible)"
            : v.mode === "CLAIM"
              ? "Claim escrow"
              : "Direct payment",
        more,
      ],
      ["Expires", when(v.expiresAt), more],
      ["Refund rule", v.refundRule, more],
      ["Policy check", j.decision.outcome, more],
      ["Network", netName(v.chainId) + " (" + v.chainId + ")", { tech: true }],
      ["Expires (UTC)", v.expiresAt, { tech: true }],
      ["Operation", v.operationDigest, { tech: true }],
    ]);
    const btn = $("primary");
    // Opened again after it was approved, paid or ended: show where it stands, never a second approval.
    if (cur && !["DRAFT", "APPROVAL_REQUIRED"].includes(cur.state)) {
      const text = LABEL[cur.state] || "Status: " + cur.state;
      $("sub").textContent = text;
      stepFor(cur.state);
      if (GOOD.has(cur.state) && $("flow")) $("flow").classList.add("done");
      say(text, GOOD.has(cur.state) ? "ok" : BAD.has(cur.state) ? "warn" : undefined);
      return nextSteps(pageBackTo || cur.backTo);
    }
    btn.textContent = "Approve with passkey";
    btn.disabled = false;
    btn.onclick = async () => {
      busy(btn, true);
      if (noPasskeys()) {
        busy(btn, false);
        return passkeyProblem("approve", id);
      }
      let assertion;
      try {
        assertion = await passkeyGet(j.userOpHash, j.rpId, j.credentialIds);
      } catch {
        busy(btn, false);
        return passkeyProblem("approve", id);
      }
      try {
        setStep(1);
        if ($("flow")) $("flow").classList.add("go");
        await api("POST", "/v1/intents/" + id + "/approval", {
          resourceVersion: j.resourceVersion,
          unsignedUserOperation: j.unsignedUserOperation,
          assertion,
        });
        setStep(2);
        say("Approved. Sending to Base — not settled yet.");
        await api("POST", "/v1/intents/" + id + "/submit");
        const end = await watchIntent(id, [
          "CONFIRMED",
          "CLAIMABLE",
          "RESERVED",
          "RELEASABLE",
          "REVERTED",
          "FAILED",
          "REJECTED",
          "EXPIRED",
        ]);
        busy(btn, false);
        // Paid, failed or still unknown: the step is over here, and the way out replaces the approve button.
        nextSteps(j.backTo);
        backToApp(end || "PENDING");
      } catch (e) {
        say(e.message, true);
        busy(btn, false);
        if (!(await stillApprovable())) nextSteps(j.backTo);
        else wayOutToo();
      }
    };
    if (handoff || !tg || !initData) return;
    void faceIdOnApprove(j).catch(() => {});
    // Back in Telegram after the browser: the payment may be approved there already, or Face ID set up now.
    let following = false;
    onReturn(async () => {
      if (following || document.querySelector('.actions [aria-busy="true"]')) return;
      const s = await api("GET", "/v1/intents/" + id);
      if (["DRAFT", "APPROVAL_REQUIRED"].includes(s.state)) {
        if (!$("faceid-pay")) await faceIdOnApprove(await api("GET", "/v1/intents/" + id + "/approval"));
        return;
      }
      following = true;
      for (const x of ["primary", "browser", "faceid-pay", "another", "another-phone", "computer-tip"])
        if ($(x)) $(x).hidden = true;
      if ($("faceid-setup")) $("faceid-setup").remove();
      nextSteps(null);
      const text = LABEL[s.state] || "Status: " + s.state;
      $("sub").textContent = text;
      stepFor(s.state);
      if (GOOD.has(s.state)) {
        say(text, "ok");
        celebrate();
      } else if (BAD.has(s.state)) say(text, "warn");
      else
        await watchIntent(id, [
          "CONFIRMED",
          "CLAIMABLE",
          "RESERVED",
          "RELEASABLE",
          "REVERTED",
          "FAILED",
          "REJECTED",
          "EXPIRED",
        ]);
    });
  }

  async function invitePage() {
    const token = frag.get("t") || "";
    const extra = "t=" + token;
    const btn = $("primary");
    let w = await api("GET", "/v1/wallet");
    pageBackTo = w.backTo || null;
    if (w.network) $("net").textContent = w.network;
    const ready = () => {
      setStep(1);
      hero("Wallet ready", "Wallet " + short(w.account) + " — connect it to receive this payment.");
      rows([
        ["Your wallet", w.account],
        ["Next", "Connect it to this payment with your passkey"],
      ]);
      btn.textContent = "Connect this wallet with passkey";
      busy(btn, false);
    };
    if (w.account) ready();
    else {
      hero("You've got a payment", "Create a passkey wallet to receive it.");
      rows([
        ["Your wallet", "Not set up"],
        ["Next", "Create a passkey wallet, then connect it"],
      ]);
      btn.textContent = "Create passkey wallet";
      btn.disabled = false;
    }
    btn.onclick = async () => {
      busy(btn, true);
      try {
        if (!w.account) {
          const r = await createWallet("invite", id, extra);
          if (!r || !r.account) return busy(btn, false);
          w = await api("GET", "/v1/wallet");
          haptic("success");
          ready();
          say("Wallet ready. Now connect it to this payment.", "ok");
          return;
        }
        if (noPasskeys()) {
          busy(btn, false);
          return passkeyProblem("invite", id, extra);
        }
        const prep = await api("POST", "/v1/recipient-invitations/" + id + "/prepare", { token, wallet: w.account });
        let assertion;
        try {
          assertion = await passkeyGet(prep.updateDigest, w.rpId, w.credentialIds);
        } catch {
          busy(btn, false);
          return passkeyProblem("invite", id, extra);
        }
        const acc = await api("POST", "/v1/recipient-invitations/" + id + "/accept", {
          token,
          wallet: w.account,
          assertion,
        });
        setStep(2);
        say("Connecting your wallet on Base…");
        for (let i = 0; i < 60; i++) {
          await sleep(3000);
          const u = await api("GET", "/v1/binding-updates/" + acc.bindingUpdateId);
          if (u.state === "CONFIRMED") {
            setStep(3);
            celebrate();
            btn.hidden = true;
            hero("Wallet connected", "The sender is notified to send you the payment.");
            nextSteps(w.backTo);
            return say("Wallet connected. The sender is notified to send the payment to it; nothing moved yet.", "ok");
          }
          if (u.state === "REVERTED" || u.state === "EXPIRED") {
            haptic("error");
            busy(btn, false);
            nextSteps(w.backTo);
            return say("The wallet could not be connected (" + u.state + "). Ask the sender for a new request.", true);
          }
        }
        say("Still checking Base. You can close this; the chat will be updated.");
        nextSteps(w.backTo);
      } catch (e) {
        say(e.message, true);
        busy(btn, false);
        wayOutToo();
      }
    };
  }

  async function actionPage(kind) {
    const base = kind === "claim" ? "claims" : kind === "refund" ? "refunds" : "releases";
    const [intent, w] = await Promise.all([api("GET", "/v1/intents/" + id), api("GET", "/v1/wallet")]);
    pageBackTo = intent.backTo || null;
    if (w.network) $("net").textContent = w.network;
    const amount = usdc(intent.amountMinor);
    hero(amount, LABEL[intent.state] || intent.state);
    // Where the money goes on this page: from you to the recipient, or from the held payment to you.
    if (kind === "release") flow("Recipient");
    else flow("You", "Held");
    stepFor(intent.state);
    rows(
      kind === "release"
        ? [
            ["Amount", amount],
            ["Status", LABEL[intent.state] || intent.state],
            ["From your wallet", w.account || "Not set up", { short: true }],
          ]
        : [
            ["Amount", amount],
            ["Status", LABEL[intent.state] || intent.state],
            ["To your wallet", w.account || "Not set up", { short: true }],
          ],
    );
    const btn = $("primary");
    const want = kind === "claim" ? "CLAIMABLE" : kind === "refund" ? "REFUNDABLE" : "RELEASABLE";
    if (intent.state !== want) {
      btn.hidden = true;
      if (GOOD.has(intent.state) && STATE_STEP[kind][intent.state] === 3) say(LABEL[intent.state], "ok");
      nextSteps(intent.backTo);
      return;
    }
    btn.textContent =
      kind === "claim" ? "Claim with passkey" : kind === "refund" ? "Refund with passkey" : "Release with passkey";
    btn.disabled = false;
    // DR-0033: the sender may trust the exact wallet released to; it is recorded only with this passkey release.
    let trustBox = null;
    if (kind === "release") {
      const label = document.createElement("label");
      label.className = "trust-choice";
      label.style.display = "flex";
      label.style.gap = "10px";
      label.style.alignItems = "flex-start";
      label.style.margin = "4px 0 14px";
      label.style.fontSize = "14px";
      trustBox = document.createElement("input");
      trustBox.type = "checkbox";
      trustBox.id = "trust-them";
      trustBox.style.marginTop = "3px";
      const text = document.createElement("span");
      text.textContent =
        "Trust them: next time, pay this exact wallet directly, with no 24-hour hold. " +
        "It stops by itself if they connect another wallet, and you can remove it on your profile.";
      label.append(trustBox, text);
      btn.closest(".actions").before(label);
    }
    btn.onclick = async () => {
      busy(btn, true);
      if (noPasskeys()) {
        busy(btn, false);
        return passkeyProblem(kind, id);
      }
      try {
        const prep = await api("GET", "/v1/" + base + "/" + id + "/prepare");
        rows(
          kind === "release"
            ? [
                ["Amount", amount],
                ...(prep.connectedRecipient ? [["Connected by", connectedText(prep.connectedRecipient)]] : []),
                ["To recipient wallet", prep.release.wallet],
                ["Wallet check", prep.release.walletFingerprint],
                ["Network fee", feeText(prep.networkFee)],
                ["Binding version", "v" + prep.release.version, { tech: true }],
              ]
            : [
                ["Amount", amount],
                ["To your wallet", w.account],
                ["Network fee", feeText(prep.networkFee)],
              ],
        );
        let assertion;
        try {
          assertion = await passkeyGet(prep.userOpHash, w.rpId, w.credentialIds);
        } catch {
          busy(btn, false);
          return passkeyProblem(kind, id);
        }
        await api("POST", "/v1/" + base + "/" + id + "/authorize", {
          unsignedUserOperation: prep.unsignedUserOperation,
          assertion,
          ...(trustBox && trustBox.checked ? { trust: true } : {}),
        });
        await api("POST", "/v1/" + base + "/" + id + "/submit");
        say("Sent to Base — not settled yet.");
        // A reverted or failed attempt is final too: the page stops waiting and shows the way out.
        const failed = ["REVERTED", "FAILED", "REJECTED"];
        await watchIntent(
          id,
          kind === "claim"
            ? ["CLAIMED", "REFUNDABLE", ...failed]
            : kind === "refund"
              ? ["REFUNDED", ...failed]
              : ["CONFIRMED", "REFUNDABLE", ...failed],
        );
        busy(btn, false);
        nextSteps(intent.backTo);
      } catch (e) {
        say(e.message, true);
        busy(btn, false);
        const now = await api("GET", "/v1/intents/" + id).catch(() => null);
        if (!now || now.state !== want) nextSteps(intent.backTo);
        else wayOutToo();
      }
    };
  }

  /** DR-0008: grant (id = the Mac's session key) or stop the small-payment allowance. */
  async function allowancePage(stop) {
    const path = stop ? "/v1/allowance/revoke" : "/v1/allowance/grant/" + id;
    const j = await api("GET", path);
    pageBackTo = j.backTo || null;
    const v = j.review;
    if (stop) {
      hero(
        "Stop allowance",
        j.backTo ? "Every payment needs your passkey again." : "Every payment needs Face ID again.",
      );
      rows([
        ["Wallet", v.wallet],
        ["USDC approval", "Set to 0"],
      ]);
    } else {
      hero(usdc(v.perPaymentMinor) + " each", "Up to " + usdc(v.totalMinor) + " in total, then your passkey again");
      rows([
        ["Per payment", usdc(v.perPaymentMinor)],
        ["Total", usdc(v.totalMinor)],
        ["Ends", when(v.expiresAt)],
        ["First payment to anyone", "Still needs your passkey"],
        ...(v.replaces ? [["Replaces", "The allowance on your other device ends"]] : []),
        ["Wallet", v.wallet, { tech: true }],
        ["Session key", v.sessionKey, { tech: true }],
      ]);
      // DR-0058: one session key per wallet, so a new grant ends the one on a Mac or another phone.
      if (v.replaces) say("This ends the small-payment allowance you set up on another device.", true);
    }
    const purpose = stop ? "allowance-stop" : "allowance";
    const resource = stop ? "-" : id;
    const btn = $("primary");
    btn.textContent = stop ? "Stop with passkey" : "Allow with passkey";
    btn.disabled = false;
    btn.onclick = async () => {
      busy(btn, true);
      if (noPasskeys()) {
        busy(btn, false);
        return passkeyProblem(purpose, resource);
      }
      let assertion;
      try {
        assertion = await passkeyGet(j.userOpHash, j.rpId, j.credentialIds);
      } catch {
        busy(btn, false);
        return passkeyProblem(purpose, resource);
      }
      try {
        setStep(1);
        say(stop ? "Stopping on Base…" : "Turning it on, on Base…");
        await api("POST", path, { unsignedUserOperation: j.unsignedUserOperation, assertion });
        setStep(2);
        haptic("success");
        say(
          j.backTo
            ? stop
              ? "Stopped. Every payment needs your passkey again."
              : "Done. Go back to " +
                (backApp(j.backTo) || "your chat") +
                ": small repeat payments there now need only Face ID."
            : stop
              ? "Stopped. Payments need Face ID again."
              : "Done. Small repeat payments from Messages go through now.",
          "ok",
        );
        btn.hidden = true;
        backButton(j.backTo);
        backToApp(stop ? "STOPPED" : "ACTIVE");
      } catch (e) {
        say(e.message, true);
        busy(btn, false);
        wayOutToo();
      }
    };
  }

  async function main() {
    if (!AUTH) {
      // Opened without its one-time link (for example copied into another browser): no app is assumed.
      hero("Open the link again", "This page needs the link from your chat.");
      rows([["Status", "Link not opened from your chat"]]);
      say("Tap the link in your chat again to continue. Nothing was sent.", true);
      return nextSteps(null);
    }
    // Telegram's in-app browser often cannot reach a passkey (Android WebView, Telegram Desktop): a passkey saved
    // in Google Password Manager or iCloud Keychain may never appear, or the prompt may hang. The same step in the
    // system browser is offered from the start, not only after the in-app attempt fails.
    if (tg && initData && !handoff && ["approve", "invite", "wallet", "claim", "refund", "release"].includes(page)) {
      offerBrowser(page, page === "wallet" ? "-" : id, page === "invite" ? "t=" + (frag.get("t") || "") : undefined);
      // On iPhone, Mac and Android the in-app browser cannot use a passkey for passround.example at all (only an app's own
      // linked domains), so the system browser is the main button there and the in-app try comes second.
      if (["ios", "macos", "android"].includes(tg.platform)) {
        const b = $("browser");
        const p = $("primary");
        b.textContent = page === "approve" ? "Approve in browser" : "Continue in browser";
        b.className = "btn";
        p.classList.add("secondary");
        p.parentNode.insertBefore(b, p);
        // The "your passkey signs exactly this" note belongs to the browser page, where the passkey is used.
        // A passkey never works inside Telegram here, on any page: only the browser button is shown.
        p.hidden = true;
        const trust = document.querySelector(".trust");
        if (trust) trust.hidden = true;
        say(
          page === "approve"
            ? "Your passkey works in your browser, not inside Telegram."
            : "On this device your passkey works in your browser, not inside Telegram. The chat updates when it is done.",
        );
      } else $("browser").textContent = "Use my browser instead";
    }
    if (["approve", "invite", "wallet", "claim", "refund", "release"].includes(page)) {
      const resource = page === "wallet" ? "-" : id;
      const extra = page === "invite" ? "t=" + (frag.get("t") || "") : undefined;
      const another = anotherPhoneButton(page, resource, extra);
      // DR-0071: a browser that cannot do passkeys at all (an old phone, a phone without Google Play services)
      // shows the other-phone card straight away instead of a button that can only fail.
      if (another && noPasskeys() && !(tg && initData && !handoff)) {
        $("primary").hidden = true;
        say("This browser cannot use passkeys. Use another phone that has your Passround passkey.");
        showAnotherPhone(page, resource, extra);
      } else if (another && handoff && !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
        // On a computer without its own passkey, the browser's passkey window offers "Use a phone or tablet".
        const tip = document.createElement("p");
        tip.className = "hint";
        tip.id = "computer-tip";
        tip.textContent = "On a computer? Choose “Use a phone or tablet” in the passkey window and scan its code.";
        another.insertAdjacentElement("afterend", tip);
      }
    }
    if (page === "wallet") return walletPage();
    if (page === "approve") return approvePage();
    if (page === "invite") return invitePage();
    if (page === "claim" || page === "refund" || page === "release") return actionPage(page);
    if (page === "allowance") return allowancePage(false);
    if (page === "allowance-stop") return allowancePage(true);
  }
  main().catch((e) => {
    const expired = /handoff link|expired|UNAUTHENTICATED/i.test(String((e && e.message) || ""));
    if ($("review").getAttribute("aria-busy")) {
      hero(expired ? "Link expired" : "Unavailable", "Nothing was sent.");
      rows([["Status", expired ? "This link has expired" : "Could not load this page"]]);
    }
    say(
      expired
        ? "This link has expired. Ask for a new one in your chat (send the command again). Nothing was sent."
        : (e && e.message) || "Something went wrong. Nothing was sent.",
      true,
    );
    nextSteps(null);
  });
})();
