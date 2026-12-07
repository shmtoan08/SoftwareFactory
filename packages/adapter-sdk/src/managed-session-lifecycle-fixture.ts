import type { FinalizeModelCallInput, FinalizeModelCallResult } from "./cost-guard.ts";
import { composeManagedDispatchFixture, DispatchFixtureRejection, type ManagedDispatchFixtureOptions } from "./managed-dispatch-fixture.ts";
import { ManagedModelProviderExecutor, type ManagedPromptExecutionInput, type ManagedStructuredExecutionResult } from "./model-providers.ts";

type Session = Readonly<{ projectId: string; costSessionId: string }>;
export type FixtureConversion = { readonly status: "converted" } |
  { readonly status: "incomplete"; readonly reason: "deadline" };
type Incomplete = {
  readonly status: "incomplete";
  readonly reason: "deadline" | "unknown";
  readonly unresolved: readonly string[];
};

/** All operations are fixture-owned. Writes return only after transaction settlement. */
export interface FixtureSessionAccounting {
  finalize(ledger: FinalizeModelCallInput, deadlineAt: number): Promise<FinalizeModelCallResult>;
  /** Find the reservation by exact durable ledger link inside each transaction. */
  convert(session: Session, callId: string, deadlineAt: number): Promise<FixtureConversion>;
  unresolved(session: Session, deadlineAt: number): Promise<readonly string[]>;
  /** Check pending evidence and totals while holding the same session lock as Reserve. */
  close(session: Session, deadlineAt: number): Promise<boolean>;
}

interface LifecycleOptions extends ManagedDispatchFixtureOptions {
  readonly accounting: FixtureSessionAccounting;
  readonly maxAttempts: number;
  readonly deadline: (phase: "finalize" | "conversion" | "unresolved" | "close") => number;
}

class ConversionPending extends Error {}

type FixtureExecution<T> =
  | { readonly status: "legacy" | "converted"; readonly result: ManagedStructuredExecutionResult<T> }
  | Incomplete;

export function composeManagedSessionLifecycleFixture(
  executor: ManagedModelProviderExecutor,
  fixture?: LifecycleOptions
) {
  function deadline(phase: Parameters<LifecycleOptions["deadline"]>[0]) {
    const value = fixture!.deadline(phase);
    if (!Number.isSafeInteger(value) || value <= Date.now()) {
      throw new RangeError("Fixture transaction requires a future deadline");
    }
    return value;
  }

  if (fixture?.enabled === true && (!Number.isSafeInteger(fixture.maxAttempts) || fixture.maxAttempts < 1)) {
    throw new RangeError("Fixture conversion requires a positive retry limit");
  }

  return {
    async executeStructuredPrompt<T>(input: ManagedPromptExecutionInput): Promise<FixtureExecution<T>> {
      if (fixture?.enabled !== true) {
        return { status: "legacy", result: await executor.executeStructuredPrompt<T>(input) };
      }
      const session = { projectId: input.projectId, costSessionId: input.costSessionId };
      // A separate recorder receives the reservation identity from E2-1's per-call closure.
      const managed = new ManagedModelProviderExecutor({
        client: executor.client,
        promptRegistry: executor.promptRegistry,
        defaultMaxTokens: executor.defaultMaxTokens,
        defaultTemperature: executor.defaultTemperature,
        pricingOverrides: executor.pricingOverrides,
        costGuard: {
          preflightCheckCostSession: request => executor.costGuard.preflightCheckCostSession(request),
          async finalizeModelCallLedger(ledger) {
            const finalized = await fixture.accounting.finalize(ledger, deadline("finalize"));
            for (let attempt = 0; attempt < fixture.maxAttempts; attempt++) {
              const result = await fixture.accounting.convert(session, finalized.ledger.call_id, deadline("conversion"));
              if (result.status === "converted") return finalized;
            }
            throw new ConversionPending();
          },
        },
      });

      try {
        return { status: "converted", result: await composeManagedDispatchFixture(managed, fixture)
          .executeStructuredPrompt<T>(input) };
      } catch (error) {
        const reason = error instanceof ConversionPending ? "deadline"
          : error instanceof DispatchFixtureRejection && error.code === "DISPATCH_OUTCOME_UNKNOWN" ? "unknown"
          : undefined;
        if (!reason) throw error;
        return { status: "incomplete", reason, unresolved: await fixture.accounting.unresolved(session, deadline("unresolved")) };
      }
    },
    close(session: Session): Promise<boolean> {
      if (fixture?.enabled !== true) throw new Error("Fixture lifecycle is disabled");
      return fixture.accounting.close(session, deadline("close"));
    },
  };
}
