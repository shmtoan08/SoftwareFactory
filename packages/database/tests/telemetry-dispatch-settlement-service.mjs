import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PostgresDispatchSettlement, buildPostgresPoolConfigFromEnv } from "../src/index.ts";
import { DispatchSettlementVerifier } from "../../adapter-sdk/src/dispatch-settlement-verifier.ts";

const projectId = "10000000-0000-0000-0000-000000000291";
const reservationId = "70000000-0000-0000-0000-000000000295";
const attemptId = "80000000-0000-0000-0000-000000000295";
const callId = "a0000000-0000-0000-0000-000000000295";
const source = process.env.PGDATABASE;
assert(source, "PGDATABASE must identify the migrated test database");
const database = `sf_dispatch_settlement_${randomBytes(8).toString("hex")}`;
const password = randomBytes(24).toString("hex");
const args = ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-d", database];
function fixture(name, ...options) {
  execFileSync("psql", [...args, ...options, "-f", fileURLToPath(new URL(name, import.meta.url))], {
    timeout: 15000,
  });
}
let created = false;
let seeded = false;
try {
  execFileSync("createdb", ["--maintenance-db", source, "--template", source, database], { timeout: 15000 });
  created = true;
  fixture("./telemetry-dispatch-recovery.sql", "-v", "dispatch_concurrency_seed=1");
  seeded = true;
  fixture("./telemetry-dispatch-settlement.sql");
  fixture("./telemetry-dispatch-settlement.sql", "-v", "dispatch_service_fixture=1");
  execFileSync("psql", args, {
    input: `ALTER ROLE sf_dispatch_writer_fixture PASSWORD '${password}';`,
    timeout: 10000,
  });
  const store = new PostgresDispatchSettlement({
    ...buildPostgresPoolConfigFromEnv(process.env),
    database, user: "sf_dispatch_writer_fixture", password,
  });
  const identity = { projectId, reservationId, attemptId, callId };
  const evidence = await store.readEvidence(identity);
  assert.equal(evidence.key_version, "invocation-1");
  const secondAttempt = "80000000-0000-0000-0000-000000000296";
  const secondReservation = "70000000-0000-0000-0000-000000000296";
  await assert.rejects(store.readEvidence({ ...identity, attemptId: secondAttempt }), /DISPATCH_SETTLEMENT_PENDING/);

  function outcomeCounts() {
    return execFileSync("psql", args, {
      input: "SELECT (SELECT count(*) FROM telemetry.dispatch_verifications), (SELECT count(*) FROM telemetry.dispatch_events WHERE kind='TERMINAL' AND sequence=3 AND attempt_id IN ('80000000-0000-0000-0000-000000000295','80000000-0000-0000-0000-000000000296'));",
      encoding: "utf8", timeout: 10000,
    }).trim();
  }
  for (const [environment, key] of [["wrong", Buffer.alloc(32, 7)], ["fixture", Buffer.alloc(32, 8)], ["fixture", undefined]]) {
    const verifier = new DispatchSettlementVerifier(store, { environment, resolve: async () => key });
    await assert.rejects(verifier.verify(identity), /DISPATCH_SETTLEMENT_PENDING/);
  }
  await assert.rejects(store.settle(reservationId, attemptId), /DISPATCH_SETTLEMENT_PENDING/);
  assert.equal(outcomeCounts(), "0|0");
  await new DispatchSettlementVerifier(store, {
    environment: "fixture", resolve: async () => Buffer.alloc(32, 7),
  }).verify(identity);
  // Commit a takeover before settlement. Prepare's original identity is
  // immutable and TERMINAL must remain on that attempt after the lease moves.
  execFileSync("psql", args, {
    input: `BEGIN;
    UPDATE public.task_leases SET status='REVOKED',revoked_at=clock_timestamp()
      WHERE lease_id='40000000-0000-0000-0000-000000000291';
    INSERT INTO public.task_leases(lease_id,project_id,task_id,attempt_no,lease_epoch,worker_id,task_execution_idempotency_key,expires_at,status)
    VALUES('40000000-0000-0000-0000-000000000299','${projectId}',
      '30000000-0000-0000-0000-000000000291',2,2,'fixture',repeat('e',64),clock_timestamp()+interval '1 hour','ACTIVE');
    UPDATE public.tasks SET active_lease_id='40000000-0000-0000-0000-000000000299',active_lease_epoch=2
      WHERE task_id='30000000-0000-0000-0000-000000000291';
    COMMIT;`, timeout: 10000,
  });
  assert.equal(await store.settle(reservationId, attemptId), callId);
  assert.equal(await store.settle(reservationId, attemptId), callId);
  await assert.rejects(store.settle(secondReservation, secondAttempt), /DISPATCH_SETTLEMENT_PENDING/);
  await assert.rejects(store.settle(secondReservation, attemptId), /DISPATCH_BINDING_CONFLICT/);
  assert.equal(outcomeCounts(), "1|1");
  const binding = execFileSync("psql", args, {
    input: `SELECT t.active_lease_epoch,d.lease_epoch,d.generation_ref,e.ledger_call_id
      FROM telemetry.dispatch_events e JOIN telemetry.dispatch_attempts d USING(project_id,attempt_id)
      JOIN public.tasks t USING(project_id,task_id)
      WHERE e.kind='TERMINAL' AND e.attempt_id='${attemptId}';`,
    encoding: "utf8", timeout: 10000,
  }).trim();
  assert.equal(binding, `2|1|1|${callId}`);
  console.log("PostgreSQL dispatch service: exact identity, HMAC rejection, certificate isolation and verified settlement/replay");
} finally {
  try {
    if (created) execFileSync("dropdb", ["--maintenance-db", source, "--force", database], { timeout: 15000 });
  } finally {
    if (seeded) execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-d", source], {
      input: "DROP ROLE sf_dispatch_writer_fixture, sf_dispatch_recovery_fixture;",
      timeout: 10000,
    });
  }
}
