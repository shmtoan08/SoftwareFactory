import { withDispatchSettlementTransaction, type PostgresPoolConfig } from "./postgres-pool.ts";

export interface DispatchSettlementIdentity {
  readonly projectId: string;
  readonly reservationId: string;
  readonly attemptId: string;
  readonly callId: string;
}

export interface DispatchVerificationEvidence extends Record<string, unknown> {
  readonly prompt_sha256: string;
  readonly key_version: string;
  readonly prompt_id: string;
  readonly prompt_version: string;
  readonly prompt_hmac_ref: string;
}

/** Uses an authenticated dispatch login. Production composition is deliberately external. */
export class PostgresDispatchSettlement {
  private readonly config: PostgresPoolConfig;

  constructor(config: PostgresPoolConfig) {
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
    if ((!loopback && config.sslMode !== "verify-full") ||
      config.allowInsecureRemoteDisableSsl || config.allowInsecureCleartextAuth) {
      throw new Error("DISPATCH_AUTHORITY_DENIED");
    }
    this.config = Object.freeze({ ...config });
  }

  readEvidence(identity: DispatchSettlementIdentity): Promise<DispatchVerificationEvidence> {
    const { projectId, reservationId, attemptId, callId } = identity;
    return withDispatchSettlementTransaction(this.config, new AbortController().signal, async query => {
      const result = await query<DispatchVerificationEvidence>(
        "SELECT * FROM telemetry.read_dispatch_verification_evidence($1::uuid,$2::uuid,$3::uuid,$4::uuid);",
        [projectId, reservationId, attemptId, callId],
      );
      if (result.rows.length !== 1) throw new Error("DISPATCH_SETTLEMENT_PENDING");
      return result.rows[0]!;
    });
  }

  recordVerification(identity: DispatchSettlementIdentity): Promise<void> {
    const { projectId, reservationId, attemptId, callId } = identity;
    return withDispatchSettlementTransaction(this.config, new AbortController().signal, async query => {
      await query("SELECT telemetry.record_dispatch_verification($1::uuid,$2::uuid,$3::uuid,$4::uuid);",
        [projectId, reservationId, attemptId, callId]);
    });
  }

  settle(reservationId: string, attemptId: string): Promise<string> {
    return withDispatchSettlementTransaction(this.config, new AbortController().signal, async query => {
      const result = await query<{ call_id: string }>(
        "SELECT telemetry.settle_dispatch_attempt($1::uuid,$2::uuid) AS call_id;", [reservationId, attemptId],
      );
      return result.rows[0]!.call_id;
    });
  }
}
