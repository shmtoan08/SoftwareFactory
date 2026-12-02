import { verifyProtectedTemplateHmac } from "./protected-template-hmac.ts";

export interface DispatchVerificationIdentity {
  readonly projectId: string;
  readonly reservationId: string;
  readonly attemptId: string;
  readonly callId: string;
}

export interface DispatchVerificationEvidence {
  readonly prompt_sha256: string;
  readonly key_version: string;
  readonly prompt_id: string;
  readonly prompt_version: string;
  readonly prompt_hmac_ref: string;
}

export interface DispatchVerificationStore {
  readEvidence(identity: DispatchVerificationIdentity): Promise<DispatchVerificationEvidence>;
  recordVerification(identity: DispatchVerificationIdentity): Promise<void>;
}

export interface DispatchVerificationKeys {
  readonly environment: string;
  readonly resolve: (projectId: string, version: string) => Promise<Uint8Array | undefined>;
}

/** Trusted service code. Neither the key nor the evidence is sent back to the store. */
export class DispatchSettlementVerifier {
  private readonly store: DispatchVerificationStore;
  private readonly keys: DispatchVerificationKeys;

  constructor(store: DispatchVerificationStore, keys: DispatchVerificationKeys) {
    this.store = store;
    this.keys = keys;
  }

  async verify(identity: DispatchVerificationIdentity): Promise<void> {
    const evidence = await this.store.readEvidence(identity);
    const key = await this.keys.resolve(identity.projectId, evidence.key_version);
    if (!key || !verifyProtectedTemplateHmac({
      environment: this.keys.environment,
      projectId: identity.projectId,
      keyVersion: evidence.key_version,
      promptId: evidence.prompt_id,
      promptVersion: evidence.prompt_version,
      promptSha256: evidence.prompt_sha256,
    }, evidence.prompt_hmac_ref, key)) {
      throw new Error("DISPATCH_SETTLEMENT_PENDING");
    }

    await this.store.recordVerification(identity);
  }
}
