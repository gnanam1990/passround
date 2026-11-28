// Offchain intent state machine (TDD.md section 6). Mirrors intent_state_transitions in SQL;
// a test asserts both tables are identical so neither can drift.
import { DomainError } from "./codes.ts";

export const INTENT_STATES = [
  "DRAFT",
  "APPROVAL_REQUIRED",
  "AUTHORIZED",
  "SUBMITTING",
  "SUBMITTED",
  "CONFIRMED",
  "CLAIMABLE",
  "CLAIMED",
  "RESERVED",
  "RELEASABLE",
  "REFUNDABLE",
  "REFUNDED",
  "CANCELLED",
  "REVERTED",
  "REJECTED",
  "FAILED",
  "UNKNOWN",
  "EXPIRED",
] as const;
export type IntentState = (typeof INTENT_STATES)[number];

export const TRANSITIONS: Readonly<Record<IntentState, readonly IntentState[]>> = {
  DRAFT: ["APPROVAL_REQUIRED", "REJECTED"],
  APPROVAL_REQUIRED: ["AUTHORIZED", "REJECTED", "EXPIRED"],
  AUTHORIZED: ["SUBMITTING", "REJECTED", "EXPIRED"],
  SUBMITTING: ["SUBMITTED", "FAILED", "UNKNOWN"],
  SUBMITTED: ["CONFIRMED", "CLAIMABLE", "RESERVED", "REVERTED", "UNKNOWN"],
  CONFIRMED: [],
  CLAIMABLE: ["CLAIMED", "CANCELLED", "REFUNDABLE"],
  CLAIMED: [],
  // Reserved payment (DR-0003): funded for an identity with no wallet; RELEASABLE once the recipient's
  // registry binding is confirmed; CONFIRMED only when the sender's release is proven onchain.
  RESERVED: ["RELEASABLE", "REFUNDABLE"],
  RELEASABLE: ["CONFIRMED", "REFUNDABLE"],
  REFUNDABLE: ["REFUNDED"],
  REFUNDED: [],
  CANCELLED: [],
  REVERTED: [],
  REJECTED: [],
  FAILED: [],
  // UNKNOWN resolves only to a state justified by later reconciliation evidence (INV-06).
  UNKNOWN: ["SUBMITTED", "CONFIRMED", "CLAIMABLE", "RESERVED", "REVERTED", "FAILED"],
  EXPIRED: [],
};

export const TERMINAL_STATES: ReadonlySet<IntentState> = new Set(
  INTENT_STATES.filter((s) => TRANSITIONS[s].length === 0),
);

/** States with no economic effect yet; a mapping change invalidates them (INV-11). */
export const UNEXECUTED_STATES: ReadonlySet<IntentState> = new Set(["DRAFT", "APPROVAL_REQUIRED", "AUTHORIZED"]);

/** States that block any new economic attempt for the same operation (INV-01, INV-06). */
export const ECONOMIC_LOCK_STATES: ReadonlySet<IntentState> = new Set(["SUBMITTING", "SUBMITTED", "UNKNOWN"]);

export function isIntentState(s: string): s is IntentState {
  return (INTENT_STATES as readonly string[]).includes(s);
}

export function assertTransition(from: IntentState, to: IntentState): void {
  if (!TRANSITIONS[from].includes(to)) {
    throw new DomainError("ILLEGAL_TRANSITION", `illegal intent transition ${from} -> ${to}`, { from, to });
  }
}
