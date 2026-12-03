import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildPostgresPoolConfigFromEnv, PostgresControlPlaneRepository, PostgresRuntimePool } from "../src/index.ts";
import { LiveModelProviderClient, ManagedModelProviderExecutor, ModelProviderHttpError, PromptRegistry } from "../../adapter-sdk/src/index.ts";
import { composeManagedDispatchFixture, DispatchSendPermit } from "../../adapter-sdk/src/managed-dispatch-fixture.ts";
import { deriveProtectedTemplateHmac } from "../../adapter-sdk/src/protected-template-hmac.ts";

const source = process.env.PGDATABASE;
assert(source);
const suffix = randomBytes(8).toString("hex");
const database = `sf_managed_dispatch_${suffix}`;
const guardRole = `sf_managed_guard_${suffix}`;
const args = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-d", database];
const sql = input => execFileSync("psql", args, { input, encoding: "utf8", timeout: 10000 }).trim();
const literal = value => "'" + String(value).replaceAll("'", "''") + "'";
const id = (kind, n) => `${kind}0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const projectId = id(1, 291), taskId = id(3, 291), leaseId = id(4, 291), lifecycleId = id(6, 291);
const writer = "SET SESSION AUTHORIZATION sf_dispatch_writer_fixture; SET ROLE telemetry_dispatch_writer;";
const guard = `SET SESSION AUTHORIZATION ${guardRole}; SET ROLE telemetry_cost_guard;`;
const callSql = (role, statement) => sql(`${role} BEGIN; ${statement}; COMMIT;`);
const model = "claude-sonnet-4-20250514";
const request = n => ({ projectId, taskId, costSessionId: id(2, n), stage: "fixture", promptId: "prompt" });
const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
const response = { provider: "anthropic", model, endpoint: "fixture", contentText: "fixture result", requestSha256: "a".repeat(64), usage };
const hmacKey = Buffer.alloc(32, 7);

const reserveSql = (binding, tokens = binding.request.estimated_input_tokens) => {
  const r = binding.request;
  const values = [
    r.project_id, r.cost_session_id, binding.reservation_id, binding.attempt_id, binding.invocationId, 1,
    leaseId, 1, tokens, r.reserved_output_tokens, r.estimated_cost_micro_usd, r.stage, r.provider,
    r.model, r.prompt_id, r.prompt_version, r.prompt_sha256, r.request_sha256,
  ].map(literal).join(",");
  return `SELECT reservation_id,attempt_id,expires_at,blocked_call_id FROM telemetry.reserve_dispatch_cost(${values})`;
};
const prepareSql = ({ reservation_id, request: r }) => {
  const tag = deriveProtectedTemplateHmac({
    environment: "fixture", projectId: r.project_id, keyVersion: "1", promptId: r.prompt_id,
    promptVersion: r.prompt_version, promptSha256: r.prompt_sha256,
  }, hmacKey);
  return `SELECT telemetry.prepare_dispatch_attempt(${[
    r.project_id, reservation_id, lifecycleId, taskId, leaseId, 1, r.provider, r.model,
    r.prompt_id, r.prompt_version, tag, "1",
  ].map(literal).join(",")})`;
};
const startSql = ({ attempt_id }) =>
  `SELECT telemetry.start_dispatch_attempt('${projectId}','${attempt_id}','${leaseId}',1)`;
const holdCount = n => sql(`SELECT count(*) FROM telemetry.dispatch_reservations WHERE cost_session_id='${id(2, n)}'`);
const started = attempt => sql(`SELECT count(*) FROM telemetry.dispatch_events WHERE attempt_id='${attempt.attempt_id}' AND kind='DISPATCH_STARTED'`);
const linked = attempt => sql(`SELECT a.call_id||'|'||l.status||'|'||l.actual_total_tokens
 FROM telemetry.accounting_links a JOIN public.model_call_ledgers l USING(project_id,call_id)
 WHERE a.reservation_id='${attempt.reservation_id}' AND a.attempt_id='${attempt.attempt_id}'`);
const pauseSnapshot = () => sql(`SELECT
 (SELECT count(*) FROM public.budget_pause_events WHERE project_id='${projectId}'),
 (SELECT row_to_json(p) FROM public.projects p WHERE project_id='${projectId}'),
 (SELECT row_to_json(t) FROM public.tasks t WHERE task_id='${taskId}'),
 (SELECT count(*) FROM public.budget_denial_intents WHERE project_id='${projectId}')`);

let created = false;
let seeded = false;
let pool;
try {
  execFileSync("createdb", ["--maintenance-db", source, "--template", source, database], { timeout: 15000 });
  created = true;
  execFileSync("psql", [...args, "-v", "dispatch_concurrency_seed=1", "-f",
    fileURLToPath(new URL("./telemetry-dispatch-recovery.sql", import.meta.url))], { timeout: 15000 });
  seeded = true;
  sql(`CREATE ROLE ${guardRole} LOGIN NOINHERIT;
    GRANT telemetry_cost_guard TO ${guardRole};
    INSERT INTO telemetry.service_projects SELECT oid,rolname,'${projectId}','dispatch'
     FROM pg_roles WHERE rolname='${guardRole}';
    INSERT INTO public.model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,
      max_cost_micro_usd_per_request,session_token_budget,session_cost_budget_micro_usd)
    SELECT ('20000000-0000-0000-0000-000000000'||n)::uuid,'${projectId}','${taskId}',
      CASE WHEN n=301 THEN 1 ELSE 100 END,10000,1000,100000
    FROM generate_series(301,309) n;`);

  pool = new PostgresRuntimePool(buildPostgresPoolConfigFromEnv({ ...process.env, PGDATABASE: database }));
  const store = new PostgresControlPlaneRepository(pool);
  const promptRegistry = new PromptRegistry();
  promptRegistry.register({ promptId: "prompt", version: "1", description: "fixture",
    systemTemplate: "fixture system", userTemplate: "fixture request" });
  const events = [];
  const attempts = [];
  const finalized = [];
  let substituteIdentity;
  const costGuard = {
    async preflightCheckCostSession(input) {
      events.push("preflight");
      return store.preflightCheckCostSession(input);
    },
    finalizeModelCallLedger(input) {
      events.push("finalize");
      finalized.push(input);
      if (substituteIdentity) {
        return store.finalizeModelCallLedger({ ...input, reservation_identity: {
          reservation_id: substituteIdentity.reservation_id, attempt_id: input.reservation_identity.attempt_id,
        } });
      }
      return store.finalizeModelCallLedger(input);
    },
  };
  class LegacyFake extends LiveModelProviderClient {
    async complete() { events.push("legacy provider"); return response; }
  }
  const original = new ManagedModelProviderExecutor({ costGuard, promptRegistry, defaultMaxTokens: 2,
    client: new LegacyFake({ provider: "anthropic", model, apiKey: "fixture" }, {}) });

  const make = ({ reply = { kind: "completed", response }, onStart, reserveReceipt } = {}) =>
    composeManagedDispatchFixture(original, {
      enabled: true,
      authority: {
        async reserve(binding) {
          attempts.push(binding);
          events.push("reserve");
          const [reservation_id, attempt_id, expiresAt, blockedLedgerId] = callSql(guard, reserveSql(binding)).split("|");
          return blockedLedgerId ? { blockedLedgerId } :
            reserveReceipt ? reserveReceipt : { reservation_id, attempt_id, expiresAt };
        },
        async prepare(binding) {
          events.push("prepare");
          return callSql(writer, prepareSql(binding));
        },
        async start(binding) {
          events.push("start");
          const result = callSql(writer, startSql(binding));
          const receipt = onStart ? await onStart(binding) : undefined;
          events.push("ack");
          return receipt ?? result;
        },
      },
      async complete() {
        assert.equal(events.at(-1), "ack");
        assert.equal(started(attempts.at(-1)), "1", "check from a different login after commit");
        events.push("provider");
        return typeof reply === "function" ? reply() : reply;
      },
    });

  // X1: factory returns the legacy instance, and no identity is added on its execution path.
  assert.equal(composeManagedDispatchFixture(original), original);
  assert.equal(composeManagedDispatchFixture(original, { enabled: false }), original);
  const legacy = await composeManagedDispatchFixture(original).executeStructuredPrompt(request(309));
  assert.equal(legacy.parsed, response.contentText);
  assert.deepEqual(events.splice(0), ["preflight", "legacy provider", "finalize"]);
  assert.equal(Object.hasOwn(finalized.pop(), "reservation_identity"), false);

  // X2/X3/X4: the unchanged TS gate runs first. A SQL denial commits its ledger alone.
  await assert.rejects(make().executeStructuredPrompt(request(301)), { name: "CostBudgetExceededError" });
  assert.deepEqual(events.splice(0), ["preflight"]);
  assert.equal(holdCount(301), "0");
  const seed = { reservation_id: randomUUID(), attempt_id: randomUUID(), invocationId: randomUUID(),
    request: { project_id: projectId, cost_session_id: id(2, 302), reserved_output_tokens: 0, estimated_cost_micro_usd: 0,
      stage: "fixture", provider: "anthropic", model, prompt_id: "prompt", prompt_version: "1",
      prompt_sha256: "a".repeat(64), request_sha256: "b".repeat(64) } };
  // Outstanding holds consume the session budget but are invisible to the TS gate.
  sql(`UPDATE public.model_cost_sessions SET session_token_budget=100 WHERE cost_session_id='${id(2, 302)}'`);
  assert.match(callSql(guard, reserveSql(seed, 100)), new RegExp("^" + seed.reservation_id));
  const before = pauseSnapshot();
  await assert.rejects(make().executeStructuredPrompt(request(302)), error => {
    assert.equal(error.code, "DISPATCH_RESERVATION_INVALID");
    assert.match(error.blockedLedgerId, /^[a-f0-9-]{36}$/);
    assert.equal(sql(`SELECT status FROM public.model_call_ledgers WHERE call_id='${error.blockedLedgerId}'`), "BLOCKED_PREFLIGHT");
    return true;
  });
  assert.deepEqual(events.splice(0), ["preflight", "reserve"]);
  assert.equal(holdCount(302), "1");
  assert.equal(started(attempts.at(-1)), "0");
  assert.equal(pauseSnapshot(), before);

  // X5/X6/X7: input cannot set identity; two attempts in one session link independently.
  const awaitingAck = Promise.withResolvers();
  const releaseAck = Promise.withResolvers();
  const fakeInput = { ...request(303), reservation_identity: { reservation_id: seed.reservation_id, attempt_id: seed.attempt_id },
    call_id: randomUUID() };
  const sent = make({ async onStart(binding) { awaitingAck.resolve(binding); await releaseAck.promise; } })
    .executeStructuredPrompt(fakeInput);
  const first = await Promise.race([awaitingAck.promise, sent]);
  try {
    assert.equal(started(first), "1");
    assert.deepEqual(events, ["preflight", "reserve", "prepare", "start"]);
  } finally { releaseAck.resolve(); }
  const firstResult = await sent;
  assert.deepEqual(events.splice(0), ["preflight", "reserve", "prepare", "start", "ack", "provider", "finalize"]);
  assert.notEqual(firstResult.ledger.call_id, fakeInput.call_id);
  assert.notEqual(first.reservation_id, seed.reservation_id);
  assert.equal(linked(first), firstResult.ledger.call_id + "|ALLOWED|5");

  const second = await make().executeStructuredPrompt(request(303));
  const secondAttempt = attempts.at(-1);
  assert.notEqual(secondAttempt.reservation_id, first.reservation_id);
  assert.equal(linked(secondAttempt), second.ledger.call_id + "|ALLOWED|5");
  events.length = 0;
  await assert.rejects(make({ reserveReceipt: { ...first, expiresAt: new Date(Date.now() + 5000).toISOString() } })
    .executeStructuredPrompt(request(303)), { code: "DISPATCH_RESERVATION_INVALID" });
  assert.deepEqual(events.splice(0), ["preflight", "reserve"]);

  substituteIdentity = first;
  try {
    await assert.rejects(make().executeStructuredPrompt(request(303)), /DISPATCH_ACCOUNTING_LINK_INVALID/);
    assert.equal(linked(attempts.at(-1)), "");
    assert.equal(linked(first), firstResult.ledger.call_id + "|ALLOWED|5");
  } finally { substituteIdentity = undefined; }
  events.length = 0;

  const lostAck = new Error("fixture lost acknowledgement");
  await assert.rejects(make({ onStart() { throw lostAck; } }).executeStructuredPrompt(request(304)), error => error === lostAck);
  const uncertainStart = attempts.at(-1);
  assert.equal(started(uncertainStart), "1");
  assert.equal(linked(uncertainStart), "");
  assert.deepEqual(events.splice(0), ["preflight", "reserve", "prepare", "start"]);

  await assert.rejects(make({ onStart(binding) {
    return callSql(writer, startSql(binding));
  } }).executeStructuredPrompt(request(308)), { code: "DISPATCH_FENCE_REJECTED" });
  assert.equal(started(attempts.at(-1)), "1");
  assert.equal(linked(attempts.at(-1)), "");
  assert.deepEqual(events.splice(0), ["preflight", "reserve", "prepare", "start", "ack"]);

  // X8: the permit cannot send for another attempt, twice, or after its deadline.
  let sends = 0;
  const countSend = async () => { sends++; };
  const permit = new DispatchSendPermit(first.attempt_id, Date.now() + 60000);
  await assert.rejects(permit.send(secondAttempt.attempt_id, countSend), { code: "DISPATCH_FENCE_REJECTED" });
  await permit.send(first.attempt_id, countSend);
  await assert.rejects(permit.send(first.attempt_id, countSend), { code: "DISPATCH_FENCE_REJECTED" });
  await assert.rejects(new DispatchSendPermit(first.attempt_id, Date.now()).send(first.attempt_id, countSend),
    { code: "DISPATCH_FENCE_REJECTED" });
  assert.equal(sends, 1);

  // X9: report the known provider outcomes, and leave timeout/UNKNOWN starts unresolved.
  for (const [n, partialUsage] of [[305, undefined], [306, usage]]) {
    const failure = new ModelProviderHttpError("anthropic", 400, "fixture definitive failure", partialUsage);
    await assert.rejects(make({ reply: { kind: "failed", error: failure } }).executeStructuredPrompt(request(n)),
      error => error === failure);
    assert.match(linked(attempts.at(-1)), new RegExp(`\\|FAILED_PROVIDER\\|${partialUsage ? 5 : 0}$`));
    events.length = 0;
  }
  await assert.rejects(make({ reply() { throw new DOMException("fixture timeout", "TimeoutError"); } })
    .executeStructuredPrompt(request(307)),
    { code: "DISPATCH_OUTCOME_UNKNOWN" });
  const unknown = attempts.at(-1);
  assert.equal(started(unknown), "1");
  assert.equal(holdCount(307), "1");
  assert.equal(linked(unknown), "");
  assert.equal(sql(`SELECT count(*) FROM public.model_call_ledgers WHERE cost_session_id='${id(2, 307)}'`), "0");
  assert.equal(sql(`SELECT count(*) FROM telemetry.dispatch_reservation_releases WHERE reservation_id='${unknown.reservation_id}'`), "0");
  console.log("Managed dispatch fixture X1–X9: gates, exact identity, commit fence, permit and outcomes");
} finally {
  try {
    await pool?.close();
    if (created) execFileSync("dropdb", ["--maintenance-db", source, "--force", database], { timeout: 15000 });
  } finally {
    if (seeded) execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-d", source], {
      input: `DROP ROLE IF EXISTS ${guardRole},sf_dispatch_writer_fixture,sf_dispatch_recovery_fixture;`, timeout: 10000,
    });
  }
}
