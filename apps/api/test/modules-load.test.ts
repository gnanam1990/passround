// A fresh checkout must be able to load every API module the server imports. pages.ts once read an untracked
// web/me.js at import time, so the server crashed with ENOENT on any clean clone.
import { describe, expect, it } from "vitest";

describe("API modules load from a clean checkout", () => {
  it("imports pages, me-routes and server without reading files that are not in git", async () => {
    await expect(import("../src/pages.ts")).resolves.toBeTruthy();
    await expect(import("../src/me-routes.ts")).resolves.toBeTruthy();
    await expect(import("../src/server.ts")).resolves.toBeTruthy();
  }, 60_000);
});
