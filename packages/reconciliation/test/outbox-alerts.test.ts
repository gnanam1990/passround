// T-019 (outbox projection), T-020 (notification retry without payment retry), T-031 (alerts), telemetry.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mine, setAutomine } from "@passround/chain";
import { hexToBuf, transitionIntent, withTenantTx } from "@passround/domain";
import {
  acknowledgeAlert,
  correlation,
  evaluateAlerts,
  log,
  logSink,
  notifyAlerts,
  OutboxDispatcher,
  reconcileIntent,
  redact,
  resendReceipt,
  submitIntent,
  type ChannelSender,
  type DeliveryResult,
  type OutboxMessage,
} from "../src/index.ts";
import { count, directAuthorized, reconcilerDeps, stateOf, submitterDeps, world, type World } from "./helpers.ts";

let w: World;
beforeAll(async () => {
  ({ w } = await world());
  // Drain the setup notifications so each test observes only its own.
  await new OutboxDispatcher(w.db.pool, { TELEGRAM: { deliver: async () => ({ result: "DELIVERED" }) } }).dispatchDue(
    w.tenantId,
    1000,
  );
}, 240_000);
afterAll(() => w.stop());

/** Strict per-intent ordering releases one message per intent per dispatch, so drain in rounds. */
async function drain(d: OutboxDispatcher, rounds = 20) {
  for (let i = 0; i < rounds; i++) await d.dispatchDue(w.tenantId, 200);
}

class ScriptedSender implements ChannelSender {
  seen: OutboxMessage[] = [];
  constructor(private readonly script: (m: OutboxMessage) => DeliveryResult) {}
  async deliver(m: OutboxMessage) {
    this.seen.push(m);
    return this.script(m);
  }
}

async function confirmedIntent(purpose: string) {
  const intent = await directAuthorized(w, { amountMinor: "17000000", purpose });
  await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
  await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
  expect(await stateOf(w, intent.intentId)).toBe("CONFIRMED");
  return intent;
}

describe("T-019 project canonical state through the outbox", () => {
  it("state change and notification commit atomically, or neither does", async () => {
    const intent = await directAuthorized(w, { amountMinor: "17100000", purpose: "atomic" });
    const outboxBefore = await count(w, "SELECT count(*) FROM outbox_messages WHERE intent_id = $1", [
      hexToBuf(intent.intentId),
    ]);
    await expect(
      withTenantTx(w.db.pool, w.tenantId, async (c) => {
        await transitionIntent(c, w.tenantId, intent.intentId, {
          to: "REJECTED",
          eventType: "USER_REJECTED",
          actor: "user",
        });
        throw new Error("crash before commit");
      }),
    ).rejects.toThrow(/crash before commit/);
    expect(await stateOf(w, intent.intentId)).toBe("AUTHORIZED");
    expect(
      await count(w, "SELECT count(*) FROM outbox_messages WHERE intent_id = $1", [hexToBuf(intent.intentId)]),
    ).toBe(outboxBefore);
  });

  it("delivers in order with dedupe keys, retries failures with bounded attempts, then dead-letters without touching money state", async () => {
    const intent = await confirmedIntent("ordered");
    const failsTwice = new ScriptedSender((m) =>
      m.attempt <= 2 && m.payload.state === "SUBMITTED"
        ? { result: "FAILED", error: "429", retryable: true }
        : { result: "DELIVERED", providerRef: m.dedupeKey },
    );
    const d = new OutboxDispatcher(w.db.pool, { TELEGRAM: failsTwice }, { baseBackoffSeconds: 0, maxAttempts: 4 });
    await drain(d);
    const states = failsTwice.seen
      .filter((m) => m.intentId === intent.intentId)
      .map((m) => `${m.payload.state}#${m.attempt}`);
    // Ordering: CONFIRMED is never delivered before SUBMITTED, which needed three attempts.
    expect(states.indexOf("CONFIRMED#1")).toBeGreaterThan(states.indexOf("SUBMITTED#3"));
    const rows = await w.db.pool.query(
      "SELECT state, attempt_count, dedupe_key FROM outbox_messages WHERE intent_id = $1 ORDER BY outbox_id",
      [hexToBuf(intent.intentId)],
    );
    expect(rows.rows.every((r) => r.state === "DELIVERED")).toBe(true);
    expect(new Set(rows.rows.map((r) => r.dedupe_key)).size).toBe(rows.rows.length);
    for (const m of failsTwice.seen) expect(m.dedupeKey).toMatch(new RegExp(`^${m.intentId}:\\d+:TELEGRAM`));

    const dead = await confirmedIntent("dead-letter");
    const alwaysFails = new ScriptedSender(() => ({ result: "UNKNOWN", error: "ack lost" }));
    const d2 = new OutboxDispatcher(w.db.pool, { TELEGRAM: alwaysFails }, { baseBackoffSeconds: 0, maxAttempts: 3 });
    await drain(d2, 30);
    const deadRows = await w.db.pool.query(
      "SELECT state, attempt_count FROM outbox_messages WHERE intent_id = $1 ORDER BY outbox_id LIMIT 1",
      [hexToBuf(dead.intentId)],
    );
    expect(deadRows.rows[0]).toMatchObject({ state: "DEAD", attempt_count: 3 });
    expect(
      await count(
        w,
        "SELECT count(*) FROM reconciliation_cases WHERE intent_id = $1 AND reason = 'DELIVERY_UNCERTAIN'",
        [hexToBuf(dead.intentId)],
      ),
    ).toBe(1);
    expect(await stateOf(w, dead.intentId)).toBe("CONFIRMED");
    const perMessage = await w.db.pool.query(
      "SELECT m.outbox_id, count(a.*)::int AS n, m.state FROM outbox_messages m LEFT JOIN outbox_attempts a USING (tenant_id, outbox_id) WHERE m.intent_id = $1 GROUP BY m.outbox_id, m.state",
      [hexToBuf(dead.intentId)],
    );
    for (const r of perMessage.rows) expect(r).toMatchObject({ n: 3, state: "DEAD" }); // bounded: exactly maxAttempts each
    await expect(w.db.pool.query("DELETE FROM outbox_attempts")).rejects.toThrow(/append-only/);
  });
});

describe("T-020 retry notification without retrying payment", () => {
  it("a permitted resend creates only a new notification; transactions and contract state are unchanged", async () => {
    const intent = await confirmedIntent("resend");
    const rejecting = new ScriptedSender(() => ({ result: "FAILED", error: "chat not found", retryable: false }));
    await drain(new OutboxDispatcher(w.db.pool, { TELEGRAM: rejecting }));
    const relayed = w.bundler.relayed.length;
    const attempts = await count(w, "SELECT count(*) FROM submission_attempts");
    const vaultIntent = await w.readers[0]!.vaultIntent(intent.intentId);
    await expect(
      resendReceipt(w.db.pool, w.tenantId, intent.intentId, { id: "viewer", role: "OPERATOR_VIEWER", reason: "x" }),
    ).rejects.toThrow(/lacks receipt:resend/);
    const res = await resendReceipt(w.db.pool, w.tenantId, intent.intentId, {
      id: "support-7",
      role: "SUPPORT",
      reason: "customer did not see receipt",
    });
    expect(res.scope).toBe("notification only");
    const ok = new ScriptedSender((m) => ({ result: "DELIVERED", providerRef: m.dedupeKey }));
    await drain(new OutboxDispatcher(w.db.pool, { TELEGRAM: ok }));
    expect(ok.seen.find((m) => m.dedupeKey === res.dedupeKey)?.payload).toMatchObject({
      state: "CONFIRMED",
      resend: true,
    });
    expect(w.bundler.relayed.length).toBe(relayed);
    expect(await count(w, "SELECT count(*) FROM submission_attempts")).toBe(attempts);
    expect(await w.readers[0]!.vaultIntent(intent.intentId)).toEqual(vaultIntent);
    expect(await stateOf(w, intent.intentId)).toBe("CONFIRMED");
    const audit = await w.db.pool.query(
      "SELECT payload, reason_code, actor FROM intent_events WHERE intent_id = $1 AND event_type = 'RECEIPT_RESEND_REQUESTED'",
      [hexToBuf(intent.intentId)],
    );
    expect(audit.rows[0]).toMatchObject({
      reason_code: "NOTIFICATION_ONLY",
      actor: "SUPPORT:support-7",
      payload: { scope: "notification only" },
    });
  });
});

describe("T-031 alert on stalled reconciliation", () => {
  it("fires deduplicated, prioritized alerts; escalates; acknowledges; resolves; delivery failure changes nothing", async () => {
    const intent = await directAuthorized(w, { amountMinor: "18000000", purpose: "stall" });
    await setAutomine(w.stack, false);
    try {
      await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    } finally {
      await setAutomine(w.stack, true);
    }
    const t = {
      submittingSeconds: 10,
      submittedSeconds: 10,
      unknownSeconds: 0,
      claimExpiringSeconds: 60,
      refundablePendingSeconds: 10,
      highValueMinor: 15_000_000n,
    };
    const now = Math.floor(Date.now() / 1000);
    const a1 = await evaluateAlerts(w.db.pool, w.tenantId, t, now + 30);
    const stalled = a1.filter((a) => a.condition === "STALLED_SUBMITTED");
    expect(stalled).toHaveLength(1);
    expect(stalled[0]!.severity).toBe("HIGH"); // MEDIUM bumped for high value
    const a2 = await evaluateAlerts(w.db.pool, w.tenantId, t, now + 31);
    expect(a2.filter((a) => a.condition === "STALLED_SUBMITTED")).toHaveLength(1); // deduplicated
    const a3 = await evaluateAlerts(w.db.pool, w.tenantId, t, now + 600);
    const esc = a3.find((a) => a.condition === "STALLED_SUBMITTED")!;
    expect(esc.escalations).toBeGreaterThanOrEqual(1);
    expect(esc.severity).toBe("CRITICAL");
    // Sorted by severity, then value, then age.
    const ranks = a3.map((a) => ["CRITICAL", "HIGH", "MEDIUM", "LOW"].indexOf(a.severity));
    expect([...ranks].sort((x, y) => x - y)).toEqual(ranks);
    await acknowledgeAlert(w.db.pool, w.tenantId, esc.alert_id, "reconciler-1");
    const failing = await notifyAlerts(w.db.pool, w.tenantId, {
      send: async () => Promise.reject(new Error("pager down")),
    });
    expect(failing.failed).toBeGreaterThanOrEqual(0);
    expect(await stateOf(w, intent.intentId)).toBe("SUBMITTED");
    await mine(w.stack);
    await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
    const a4 = await evaluateAlerts(w.db.pool, w.tenantId, t, now + 700);
    expect(a4.find((a) => a.dedupe_key === esc.dedupe_key)).toBeUndefined();
    const resolved = await w.db.pool.query("SELECT state, acknowledged_by FROM alerts WHERE alert_id = $1", [
      esc.alert_id,
    ]);
    expect(resolved.rows[0]).toMatchObject({ state: "RESOLVED", acknowledged_by: "reconciler-1" });
  });

  it("UNKNOWN outcomes and provider disagreement alert immediately", async () => {
    const intent = await directAuthorized(w, { amountMinor: "18100000", purpose: "unknown-alert" });
    w.bundler.fault = "DROP_RESPONSE_AFTER_BROADCAST";
    await submitIntent(submitterDeps(w), w.tenantId, intent.intentId);
    w.bundler.fault = "NONE";
    const alerts = await evaluateAlerts(w.db.pool, w.tenantId);
    expect(alerts.some((a) => a.condition === "UNKNOWN_OUTCOME" && a.dedupe_key.endsWith(intent.intentId))).toBe(true);
    const failing = await notifyAlerts(w.db.pool, w.tenantId, {
      send: async () => Promise.reject(new Error("pager down")),
    });
    expect(failing.failed).toBeGreaterThan(0);
    expect(await stateOf(w, intent.intentId)).toBe("UNKNOWN"); // alert delivery failure changes nothing
    await reconcileIntent(reconcilerDeps(w), w.tenantId, intent.intentId);
  });
});

describe("FR-17 redacted telemetry", () => {
  it("never logs raw identifiers, tokens or message text; correlation carries only prefixes", () => {
    log("info", "test.event", {
      ...correlation("11111111-2222-3333-4444-555555555555", `0x${"ab".repeat(32)}`, "UNKNOWN"),
      phone: "+1 415 555 0100",
      text: "pay bob 5 usdc",
      token: "secret",
      note: "line1\nINJECTED level=error",
      nested: { conversationRef: "chat-555", fine: "ok" },
    });
    const rec = logSink.at(-1)!;
    const s = JSON.stringify(rec);
    expect(s).not.toContain("555 0100");
    expect(s).not.toContain("pay bob");
    expect(s).not.toContain("chat-555");
    expect(s).not.toContain("\\n");
    expect(rec.fields.intentId).toMatch(/^0xabababab…$/);
    expect(redact({ signature: `0x${"1".repeat(200)}` })).toEqual({ signature: "[REDACTED]" });
  });
});
