import assert from "node:assert/strict";
import { PostgresDispatchSettlement, buildPostgresPoolConfigFromEnv } from "../src/index.ts";
import { DispatchSettlementVerifier } from "../../adapter-sdk/src/dispatch-settlement-verifier.ts";

const projectId = "10000000-0000-0000-0000-000000000291";
const reservationId = "70000000-0000-0000-0000-000000000295";
const attemptId = "80000000-0000-0000-0000-000000000295";
const callId = "a0000000-0000-0000-0000-000000000295";
const store = new PostgresDispatchSettlement({
  ...buildPostgresPoolConfigFromEnv(process.env),
  user: "sf_dispatch_writer_fixture",
});
const identity = { projectId, reservationId, attemptId, callId };
const evidence = await store.readEvidence(identity);
assert.equal(evidence.key_version, "invocation-1");
for (const [environment, key] of [["wrong", Buffer.alloc(32, 7)], ["fixture", Buffer.alloc(32, 8)], ["fixture", undefined]]) {
  const verifier = new DispatchSettlementVerifier(store, { environment, resolve: async () => key });
  await assert.rejects(verifier.verify(identity), /DISPATCH_SETTLEMENT_PENDING/);
}
await assert.rejects(store.settle(reservationId, attemptId), /DISPATCH_SETTLEMENT_PENDING/);
await new DispatchSettlementVerifier(store, {
  environment: "fixture", resolve: async () => Buffer.alloc(32, 7),
}).verify(identity);
assert.equal(await store.settle(reservationId, attemptId), callId);
assert.equal(await store.settle(reservationId, attemptId), callId);
console.log("PostgreSQL dispatch service: HMAC rejection and verified settlement/replay");
