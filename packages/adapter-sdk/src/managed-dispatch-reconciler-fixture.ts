import type { FixtureConversion, FixtureSessionAccounting } from "./managed-session-lifecycle-fixture.ts";

type SessionScope = Parameters<FixtureSessionAccounting["unresolved"]>[0];

type HoldEvidence =
  | { readonly reservationId: string; readonly status: "pending" | "converted"; readonly callId: string }
  | { readonly reservationId: string; readonly status: "orphan_hold" };

type ReservationOutcome =
  | { readonly reservationId: string; readonly status: "converted" | "orphan_hold" }
  | {
      readonly reservationId: string;
      readonly status: "unresolved";
      readonly lastAttempt?: Extract<FixtureConversion, { status: "incomplete" }>;
    };

interface ReconcilerOptions {
  readonly enabled?: boolean;
  readonly maxAttempts: number;
  readonly deadline: (phase: "scan" | "conversion") => number;
  readonly accounting: {
    /** Read one committed DB snapshot of linked reservations and unreleased holds. */
    scan(session: SessionScope, deadlineAt: number): Promise<{
      readonly holds: readonly HoldEvidence[];
      readonly completionPassed: boolean;
    }>;
    /** E2-2 exact-link conversion, acknowledged only after the host transaction settles. */
    convert: FixtureSessionAccounting["convert"];
  };
}

type Reconciliation =
  | { readonly status: "disabled" }
  | {
      readonly status: "checked";
      readonly outcomes: readonly ReservationOutcome[];
      readonly eligibleToClose: boolean;
    };

/** Fixture only. The caller selects a session, and the store supplies all work identities. */
export function composeManagedDispatchReconcilerFixture(fixture?: ReconcilerOptions) {
  if (fixture?.enabled === true && (!Number.isSafeInteger(fixture.maxAttempts) || fixture.maxAttempts < 1)) {
    throw new RangeError("Fixture reconciliation requires a positive retry limit");
  }

  return {
    async reconcile(session: SessionScope): Promise<Reconciliation> {
      if (fixture?.enabled !== true) return { status: "disabled" };
      const scope = { projectId: session.projectId, costSessionId: session.costSessionId };
      function deadline(phase: "scan" | "conversion") {
        const value = fixture!.deadline(phase);
        if (!Number.isSafeInteger(value) || value <= Date.now()) {
          throw new RangeError("Fixture transaction requires a future deadline");
        }
        return value;
      }

      const initial = await fixture.accounting.scan(scope, deadline("scan"));
      const exhausted = new Map<string, Extract<FixtureConversion, { status: "incomplete" }>>();
      for (const hold of initial.holds) {
        if (hold.status !== "pending") continue;
        for (let attempt = 0; attempt < fixture.maxAttempts; attempt++) {
          const result = await fixture.accounting.convert(scope, hold.callId, deadline("conversion"));
          if (result.status === "converted") break;
          if (attempt + 1 === fixture.maxAttempts) exhausted.set(hold.reservationId, result);
        }
      }

      const current = await fixture.accounting.scan(scope, deadline("scan"));
      const outcomes: ReservationOutcome[] = [];
      for (const hold of current.holds) {
        if (hold.status !== "pending") {
          outcomes.push({ reservationId: hold.reservationId, status: hold.status });
          continue;
        }
        const lastAttempt = exhausted.get(hold.reservationId);
        outcomes.push({ reservationId: hold.reservationId, status: "unresolved", ...(lastAttempt && { lastAttempt }) });
      }
      return {
        status: "checked",
        outcomes,
        eligibleToClose: current.completionPassed && outcomes.every(hold => hold.status === "converted"),
      };
    },
  };
}
