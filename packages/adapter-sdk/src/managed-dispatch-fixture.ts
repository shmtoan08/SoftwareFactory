import { randomUUID } from "node:crypto";
import type { DispatchReservationIdentity } from "@software-factory/shared-types";
import type { CostPreflightCheckInput } from "./cost-guard.ts";
import {
  LiveModelProviderClient,
  ManagedModelProviderExecutor,
  ModelProviderHttpError,
  type ManagedPromptExecutionInput,
  type ModelCompletionRequest,
  type ModelCompletionResponse,
} from "./model-providers.ts";

export interface DispatchFixtureAttempt extends DispatchReservationIdentity {
  readonly invocationId: string;
  readonly request: Readonly<CostPreflightCheckInput>;
}

interface AdmittedReservation extends DispatchReservationIdentity {
  readonly expiresAt: string;
}

/** Trusted, fixture-only authority. Resolve writes only after commit is acknowledged. */
export interface DispatchFixtureAuthority {
  reserve(attempt: DispatchFixtureAttempt): Promise<AdmittedReservation | { readonly blockedLedgerId: string }>;
  prepare(attempt: DispatchFixtureAttempt): Promise<string>;
  start(attempt: DispatchFixtureAttempt): Promise<"recorded" | "duplicate">;
}

export type DispatchFixtureReply =
  | { readonly kind: "completed"; readonly response: ModelCompletionResponse }
  /** A definitive fixture failure. Ambiguous transport failures use unknown. */
  | { readonly kind: "failed"; readonly error: ModelProviderHttpError }
  | { readonly kind: "unknown" };

export interface ManagedDispatchFixtureOptions {
  readonly enabled: boolean;
  readonly authority: DispatchFixtureAuthority;
  readonly complete: (request: ModelCompletionRequest) => Promise<DispatchFixtureReply>;
}

export class DispatchFixtureRejection extends Error {
  readonly code: "DISPATCH_RESERVATION_INVALID" | "DISPATCH_FENCE_REJECTED" | "DISPATCH_OUTCOME_UNKNOWN";
  readonly blockedLedgerId?: string;

  constructor(code: DispatchFixtureRejection["code"], blockedLedgerId?: string) {
    super(code);
    this.code = code;
    this.blockedLedgerId = blockedLedgerId;
  }
}

/** Internal in-process permit. It is issued only for a newly committed start. */
export class DispatchSendPermit {
  readonly #attemptId: string;
  readonly #expiresAt: number;
  #used = false;

  constructor(attemptId: string, expiresAt: number) {
    this.#attemptId = attemptId;
    this.#expiresAt = expiresAt;
  }

  async send<T>(attemptId: string, transport: () => Promise<T>): Promise<T> {
    if (this.#used || attemptId !== this.#attemptId ||
      !Number.isFinite(this.#expiresAt) || Date.now() >= this.#expiresAt) {
      throw new DispatchFixtureRejection("DISPATCH_FENCE_REJECTED");
    }
    this.#used = true;
    return transport();
  }
}

class FixtureProvider extends LiveModelProviderClient {
  readonly #send: (request: ModelCompletionRequest) => Promise<ModelCompletionResponse>;

  constructor(source: LiveModelProviderClient, send: FixtureProvider["complete"]) {
    super({ provider: source.config.provider, model: source.config.model, apiKey: "provider-fixture" }, {});
    this.#send = send;
  }

  override complete(request: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    return this.#send(request);
  }
}

type ManagedExecution = Pick<ManagedModelProviderExecutor, "executeStructuredPrompt">;

/** Fixture composition only. The original executor and guard remain untouched. */
export function composeManagedDispatchFixture(
  executor: ManagedModelProviderExecutor,
  fixture?: ManagedDispatchFixtureOptions
): ManagedExecution {
  if (fixture?.enabled !== true) return executor;

  return {
    executeStructuredPrompt<T>(input: ManagedPromptExecutionInput) {
      let attempt: DispatchFixtureAttempt | undefined;
      let permit: DispatchSendPermit | undefined;
      let transportRejection: DispatchFixtureRejection | undefined;

      const managed = new ManagedModelProviderExecutor({
        client: new FixtureProvider(executor.client, async request => {
          if (!attempt || !permit) {
            transportRejection = new DispatchFixtureRejection("DISPATCH_FENCE_REJECTED");
            throw transportRejection;
          }
          const reply = await permit.send(attempt.attempt_id, async () => {
            try {
              return await fixture.complete(request);
            } catch {
              return { kind: "unknown" } as const;
            }
          }).catch((error: DispatchFixtureRejection) => {
            transportRejection = error;
            throw error;
          });
          if (reply?.kind === "completed") return reply.response;
          if (reply?.kind === "failed" && reply.error instanceof ModelProviderHttpError) throw reply.error;
          transportRejection = new DispatchFixtureRejection("DISPATCH_OUTCOME_UNKNOWN");
          throw transportRejection;
        }),
        promptRegistry: executor.promptRegistry,
        defaultMaxTokens: executor.defaultMaxTokens,
        defaultTemperature: executor.defaultTemperature,
        pricingOverrides: executor.pricingOverrides,
        costGuard: {
          async preflightCheckCostSession(request) {
            const preflight = await executor.costGuard.preflightCheckCostSession(request);
            if (!preflight.allowed) return preflight;

            const binding: DispatchFixtureAttempt = Object.freeze({
              reservation_id: randomUUID(),
              attempt_id: randomUUID(),
              invocationId: randomUUID(),
              request: Object.freeze({ ...request }),
            });
            const reservation = await fixture.authority.reserve(binding);
            if ("blockedLedgerId" in reservation) {
              throw new DispatchFixtureRejection("DISPATCH_RESERVATION_INVALID", reservation.blockedLedgerId);
            }
            if (reservation.attempt_id !== binding.attempt_id || reservation.reservation_id !== binding.reservation_id) {
              throw new DispatchFixtureRejection("DISPATCH_RESERVATION_INVALID");
            }
            if (await fixture.authority.prepare(binding) !== binding.attempt_id ||
              await fixture.authority.start(binding) !== "recorded") {
              throw new DispatchFixtureRejection("DISPATCH_FENCE_REJECTED");
            }

            attempt = binding;
            permit = new DispatchSendPermit(binding.attempt_id, Date.parse(reservation.expiresAt));
            return preflight;
          },
          finalizeModelCallLedger(ledger) {
            if (transportRejection) throw transportRejection;
            if (!attempt) throw new DispatchFixtureRejection("DISPATCH_FENCE_REJECTED");
            return executor.costGuard.finalizeModelCallLedger({
              ...ledger,
              reservation_identity: { reservation_id: attempt.reservation_id, attempt_id: attempt.attempt_id },
            });
          },
        },
      });
      return managed.executeStructuredPrompt<T>(input);
    },
  };
}
