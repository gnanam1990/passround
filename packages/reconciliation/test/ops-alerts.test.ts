// M08 operational alerts: auth failures, role changes, contract pause, exposure, outbox lag and
// reconciliation lag fire from real journal/chain state and resolve when the condition clears.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClaimVaultArtifact, setAutomine, mine } from "@passround/chain";
import { evaluateAlerts, DEFAULT_THRESHOLDS, reconcileIntent, submitIntent } from "../src/index.ts";
import { directAuthorized, reconcilerDeps, submitterDeps, world, type World } from "./helpers.ts";

let w: World;
beforeAll(async () => {
  ({ w } = await world());
}, 240_000);
afterAll(() => w.stop());

const conditions = (rows: { condition: string }[]) => rows.map((r) => r.condition);
const deny = (action: string) =>
  w.db.pool.query(
    "INSERT INTO operator_audit (tenant_id, operator_id, role, route, action, result) VALUES ($1, 'op-x', 'SUPPORT', 'POST /console/login', $2, 'DENIED')",
    [w.tenantId, action],
  );

describe("M08 operational alerts", () => {
  it("AUTH_FAILURES fires at the threshold, not below it", async () => {
    for (let i = 0; i < 4; i++) await deny("LOGIN");
    expect(conditions(await evaluateAlerts(w.db.pool, w.tenantId))).not.toContain("AUTH_FAILURES");
    await deny("STEP_UP:export");
    expect(conditions(await evaluateAlerts(w.db.pool, w.tenantId))).toContain("AUTH_FAILURES");
    // Outside the window the condition clears and the alert resolves.
    const later = Math.floor(Date.now() / 1000) + 3600;
    expect(conditions(await evaluateAlerts(w.db.pool, w.tenantId, DEFAULT_THRESHOLDS, later))).not.toContain(
      "AUTH_FAILURES",
    );
  });

  it("ROLE_CHANGE fires on an audited role change", async () => {
    await w.db.pool.query(
      "INSERT INTO operator_audit (tenant_id, operator_id, role, route, object_ref, action, result) VALUES ($1, 'admin', 'TENANT_ADMIN', 'operator-admin', 'op-y', 'ROLE_CHANGED', 'COMPLETED')",
      [w.tenantId],
    );
    expect(conditions(await evaluateAlerts(w.db.pool, w.tenantId))).toContain("ROLE_CHANGE");
  });

  it("CONTRACT_FUNDING_PAUSED follows the vault's onchain pause flag", async () => {
    const h = await w.stack.guardian.writeContract({
      address: w.stack.addresses.vault,
      abi: ClaimVaultArtifact.abi,
      functionName: "pauseFunding",
      args: [],
    } as never);
    await w.stack.publicClient.waitForTransactionReceipt({ hash: h });
    const paused = (await w.stack.publicClient.readContract({
      address: w.stack.addresses.vault,
      abi: ClaimVaultArtifact.abi,
      functionName: "fundingPaused",
    } as never)) as boolean;
    const a = await evaluateAlerts(w.db.pool, w.tenantId, DEFAULT_THRESHOLDS, undefined, { fundingPaused: paused });
    expect(a.find((x) => x.condition === "CONTRACT_FUNDING_PAUSED")?.severity).toBe("HIGH");
    expect(
      conditions(await evaluateAlerts(w.db.pool, w.tenantId, DEFAULT_THRESHOLDS, undefined, { fundingPaused: false })),
    ).not.toContain("CONTRACT_FUNDING_PAUSED");
  });
});

describe("M08 exposure and lag signals on an unpaused vault", () => {
  let w2: World;
  beforeAll(async () => {
    ({ w: w2 } = await world());
  }, 240_000);
  afterAll(() => w2.stop());

  it("fire with value and age, and resolve when reconciliation catches up", async () => {
    const intent = await directAuthorized(w2, { amountMinor: "25000000", purpose: "ops-exposure" });
    let a = await evaluateAlerts(w2.db.pool, w2.tenantId, DEFAULT_THRESHOLDS, undefined, { exposureWarnRatio: 0.005 });
    expect(a.find((x) => x.condition === "EXPOSURE_NEAR_CAP")?.value_minor).toBe("25000000");

    await setAutomine(w2.stack, false);
    try {
      await submitIntent(submitterDeps(w2), w2.tenantId, intent.intentId);
    } finally {
      await setAutomine(w2.stack, true);
    }
    const future = Math.floor(Date.now() / 1000) + 3600;
    a = await evaluateAlerts(w2.db.pool, w2.tenantId, DEFAULT_THRESHOLDS, future);
    expect(conditions(a)).toEqual(expect.arrayContaining(["OUTBOX_LAG", "RECONCILIATION_LAG", "STALLED_SUBMITTED"]));

    await mine(w2.stack);
    expect((await reconcileIntent(reconcilerDeps(w2), w2.tenantId, intent.intentId)).to).toBe("CONFIRMED");
    a = await evaluateAlerts(w2.db.pool, w2.tenantId, DEFAULT_THRESHOLDS, undefined, { exposureWarnRatio: 0.005 });
    expect(conditions(a)).not.toContain("RECONCILIATION_LAG");
    expect(conditions(a)).not.toContain("EXPOSURE_NEAR_CAP"); // CONFIRMED is no longer open exposure
  });
});
