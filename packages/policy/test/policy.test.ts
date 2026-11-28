// T-021 — deterministic payment limits at below/equal/above boundaries; audited least-privilege config.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTenant, withTenantTx, type KeyMaterial } from "@passround/domain";
import { createTestDatabase, type TestDatabase } from "../../../infra/db/testdb.ts";
import {
  activatePolicy,
  canonicalJson,
  DENIAL_CATALOG,
  evaluatePolicy,
  getActivePolicy,
  largestAllowedAmount,
  policyDigest,
  setTenantFrozen,
  type PolicyInput,
} from "../src/index.ts";
import { policyBody } from "./harness.ts";

const body = policyBody();
const base: PolicyInput = {
  amount: 50_000_000n,
  mode: "DIRECT",
  asset: "USDC",
  chainId: 31337n,
  environment: "local",
  recipientCommitment: `0x${"aa".repeat(32)}`,
  isFirstPaymentToRecipient: false,
  senderDailyTotal: 0n,
  environmentExposure: 0n,
  expiresInSeconds: 3600n,
  frozen: false,
};
const ev = (p: Partial<PolicyInput>) => evaluatePolicy(body, { ...base, ...p });

describe("DR-0047 largest allowed amount", () => {
  const cases = [
    { balance: 900_000_000n, isFirstPaymentToRecipient: true, senderDailyTotal: 0n, environmentExposure: 0n },
    { balance: 900_000_000n, isFirstPaymentToRecipient: false, senderDailyTotal: 0n, environmentExposure: 0n },
    {
      balance: 900_000_000n,
      isFirstPaymentToRecipient: false,
      senderDailyTotal: 1_900_000_000n,
      environmentExposure: 0n,
    },
    {
      balance: 900_000_000n,
      isFirstPaymentToRecipient: false,
      senderDailyTotal: 0n,
      environmentExposure: 3_950_000_000n,
    },
    { balance: 7_000_000n, isFirstPaymentToRecipient: true, senderDailyTotal: 0n, environmentExposure: 0n },
  ];
  it("is allowed without a second approver, and one unit more is not (unless the balance is the cap)", () => {
    for (const c of cases) {
      const n = largestAllowedAmount(body, { ...c, frozen: false });
      expect(n).toBeGreaterThan(0n);
      const at = ev({ ...c, amount: n });
      expect(["ALLOW", "STEP_UP"]).toContain(at.outcome);
      if (n < c.balance) expect(["DENY", "DUAL_CONTROL"]).toContain(ev({ ...c, amount: n + 1n }).outcome);
    }
    expect(largestAllowedAmount(body, { ...cases[0]!, frozen: false })).toBe(300_000_000n);
    expect(largestAllowedAmount(body, { ...cases[4]!, frozen: false })).toBe(7_000_000n);
  });
  it("is zero when payments are paused or a limit is used up", () => {
    expect(largestAllowedAmount(body, { ...cases[1]!, frozen: true })).toBe(0n);
    expect(largestAllowedAmount(body, { ...cases[1]!, senderDailyTotal: 2_000_000_000n, frozen: false })).toBe(0n);
  });
});

describe("T-021 payment limits", () => {
  it("per-intent maximum: below and equal allow (with step-up/dual control), above denies", () => {
    expect(ev({ amount: 499_999_999n }).outcome).toBe("DUAL_CONTROL");
    expect(ev({ amount: 500_000_000n }).outcome).toBe("DUAL_CONTROL");
    expect(ev({ amount: 500_000_001n })).toMatchObject({ outcome: "DENY", reasons: ["LIMIT_PER_INTENT"] });
  });

  it("step-up and dual-control thresholds trigger at equality", () => {
    expect(ev({ amount: 99_999_999n }).outcome).toBe("ALLOW");
    expect(ev({ amount: 100_000_000n })).toMatchObject({ outcome: "STEP_UP", reasons: ["HIGH_VALUE"] });
    expect(ev({ amount: 399_999_999n }).outcome).toBe("STEP_UP");
    expect(ev({ amount: 400_000_000n }).outcome).toBe("DUAL_CONTROL");
  });

  it("daily sender limit counts prior exposure", () => {
    expect(ev({ senderDailyTotal: 1_950_000_000n }).outcome).toBe("ALLOW"); // exactly 2,000
    expect(ev({ senderDailyTotal: 1_950_000_001n })).toMatchObject({ outcome: "DENY", reasons: ["LIMIT_DAILY"] });
  });

  it("first-recipient limit and step-up", () => {
    expect(ev({ isFirstPaymentToRecipient: true, amount: 300_000_000n })).toMatchObject({ outcome: "STEP_UP" });
    expect(ev({ isFirstPaymentToRecipient: true, amount: 300_000_001n }).reasons).toContain("FIRST_RECIPIENT_LIMIT");
    expect(ev({ isFirstPaymentToRecipient: true, amount: 1n })).toMatchObject({
      outcome: "STEP_UP",
      reasons: ["FIRST_RECIPIENT"],
    });
  });

  it("blocked recipient, asset, chain, environment and mode rules deny", () => {
    const blocked = evaluatePolicy({ ...body, blockedRecipientCommitments: [base.recipientCommitment] }, base);
    expect(blocked.reasons).toEqual(["RECIPIENT_NOT_ALLOWED"]);
    expect(ev({ asset: "EURC" }).reasons).toContain("UNSUPPORTED_ROUTE");
    expect(ev({ chainId: 1n }).reasons).toContain("UNSUPPORTED_ROUTE");
    expect(ev({ environment: "base-mainnet" }).reasons).toContain("UNSUPPORTED_ROUTE");
    expect(evaluatePolicy({ ...body, allowedModes: ["CLAIM"] }, base).reasons).toContain("MODE_NOT_ALLOWED");
  });

  it("capped environment exposure: equal allows, above denies", () => {
    expect(ev({ environmentExposure: 3_950_000_000n }).outcome).toBe("ALLOW");
    expect(ev({ environmentExposure: 3_950_000_001n }).reasons).toContain("EXPOSURE_CAP");
  });

  it("expiry window and freeze deny", () => {
    expect(ev({ expiresInSeconds: BigInt(7 * 24 * 3600) }).outcome).toBe("ALLOW");
    expect(ev({ expiresInSeconds: BigInt(7 * 24 * 3600 + 1) }).reasons).toContain("EXPIRY_TOO_FAR");
    expect(ev({ frozen: true }).reasons).toContain("TENANT_FROZEN");
  });

  it("is deterministic and bound to an immutable policy digest; extra (model) fields cannot change the decision", () => {
    const a = ev({ amount: 120_000_000n });
    const withModel = evaluatePolicy(body, {
      ...base,
      amount: 120_000_000n,
      ...{ modelSuggestion: "ALLOW", uiOverride: true },
    } as PolicyInput);
    expect(withModel).toEqual(a);
    expect(a.policyDigest).toBe(policyDigest(body));
    expect(policyDigest({ ...body, limits: { ...body.limits, perIntentMaxMinor: "500000001" } })).not.toBe(
      a.policyDigest,
    );
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
  });

  it("display reasons never reveal thresholds", () => {
    for (const { display } of Object.values(DENIAL_CATALOG)) expect(display).not.toMatch(/\d/);
  });
});

describe("policy configuration is least-privilege, versioned and append-only audited", () => {
  let db: TestDatabase;
  let tenantId: string;
  const material: KeyMaterial = { kek: randomBytes(32), commitmentKey: randomBytes(32), keyVersion: 1 };
  beforeAll(async () => {
    db = await createTestDatabase();
    tenantId = (await provisionTenant(db.pool, material, "Policy Co")).tenantId;
  });
  afterAll(() => db.drop());

  it("rejects roles without policy:write and missing reasons", async () => {
    await expect(
      activatePolicy(db.pool, tenantId, body, { id: "s", role: "SUPPORT", reason: "x", expectedResourceVersion: null }),
    ).rejects.toThrow(/lacks policy:write/);
    await expect(
      activatePolicy(db.pool, tenantId, body, {
        id: "a",
        role: "TENANT_ADMIN",
        reason: " ",
        expectedResourceVersion: null,
      }),
    ).rejects.toThrow(/reason is required/);
  });

  it("activation, stale-version conflict, freeze and the audit trail", async () => {
    const d1 = await activatePolicy(db.pool, tenantId, body, {
      id: "a",
      role: "TENANT_ADMIN",
      reason: "v1",
      expectedResourceVersion: null,
    });
    const p2 = policyBody({ perIntentMaxMinor: "1000000" }, 2);
    await activatePolicy(db.pool, tenantId, p2, {
      id: "b",
      role: "SECURITY_ADMIN",
      reason: "tighten",
      expectedResourceVersion: 1,
    });
    await expect(
      activatePolicy(db.pool, tenantId, body, {
        id: "c",
        role: "SECURITY_ADMIN",
        reason: "stale writer",
        expectedResourceVersion: 1,
      }),
    ).rejects.toThrow(/policy state changed/);
    await expect(
      setTenantFrozen(db.pool, tenantId, true, {
        id: "o",
        role: "RECONCILER",
        reason: "x",
        expectedResourceVersion: 2,
      }),
    ).rejects.toThrow(/lacks freeze:write/);
    await setTenantFrozen(db.pool, tenantId, true, {
      id: "sec",
      role: "SECURITY_ADMIN",
      reason: "incident",
      expectedResourceVersion: 2,
    });
    const active = await withTenantTx(db.pool, tenantId, (c) => getActivePolicy(c, tenantId));
    expect(active).toMatchObject({ frozen: true, resourceVersion: 3, digest: policyDigest(p2) });
    expect(d1).toBe(policyDigest(body));
    const audit = await withTenantTx(db.pool, tenantId, (c) =>
      c.query("SELECT action, actor, actor_role, reason FROM policy_config_events ORDER BY event_id"),
    );
    expect(audit.rows.map((r) => r.action)).toEqual(["POLICY_ACTIVATED", "POLICY_ACTIVATED", "TENANT_FROZEN"]);
    await expect(db.pool.query("UPDATE policy_config_events SET reason = 'x'")).rejects.toThrow(/append-only/);
    await expect(db.pool.query("UPDATE policy_snapshots SET policy_version = 9")).rejects.toThrow(/append-only/);
  });
});
