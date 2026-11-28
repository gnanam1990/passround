import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { GiftApp, giftRoute } from "./gifts/GiftApp.tsx";
import { initTheme } from "./theme.ts";
import "./styles.css";

initTheme();
// M07: the gift pages (landing, approval, gift card, stats, legal); everything else is the lifted dashboard.
const gift = giftRoute(location.pathname);
createRoot(document.getElementById("root")!).render(
  <StrictMode>{gift ? <GiftApp route={gift} /> : <App />}</StrictMode>,
);
