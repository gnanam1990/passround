// DR-0025: built into apps/web/dist and served by the API at /me, /@username and /app/assets/*.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "/app/",
  build: {
    outDir: "dist",
    assetsDir: "assets",
    emptyOutDir: true,
    sourcemap: false,
    // Fonts are served as files from /app/assets (the CSP has no data: fonts).
    assetsInlineLimit: 0,
  },
});
