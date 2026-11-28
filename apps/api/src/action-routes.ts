// Participant-authorized post-funding actions (API-CONTRACTS.md "Claims and refunds", "Consented
// cancellation"). Claim is authorized only by the stored recipient's passkey account, refund and
// cancellation submit only by the stored sender's; consent only by the stored recipient wallet. Each
// signed envelope is persisted before relay and reconciled from chain evidence. No operator path exists.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Hex } from "viem";
import { assertionFromBrowser, encodeAssertion, type PackedUserOperation } from "@passround/chain";
import { connectedRecipient, TenantKeys, withTenantTx, type IntentRecord } from "@passround/domain";
import {
  authorizeAction,
  getActions,
  prepareAction,
  prepareCancellationConsent,
  submitAction,
  submitCancellationConsent,
  type ActionType,
} from "@passround/reconciliation";
import type { ControlPlane } from "./controlplane.ts";

export interface ActionRouteHelpers {
  principal(req: FastifyRequest): Promise<{ tenantId: string }>;
  /** Resolves the intent only if the principal is its stored sender. */
  asSender(req: FastifyRequest, intentId: string): Promise<{ tenantId: string; intent: IntentRecord }>;
  /** Resolves the intent only if the principal proves the stored recipient alias. */
  asRecipient(req: FastifyRequest, intentId: string): Promise<{ tenantId: string; intent: IntentRecord }>;
  requireIdempotencyKey(req: FastifyRequest): void;
  fail(reply: FastifyReply, requestId: string, e: unknown): unknown;
}

type Browser = { authenticatorData: string; clientDataJSON: string; signature: string };
const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

function signedOp(u: Record<string, string> | undefined, assertion: Browser | undefined): PackedUserOperation {
  if (!u || !assertion)
    throw Object.assign(new Error("envelope and assertion required"), { status: 400, expose: true });
  return {
    sender: u.sender as Hex,
    nonce: BigInt(u.nonce!),
    initCode: u.initCode as Hex,
    callData: u.callData as Hex,
    accountGasLimits: u.accountGasLimits as Hex,
    preVerificationGas: BigInt(u.preVerificationGas!),
    gasFees: u.gasFees as Hex,
    paymasterAndData: u.paymasterAndData as Hex,
    signature: encodeAssertion(assertionFromBrowser(assertion)),
  };
}

export function registerActionRoutes(app: FastifyInstance, cp: ControlPlane, h: ActionRouteHelpers): void {
  const deps = cp.actions;
  const plans: { path: string; type: ActionType; actor: "asSender" | "asRecipient" }[] = [
    { path: "claims", type: "CLAIM", actor: "asRecipient" },
    { path: "refunds", type: "REFUND", actor: "asSender" },
    // DR-0003: only the stored sender releases a reservation, to the wallet shown in prepare.
    { path: "releases", type: "RELEASE", actor: "asSender" },
  ];

  async function latest(tenantId: string, intentId: Hex, type: ActionType) {
    const all = await getActions(deps, tenantId, intentId);
    return all.filter((a) => a.type === type).at(-1) ?? null;
  }

  for (const p of plans) {
    app.get<{ Params: { intentId: string } }>(`/v1/${p.path}/:intentId/prepare`, async (req, reply) => {
      try {
        const { tenantId, intent } = await h[p.actor](req, req.params.intentId);
        const prep = await prepareAction(deps, tenantId, intent.intentId, p.type);
        // DR-0032: the sender sees who connected (the app, the name they paid, when) before releasing to the wallet.
        const recipient =
          p.type === "RELEASE"
            ? await withTenantTx(cp.pool, tenantId, (c) =>
                connectedRecipient(c, new TenantKeys(cp.material, tenantId), intent.recipientMappingId),
              )
            : undefined;
        return json({
          requestId: req.id,
          ...prep,
          ...(recipient ? { connectedRecipient: recipient } : {}),
          evidenceLevel: "NOT_SETTLED",
        });
      } catch (e) {
        return h.fail(reply, req.id, e);
      }
    });
    app.post<{
      Params: { intentId: string };
      Body: { unsignedUserOperation?: Record<string, string>; assertion?: Browser; trust?: boolean };
    }>(`/v1/${p.path}/:intentId/authorize`, async (req, reply) => {
      try {
        h.requireIdempotencyKey(req);
        const { tenantId, intent } = await h[p.actor](req, req.params.intentId);
        const a = await authorizeAction(
          deps,
          tenantId,
          intent.intentId,
          p.type,
          signedOp(req.body?.unsignedUserOperation, req.body?.assertion),
          { trust: p.type === "RELEASE" && req.body?.trust === true },
        );
        return json({
          requestId: req.id,
          actionId: a.actionId,
          actionDigest: a.actionDigest,
          actionStatus: a.state,
          duplicate: !!a.duplicate,
        });
      } catch (e) {
        return h.fail(reply, req.id, e);
      }
    });
    app.post<{ Params: { intentId: string } }>(`/v1/${p.path}/:intentId/submit`, async (req, reply) => {
      try {
        h.requireIdempotencyKey(req);
        const { tenantId, intent } = await h[p.actor](req, req.params.intentId);
        const a = await latest(tenantId, intent.intentId, p.type);
        if (!a)
          return reply.code(409).send({ requestId: req.id, code: "APPROVAL_REQUIRED", message: "authorize first" });
        const r = await submitAction(deps, tenantId, a.actionId);
        return reply
          .code(202)
          .send(json({ requestId: req.id, actionId: r.actionId, actionStatus: r.state, evidenceLevel: "NOT_SETTLED" }));
      } catch (e) {
        return h.fail(reply, req.id, e);
      }
    });
  }

  // ------------------------------------------------------------ consented cancellation
  app.get<{ Params: { intentId: string }; Querystring: { consentExpiry?: string } }>(
    "/v1/cancellations/:intentId/prepare",
    async (req, reply) => {
      try {
        const { tenantId, intent } = await h.asRecipient(req, req.params.intentId);
        const ce = BigInt(req.query.consentExpiry ?? "0");
        const c = await prepareCancellationConsent(deps, tenantId, intent.intentId, ce);
        return json({ requestId: req.id, ...c, consentExpiry: ce });
      } catch (e) {
        return h.fail(reply, req.id, e);
      }
    },
  );

  app.post<{ Params: { intentId: string }; Body: { consentExpiry?: string; assertion?: Browser } }>(
    "/v1/cancellations/:intentId/consent",
    async (req, reply) => {
      try {
        h.requireIdempotencyKey(req);
        const { tenantId, intent } = await h.asRecipient(req, req.params.intentId);
        if (!req.body?.assertion) throw Object.assign(new Error("assertion required"), { status: 400, expose: true });
        const ce = BigInt(req.body.consentExpiry ?? "0");
        await submitCancellationConsent(
          deps,
          tenantId,
          intent.intentId,
          ce,
          encodeAssertion(assertionFromBrowser(req.body.assertion)),
        );
        // The sender separately reviews and signs this exact cancelByConsent plan.
        const plan = await prepareAction(deps, tenantId, intent.intentId, "CANCEL");
        return json({ requestId: req.id, consentStored: true, senderPlan: plan });
      } catch (e) {
        return h.fail(reply, req.id, e);
      }
    },
  );

  app.get<{ Params: { intentId: string } }>("/v1/cancellations/:intentId/plan", async (req, reply) => {
    try {
      const { tenantId, intent } = await h.asSender(req, req.params.intentId);
      return json({ requestId: req.id, ...(await prepareAction(deps, tenantId, intent.intentId, "CANCEL")) });
    } catch (e) {
      return h.fail(reply, req.id, e);
    }
  });

  app.post<{
    Params: { intentId: string };
    Body: { unsignedUserOperation?: Record<string, string>; assertion?: Browser };
  }>("/v1/cancellations/:intentId/submit", async (req, reply) => {
    try {
      h.requireIdempotencyKey(req);
      const { tenantId, intent } = await h.asSender(req, req.params.intentId);
      const a = await authorizeAction(
        deps,
        tenantId,
        intent.intentId,
        "CANCEL",
        signedOp(req.body?.unsignedUserOperation, req.body?.assertion),
      );
      const r = a.state === "AUTHORIZED" ? await submitAction(deps, tenantId, a.actionId) : a;
      return reply
        .code(202)
        .send(json({ requestId: req.id, actionId: r.actionId, actionStatus: r.state, evidenceLevel: "NOT_SETTLED" }));
    } catch (e) {
      return h.fail(reply, req.id, e);
    }
  });
}
