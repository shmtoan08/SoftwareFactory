import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildPostgresPoolConfigFromEnv, PostgresControlPlaneRepository, PostgresRuntimePool } from "../src/index.ts";
import { LiveModelProviderClient, ManagedModelProviderExecutor, ModelProviderHttpError, PromptRegistry } from "../../adapter-sdk/src/index.ts";
import { composeManagedDispatchFixture, DispatchSendPermit } from "../../adapter-sdk/src/managed-dispatch-fixture.ts";
import { composeManagedSessionLifecycleFixture } from "../../adapter-sdk/src/managed-session-lifecycle-fixture.ts";
import { composeManagedDispatchReconcilerFixture } from "../../adapter-sdk/src/managed-dispatch-reconciler-fixture.ts";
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
const accountingRegistrations = `SELECT principal_name,project_id FROM telemetry.service_projects
 WHERE capability='accounting' ORDER BY principal_name,project_id`;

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

// This authority and its opaque receipts belong only to the fixture caller.
function composeRouteEnrollmentFixture({ enabled = false, readCurrent, authenticated }) {
  if (!enabled) return undefined;
  const bindingFields = ["project", "lifecycle", "task", "execution", "lease", "epoch",
    "generation", "routeVersion", "attempt"];
  return (route, receipt, effect) => {
    const bound = authenticated.get(receipt);
    if (!bound || bindingFields.some(field => bound[field] == null)) return "missing_context";
    if (bound.route !== route || route !== "managed") return "route_denied";
    const current = readCurrent();
    if (!current || bindingFields.some(field => bound[field] !== current[field])) {
      return "binding_denied";
    }
    effect(current.attempt);
    return "allowed";
  };
}

function assertRouteEnrollment(snapshot) {
  const authenticated = new WeakMap();
  const issueReceipt = binding => {
    const receipt = Object.freeze({});
    authenticated.set(receipt, Object.freeze({ ...binding }));
    return receipt;
  };
  const current = Object.freeze({
    route: "managed", project: projectId, lifecycle: lifecycleId, task: taskId,
    execution: id(7, 291), lease: leaseId, epoch: 2, generation: 2,
    routeVersion: 2, attempt: id(8, 291),
  });
  const authority = { authenticated, readCurrent: () => current };
  assert.equal(composeRouteEnrollmentFixture(authority), undefined);
  const gate = composeRouteEnrollmentFixture({ ...authority, enabled: true });
  const calls = [];
  const stub = (route, receipt) => gate(route, receipt, attempt => {
    if (route === "generic-daemon" || route === "external-worker") {
      calls.push(["prepare", attempt], ["provider", attempt], ["spawn", attempt]);
    } else if (route === "cli-background") {
      calls.push(["spawn", attempt]);
    } else {
      calls.push(["provider", attempt]);
    }
  });
  const before = snapshot();
  const routes = ["managed", "generic-daemon", "external-worker", "direct-review", "cli-background"];
  for (const route of routes) {
    assert.equal(stub(route), "missing_context", route);
  }
  for (const route of [...routes.slice(1), "new-route"]) {
    assert.equal(stub(route, issueReceipt({ ...current, route })), "route_denied", route);
  }
  assert.equal(stub("direct-review", issueReceipt(current)), "route_denied", "receipt is route-bound");
  assert.equal(stub("managed", { ...current }), "missing_context", "route claims cannot mint receipts");
  for (const field of Object.keys(current).filter(field => field !== "route")) {
    assert.equal(stub("managed", issueReceipt({ ...current, [field]: undefined })), "missing_context", field);
    const mismatch = typeof current[field] === "number" ? 1 : id(9, 291);
    assert.equal(stub("managed", issueReceipt({ ...current, [field]: mismatch })), "binding_denied", field);
  }
  assert.deepEqual(calls, [], "denials never prepare, send or spawn");
  assert.equal(snapshot(), before, "denials leave journal, holds, links and ledger untouched");
  assert.equal(stub("managed", issueReceipt(current)), "allowed");
  assert.deepEqual(calls, [["provider", current.attempt]]);
  assert.equal(snapshot(), before, "managed stub invokes only the fake provider");
  console.log("N-1 route enrollment model: five missing contexts, individual binding mismatches, default deny, one managed stub send");
}

let created = false;
let pool;
try {
  execFileSync("createdb", ["--maintenance-db", source, "--template", source, database], { timeout: 15000 });
  created = true;
  assert.equal(sql(accountingRegistrations), "", "migrations must not seed an accounting principal");
  execFileSync("psql", [...args, "-v", "dispatch_concurrency_seed=1", "-f",
    fileURLToPath(new URL("./telemetry-dispatch-recovery.sql", import.meta.url))], { timeout: 15000 });
  sql(`CREATE ROLE ${guardRole} LOGIN NOINHERIT;
    GRANT telemetry_cost_guard TO ${guardRole};
    INSERT INTO telemetry.service_projects SELECT oid,rolname,'${projectId}',capability
     FROM pg_roles CROSS JOIN (VALUES ('dispatch'),('accounting')) AS r(capability)
     WHERE rolname='${guardRole}';
    INSERT INTO public.model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,
      max_cost_micro_usd_per_request,session_token_budget,session_cost_budget_micro_usd)
    SELECT ('20000000-0000-0000-0000-000000000'||n)::uuid,'${projectId}','${taskId}',
      CASE WHEN n=301 THEN 1 ELSE 100 END,10000,1000,100000
    FROM generate_series(301,332) n;`);

  assertRouteEnrollment(() => sql(`SELECT
    (SELECT count(*) FROM telemetry.dispatch_events WHERE kind='DISPATCH_STARTED'),
    (SELECT count(*) FROM telemetry.dispatch_reservations),
    (SELECT count(*) FROM telemetry.accounting_links),
    (SELECT count(*) FROM public.model_call_ledgers)`));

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
  let observed = 0;
  const telemetryObserver = {
    begin() { observed++; },
    usage() {},
    failure() {},
    ledgerCandidate() {},
  };
  const original = new ManagedModelProviderExecutor({ costGuard, promptRegistry, defaultMaxTokens: 2,
    telemetryObserver,
    client: new LegacyFake({ provider: "anthropic", model, apiKey: "fixture" }, {}) });

  const hostSession = { currentProjectId: projectId, currentPrincipalId: "fixture", currentRole: "core_api_service" };
  // The fixture admin switches to the same service principals used by psql.
  // Once seeded, the concurrent execution path sends all SQL on Node connections.
  const wire = (deadline, body) => pool.withFixtureHostDeadline(deadline, () =>
    pool.withRlsTransaction(hostSession, async conn => {
      await conn.query("RESET ROLE");
      return body(conn);
    }));
  const transact = async (role, statement) => {
    const deadline = Date.now() + 12000;
    for (;;) {
      try {
        return await wire(deadline, async conn => {
          await conn.simpleQuery(role);
          const { rows } = await conn.query(statement);
          return Object.values(rows[0] ?? {}).map(value => value ?? "").join("|");
        });
      } catch (error) {
        // Prepare/start intentionally use NOWAIT on the shared task fence.
        // Only retry a known lock rejection, never an ambiguous commit.
        if (role !== writer || error.sqlState !== "55P03" || Date.now() + 20 >= deadline) throw error;
        await delay(20);
      }
    }
  };

  const make = ({ reply = { kind: "completed", response }, onStart, beforeStart, reserveReceipt, lifecycle, inProcess = false } = {}) =>
    (lifecycle ? composeManagedSessionLifecycleFixture : composeManagedDispatchFixture)(original, {
      ...lifecycle,
      enabled: true,
      authority: {
        async reserve(binding) {
          attempts.push(binding);
          events.push("reserve");
          const [reservation_id, attempt_id, expiresAt, blockedLedgerId] = (await (inProcess ? transact : callSql)(guard, reserveSql(binding))).split("|");
          return blockedLedgerId ? { blockedLedgerId } :
            reserveReceipt ? reserveReceipt : { reservation_id, attempt_id, expiresAt };
        },
        async prepare(binding) {
          events.push("prepare");
          return (inProcess ? transact : callSql)(writer, prepareSql(binding));
        },
        async start(binding) {
          events.push("start");
          if (beforeStart) await beforeStart(binding);
          const result = await (inProcess ? transact : callSql)(writer, startSql(binding));
          const receipt = onStart ? await onStart(binding) : undefined;
          events.push("ack");
          return receipt ?? result;
        },
      },
      async complete() {
        if (!inProcess) {
          assert.equal(events.at(-1), "ack");
          assert.equal(started(attempts.at(-1)), "1", "check from a different login after commit");
        }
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
  const sessionFor = n => ({ projectId, costSessionId: id(2, n) });
  const status = n => sql(`SELECT status FROM public.model_cost_sessions WHERE cost_session_id='${id(2,n)}'`);
  const state = binding => sql(`SELECT count(l.call_id),count(a.converted_at),count(rr.released_at)
   FROM telemetry.dispatch_reservations r LEFT JOIN telemetry.accounting_links a USING(project_id,reservation_id)
   LEFT JOIN public.model_call_ledgers l ON l.call_id=a.call_id AND l.project_id=r.project_id
   LEFT JOIN telemetry.dispatch_reservation_releases rr ON rr.project_id=r.project_id AND rr.reservation_id=r.reservation_id
   WHERE r.reservation_id='${binding.reservation_id}'`);
  const totals = n => sql(`SELECT tokens_used_total,cost_used_micro_usd FROM public.model_cost_sessions WHERE cost_session_id='${id(2,n)}'`);
  const fixtureSql = (deadlineAt, role, statement) => {
    const remaining = deadlineAt - Date.now();
    assert(remaining > 0, "fixture SQL deadline expired before begin");
    return sql(`${role}
     BEGIN; SET LOCAL statement_timeout='${remaining}ms'; SET LOCAL idle_in_transaction_session_timeout='${remaining}ms';
     ${statement}; COMMIT;`);
  };
  const accounting = {
    finalize: (ledger, deadlineAt) => pool.withFixtureHostDeadline(deadlineAt, () => costGuard.finalizeModelCallLedger(ledger)),
    async convert(session, callId, deadlineAt) {
      let result;
      try {
        result = fixtureSql(deadlineAt, "", `SELECT r.reservation_id AS linked_reservation
         FROM telemetry.dispatch_reservations r JOIN telemetry.accounting_links a USING(project_id,reservation_id)
         WHERE r.project_id=${literal(session.projectId)} AND r.cost_session_id=${literal(session.costSessionId)}
          AND a.call_id=${literal(callId)}
         \\gset
         ${guard}
         SELECT telemetry.convert_dispatch_accounting(${literal(session.projectId)}, :'linked_reservation')`);
      } catch (error) {
        if (String(error.stderr).includes("canceling statement due to statement timeout")) {
          return { status: "incomplete", reason: "deadline" };
        }
        throw error;
      }
      assert(["converted", "already_converted"].includes(result), "missing exact committed accounting link");
      return { status: "converted" };
    },
    async unresolved(session, deadlineAt) {
      const result = fixtureSql(deadlineAt, "", `SELECT r.reservation_id FROM telemetry.dispatch_reservations r
       LEFT JOIN telemetry.dispatch_reservation_releases rr USING(project_id,reservation_id)
       WHERE r.project_id=${literal(session.projectId)} AND r.cost_session_id=${literal(session.costSessionId)}
        AND rr.reservation_id IS NULL ORDER BY r.reservation_id`);
      return result ? result.split("\n") : [];
    },
    async close(session, deadlineAt) {
      const project = literal(session.projectId), sessionId = literal(session.costSessionId);
      const result = fixtureSql(deadlineAt, "", `DO $$
       BEGIN
        PERFORM 1 FROM public.model_cost_sessions WHERE project_id=${project} AND cost_session_id=${sessionId} FOR UPDATE;
       END $$;
       UPDATE public.model_cost_sessions s SET status='CLOSED'
       WHERE s.project_id=${project} AND s.cost_session_id=${sessionId}
        AND NOT EXISTS (SELECT 1 FROM telemetry.dispatch_reservations r
         LEFT JOIN telemetry.accounting_links a USING(project_id,reservation_id)
         LEFT JOIN telemetry.dispatch_reservation_releases rr USING(project_id,reservation_id)
         WHERE r.project_id=s.project_id AND r.cost_session_id=s.cost_session_id
          AND (rr.reservation_id IS NULL OR (a.call_id IS NOT NULL AND a.converted_at IS NULL)))
        AND s.tokens_used_total >= (SELECT COALESCE(sum(l.actual_total_tokens),0)
         FROM telemetry.dispatch_reservations r JOIN telemetry.accounting_links a USING(project_id,reservation_id)
         JOIN public.model_call_ledgers l USING(project_id,call_id)
         WHERE r.project_id=s.project_id AND r.cost_session_id=s.cost_session_id)
        AND s.cost_used_micro_usd >= (SELECT COALESCE(sum(l.actual_cost_micro_usd),0)
         FROM telemetry.dispatch_reservations r JOIN telemetry.accounting_links a USING(project_id,reservation_id)
         JOIN public.model_call_ledgers l USING(project_id,call_id)
         WHERE r.project_id=s.project_id AND r.cost_session_id=s.cost_session_id)
       RETURNING s.status`);
      return result === "CLOSED";
    },
  };
  const lockSession = async n => {
    const owner = spawn("psql", args, { stdio: ["pipe", "pipe", "inherit"] });
    const exited = once(owner, "close");
    const ready = once(owner.stdout, "data");
    owner.stdin.write(`BEGIN; SELECT cost_session_id FROM public.model_cost_sessions WHERE cost_session_id='${id(2,n)}' FOR UPDATE;\n`);
    await Promise.race([ready, exited.then(() => { throw new Error("fixture lock holder exited early"); })]);
    return async () => {
      owner.stdin.end("ROLLBACK;\n");
      assert.equal((await exited)[0], 0);
    };
  };

  // 16a/e: the conversion observes a committed finalize, times out on the
  // independent row lock, retries by ledger link, and gates the caller result.
  let unlock;
  let attemptsUsed = 0;
  const ack = Promise.withResolvers();
  const releaseConversionAck = Promise.withResolvers();
  const retryAccounting = { ...accounting,
    async finalize(ledger, deadlineAt) {
      const result = await accounting.finalize(ledger, deadlineAt);
      unlock = await lockSession(310);
      return result;
    },
    async convert(session, callId, deadlineAt) {
      const result = await accounting.convert(session, callId, deadlineAt);
      attemptsUsed++;
      if (attemptsUsed === 1) {
        assert.deepEqual(result, { status: "incomplete", reason: "deadline" });
        assert.equal(state(attempts.at(-1)), "1|0|0");
        await unlock();
        unlock = undefined;
      } else {
        assert.deepEqual(result, { status: "converted" });
        ack.resolve();
        await releaseConversionAck.promise;
      }
      return result;
    },
  };
  const lifecycle = { accounting: retryAccounting, maxAttempts: 2, deadline: phase => Date.now() + (phase === "conversion" ? 100 : 3000) };
  let completed = false;
  const run = make({ lifecycle }).executeStructuredPrompt(request(310)).then(result => {
    completed = true;
    return result;
  });
  try {
    await Promise.race([ack.promise, run]);
    assert.equal(completed, false);
    assert.equal(state(attempts.at(-1)), "1|1|1");
  } finally {
    await unlock?.();
    releaseConversionAck.resolve();
  }
  const settled = await run;
  assert.equal(settled.status, "converted");
  assert.equal(attemptsUsed, 2);
  const booked = totals(310);
  assert.equal(booked, `5|${settled.result.actualCostMicroUsd}`);
  assert.equal((await accounting.convert(sessionFor(310), settled.result.ledger.call_id, lifecycle.deadline("conversion"))).status, "converted");
  assert.equal(totals(310), booked);
  const closeLifecycle = make({ lifecycle });
  sql(`UPDATE public.model_cost_sessions SET tokens_used_total=0 WHERE cost_session_id='${id(2,310)}'`);
  assert.equal(await closeLifecycle.close(sessionFor(310)), false, "completion check requires both totals");
  sql(`UPDATE public.model_cost_sessions SET tokens_used_total=5 WHERE cost_session_id='${id(2,310)}'`);
  assert.equal(await closeLifecycle.close(sessionFor(310)), true);
  assert.equal(status(310), "CLOSED");

  // 11'/14'/15'/16c/d: every attempt is bounded; exhaustion reports exactly
  // the still-held reservation. A caller-supplied reservation is ignored.
  let failures = 0;
  const exhaust = { ...accounting,
    async finalize(ledger, deadlineAt) {
      const result = await accounting.finalize(ledger, deadlineAt);
      unlock = await lockSession(311);
      return result;
    },
    async convert(session, callId, deadlineAt) {
      const result = await accounting.convert(session, callId, deadlineAt);
      assert.deepEqual(result, { status: "incomplete", reason: "deadline" });
      failures++;
      return result;
    },
  };
  const exhausted = make({ lifecycle: { ...lifecycle, accounting: exhaust } });
  try {
    const result = await exhausted.executeStructuredPrompt({ ...request(311), reservation_id: first.reservation_id });
    assert.deepEqual(result, { status: "incomplete", reason: "deadline", unresolved: [attempts.at(-1).reservation_id] });
    assert.equal(failures, 2);
    assert.equal(state(attempts.at(-1)), "1|0|0");
  } finally { await unlock?.(); unlock = undefined; }
  assert.equal(await exhausted.close(sessionFor(311)), false);
  assert.equal(status(311), "ACTIVE");
  sql(`UPDATE public.model_cost_sessions SET status='EXHAUSTED' WHERE cost_session_id='${id(2,311)}'`);
  const denied = { ...attempts.at(-1), reservation_id: randomUUID(), attempt_id: randomUUID(), invocationId: randomUUID() };
  const deniedReceipt = callSql(guard, reserveSql(denied)).split("|");
  assert.equal(deniedReceipt[0], "");
  assert.match(sql(`SELECT block_reason FROM public.model_call_ledgers WHERE call_id='${deniedReceipt[3]}'`), /^SESSION_EXHAUSTED:/);
  assert.equal(await exhausted.close(sessionFor(311)), false);
  const failedAttemptCallId = linked(attempts.at(-1)).split("|")[0];
  assert.equal((await accounting.convert(sessionFor(311), failedAttemptCallId, lifecycle.deadline("conversion"))).status, "converted");
  assert.equal(status(311), "EXHAUSTED");
  assert.equal(await exhausted.close(sessionFor(311)), true);
  assert.equal(status(311), "CLOSED");

  // Enrolled provider failure still finalizes and converts. Unknown transport
  // keeps the started hold and prevents closing even though no link exists.
  const normalLifecycle = { ...lifecycle, accounting };
  const failedProvider = new ModelProviderHttpError("anthropic", 400, "definitive fixture failure", usage);
  await assert.rejects(make({ lifecycle: normalLifecycle, reply: { kind: "failed", error: failedProvider } })
    .executeStructuredPrompt(request(313)), error => error === failedProvider);
  assert.equal(state(attempts.at(-1)), "1|1|1");
  const unresolvedTransport = make({ lifecycle: normalLifecycle, reply: { kind: "unknown" } });
  const unknownResult = await unresolvedTransport.executeStructuredPrompt(request(314));
  assert.deepEqual(unknownResult, { status: "incomplete", reason: "unknown", unresolved: [attempts.at(-1).reservation_id] });
  assert.equal(state(attempts.at(-1)), "0|0|0");
  assert.equal(await unresolvedTransport.close(sessionFor(314)), false);

  // Deadline settles the owning transaction and releases its lock.
  await assert.rejects(pool.withFixtureHostDeadline(Date.now() + 500, () =>
    pool.withRlsTransaction(hostSession, async conn => {
      await conn.query("UPDATE public.model_cost_sessions SET tokens_used_total=9 WHERE cost_session_id=$1", [id(2,312)]);
      await new Promise(() => {});
    })), /deadline exceeded/i);
  assert.equal(totals(312), "0|0");
  fixtureSql(Date.now() + 1000, "", `SELECT 1 FROM public.model_cost_sessions WHERE cost_session_id='${id(2,312)}' FOR UPDATE`);
  const finalizeOwned = ledger => pool.withFixtureFinalizeOwnership(() => store.finalizeModelCallLedger(ledger));
  const ownedAccounting = { ...accounting,
    finalize: (ledger, deadline) => pool.withFixtureHostDeadline(deadline, () => finalizeOwned(ledger)),
    async convert(session, callId, deadline) {
      return wire(deadline, async conn => {
        const { rows } = await conn.query(`SELECT a.reservation_id FROM telemetry.accounting_links a
          JOIN telemetry.dispatch_reservations r USING(project_id,reservation_id)
          WHERE a.project_id=$1 AND r.cost_session_id=$2 AND a.call_id=$3`, [session.projectId,session.costSessionId,callId]);
        assert.equal(rows.length, 1);
        await conn.simpleQuery(guard);
        const result = await conn.query("SELECT telemetry.convert_dispatch_accounting($1,$2) AS disposition",
          [session.projectId, rows[0].reservation_id]);
        assert(["converted", "already_converted"].includes(result.rows[0].disposition));
        return { status: "converted" };
      });
    },
  };
  const limits = { maxAttempts: 2, deadline: () => Date.now() + 12000 };
  const aggregate = () => pool.withRlsTransaction(hostSession, () => store.getProjectBudgetSnapshot(projectId));
  const usagePair = u => [u.tokens_used, u.cost_micro_usd];
  const checked = async (n, before, expected) => {
    const current = await aggregate();
    const used = totals(n).split("|").map(Number);
    const sums = sql(`SELECT COALESCE(sum(actual_total_tokens),0),COALESCE(sum(actual_cost_micro_usd),0)
     FROM public.model_call_ledgers WHERE project_id='${projectId}' AND cost_session_id='${id(2,n)}'`).split("|").map(Number);
    assert.deepEqual(used, expected);
    assert.deepEqual(sums, used);
    for (const [latest, previous] of [[current.usage,before.usage],[current.task_usage[taskId],before.task_usage[taskId]]]) {
      assert.deepEqual(usagePair(latest).map((v, i) => v - usagePair(previous)[i]), used);
    }
  };

  // 25/26: distinct caller task tries SAVEPOINT and simple/extended SQL at
  // the exact previous failure point. All use the connection handed to the caller.
  const inspectRace = async (n, phase) => {
    const reset = phase === "reset";
    const before = await aggregate();
    const captured = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const rawQuery = pool.queryInActiveTx.bind(pool);
    const competing = captured.promise.then(async ({ conn, pid }) => {
      try {
        if (reset) {
          await wire(Date.now() + 12000, admin => admin.query("SELECT pg_terminate_backend($1)", [pid]));
        } else {
          const contenders = await Promise.allSettled([
            conn.query("SAVEPOINT between_writes"),
            conn.simpleQuery("SELECT 90"),
            conn.query("SELECT $1::integer", [91]),
          ]);
          assert(contenders.every(r => r.status === "rejected" && r.reason.message === "DISPATCH_FIXTURE_CONNECTION_BUSY"));
        }
      } finally { resume.resolve(); }
    });
    const run = make({ inProcess: true, lifecycle: {
      ...limits, accounting: { ...ownedAccounting,
        finalize(ledger, deadline) {
          return pool.withFixtureHostDeadline(deadline, () => pool.withRlsTransaction(hostSession, async conn => {
            const { rows } = await conn.query("SELECT pg_backend_pid() AS pid");
            pool.queryInActiveTx = async (statement, params) => {
              const totalsWrite = /UPDATE model_cost_sessions/.test(statement);
              const pairWrite = statement.startsWith("WITH inserted AS (INSERT INTO model_call_ledgers");
              const stopAndTest = async () => {
                captured.resolve({ conn, pid: rows[0].pid });
                await resume.promise;
              };
              if (phase === "before totals" && totalsWrite) await stopAndTest();
              const result = await rawQuery(statement, params);
              if ((phase === "after pair" && pairWrite) ||
                ((phase === "after totals" || reset) && totalsWrite)) await stopAndTest();
              return result;
            };
            try {
              return await finalizeOwned(ledger);
            } finally {
              pool.queryInActiveTx = rawQuery;
            }
          }));
        },
      },
    }}).executeStructuredPrompt(request(n));
    if (reset) {
      await assert.rejects(run, /terminating connection|closed|57P01/i);
      await checked(n, before, [0,0]);
      assert.equal(state(attempts.at(-1)), "0|0|0");
      assert.equal(holdCount(n), "1");
      assert.equal(started(attempts.at(-1)), "1");
    } else {
      assert.equal((await run).status, "converted");
      await checked(n, before, [5,39]);
      assert.equal(state(attempts.at(-1)), "1|1|1");
    }
    await competing;
  };
  await inspectRace(315, "after totals");
  await inspectRace(316, "reset");
  await inspectRace(320, "before totals");
  await inspectRace(321, "after pair");
  console.log("E2-3: queued SAVEPOINT and raw queries refused, reset rolled back totals");

  // 27: an unmarked, ordinary host transaction cannot prove ownership.
  const beforeRefusal = await aggregate();
  await assert.rejects(make({ inProcess: true, lifecycle: {
    ...limits, accounting: { ...ownedAccounting,
      finalize: ledger => pool.withRlsTransaction(hostSession, () => finalizeOwned(ledger)),
    },
  }}).executeStructuredPrompt(request(317)), /DISPATCH_FIXTURE_CONNECTION_NOT_OWNED/);
  await checked(317, beforeRefusal, [0,0]);
  assert.equal(state(attempts.at(-1)), "0|0|0");

  // 28: a caller savepoint around the complete finalize still rolls everything back.
  const beforeRollback = await aggregate();
  const intentionallyRolledBack = new Error("fixture boundary rollback");
  await assert.rejects(make({ inProcess: true, lifecycle: {
    ...limits, accounting: { ...ownedAccounting,
      async finalize(ledger, deadline) {
        await pool.withFixtureHostDeadline(deadline, () => pool.withRlsTransaction(hostSession, async conn => {
          await conn.query("SAVEPOINT around_finalize");
          await finalizeOwned(ledger);
          await conn.query("ROLLBACK TO SAVEPOINT around_finalize");
          await conn.query("RELEASE SAVEPOINT around_finalize");
        }));
        throw intentionallyRolledBack;
      },
    },
  }}).executeStructuredPrompt(request(318)), error => error === intentionallyRolledBack);
  await checked(318, beforeRollback, [0,0]);
  assert.equal(state(attempts.at(-1)), "0|0|0");

  // 30: the three tasks overlap at the provider barrier and each independently
  // commits its start, finalize and conversion on in-process connections.
  const beforeThree = await aggregate();
  const providers = Promise.withResolvers();
  let arrivals = 0;
  const three = Array.from({ length: 3 }, () => make({
    inProcess: true,
    async reply() {
      if (++arrivals === 3) providers.resolve();
      await providers.promise;
      return { kind: "completed", response };
    },
    lifecycle: { ...limits, accounting: ownedAccounting },
  }).executeStructuredPrompt(request(319)));
  const result = await Promise.all(three);
  assert(result.every(r => r.status === "converted"));
  assert.equal(new Set(result.map(r => r.result.ledger.call_id)).size, 3);
  await checked(319, beforeThree, [15,117]);
  assert.equal((await ownedAccounting.unresolved(sessionFor(319), Date.now() + 1000)).length, 0);
  assert(attempts.filter(a => a.request.cost_session_id === id(2,319)).every(a => state(a) === "1|1|1"));
  // E2-4 item 10: the disabled lifecycle uses the legacy executor. The enabled
  // lifecycle deliberately omits the observer, even when supplied on the source.
  const beforeDisabled = observed;
  const disabled = await composeManagedSessionLifecycleFixture(original).executeStructuredPrompt(request(309));
  assert.equal(disabled.status, "legacy");
  assert.equal(observed, beforeDisabled + 1);
  assert.equal(holdCount(309), "0");
  assert.equal((await make({ lifecycle: normalLifecycle }).executeStructuredPrompt(request(319))).status, "converted");
  assert.equal(observed, beforeDisabled + 1);
  assert.equal(sql(accountingRegistrations), `${guardRole}|${projectId}`);
  const fixtureReferences = execFileSync("git", [
    "grep", "-lE", "managed-(dispatch(-reconciler)?|session-lifecycle)-fixture|composeManaged(Dispatch(Reconciler)?|SessionLifecycle)Fixture|withFixtureFinalizeOwnership",
    "--", "apps", "packages", ":!**/tests/**", ":!**/*.test.ts",
  ], { cwd: new URL("../../../", import.meta.url), encoding: "utf8" }).trim().split("\n").sort();
  assert.deepEqual(fixtureReferences, [
    "packages/adapter-sdk/src/index.ts",
    "packages/adapter-sdk/src/managed-dispatch-fixture.ts",
    "packages/adapter-sdk/src/managed-dispatch-reconciler-fixture.ts",
    "packages/adapter-sdk/src/managed-session-lifecycle-fixture.ts",
    "packages/database/src/postgres-pool.ts",
  ], "fixture is exported but has no production composition call site");
  console.log("E2-4 item 10: no production accounting registration or wiring; opt-in fixture omits observer");

  // Items 7–9 exercise the authority and schema of the disposable database.
  const sampleLedger = result[0].result.ledger.call_id;
  const open = attempts.find(a => a.request.cost_session_id === id(2, 317));
  assert.equal(started(open), "1");
  for (const sameTransaction of [false, true]) {
    const chosenCall = randomUUID();
    const insert = `INSERT INTO public.model_call_ledgers(call_id,project_id,cost_session_id,task_id,stage,
      provider,model,prompt_id,prompt_version,prompt_sha256,request_sha256,estimated_input_tokens,
      reserved_output_tokens,estimated_cost_micro_usd,status)
      SELECT '${chosenCall}',project_id,'${id(2,317)}',task_id,stage,provider,model,prompt_id,prompt_version,
        prompt_sha256,request_sha256,estimated_input_tokens,reserved_output_tokens,estimated_cost_micro_usd,status
      FROM public.model_call_ledgers WHERE call_id='${sampleLedger}'`;
    const rollback = new Error("roll back the direct link probe");
    await assert.rejects(wire(Date.now() + 5000, async conn => {
      if (sameTransaction) await conn.query(insert);
      const { rows: [entry] } = await conn.query("SELECT txid_current_snapshot()::text AS snapshot");
      if (!sameTransaction) sql(insert); // A separate connection commits after the snapshot.
      await conn.query("SET LOCAL ROLE app_runtime");
      const { rows: [proof] } = await conn.query(`SELECT current_user, telemetry.link_dispatch_accounting(
        $1,$2,$3,false,$4) AS linked`, [open.reservation_id, open.attempt_id, chosenCall, entry.snapshot]);
      assert.equal(proof.current_user, "app_runtime");
      assert.equal(proof.linked, true, "known trust limit: direct SQL can link a caller-chosen ledger");
      await conn.query("RESET ROLE");
      const { rows: [link] } = await conn.query("SELECT call_id FROM telemetry.accounting_links WHERE reservation_id=$1",
        [open.reservation_id]);
      assert.equal(link.call_id, chosenCall);
      throw rollback;
    }), error => error === rollback);
    assert.equal(linked(open), "");
    assert.equal(sql(`SELECT count(*) FROM public.model_call_ledgers WHERE call_id='${chosenCall}'`),
      sameTransaction ? "0" : "1");
  }
  console.log("E2-4 item 7: app_runtime caller-selected link accepted in 75′(b) and case 84");

  const ownAttempt = attempts.filter(a => a.request.cost_session_id === id(2,319))
    .find(a => linked(a).startsWith(sampleLedger + "|"));
  const foreignProject = id(1, 292);
  const seedSettlement = (project, costSession, key, hmacDigit) => {
    const invocation = randomUUID();
    return `INSERT INTO telemetry.invocations(invocation_id,project_id,cost_session_id,binding_state,binding_reason,
       provider,model,prompt_id,prompt_version,prompt_hmac_ref,key_version,mapping_id,binding_digest)
      VALUES ('${invocation}','${project}','${costSession}','CALL_ONLY','execution-authority-unavailable',
       'anthropic','${model}','prompt','1',repeat('${hmacDigit}',64),'${key}','UNVERIFIED',repeat('b',64));
      INSERT INTO telemetry.settlements(project_id,invocation_id,ledger_call_id,ledger_outcome,settlement_digest)
      VALUES ('${project}','${invocation}','${sampleLedger}','ALLOWED',repeat('e',64));`;
  };
  const evidence = `SELECT * FROM telemetry.read_dispatch_verification_evidence(
    '${projectId}','${ownAttempt.reservation_id}','${ownAttempt.attempt_id}','${sampleLedger}')`;
  sql(seedSettlement(foreignProject, id(2,292), "foreign-key-version", "d"));
  await assert.rejects(transact(writer, evidence),
    error => error.sqlState === "23514" && error.message.includes("DISPATCH_SETTLEMENT_PENDING"));
  const ownSettlement = seedSettlement(projectId, id(2,319), "project-key-version", "c");
  sql(ownSettlement);
  const fingerprint = sql(`SELECT prompt_sha256 FROM public.model_call_ledgers WHERE call_id='${sampleLedger}'`);
  assert.equal(await transact(writer, evidence), [fingerprint, "project-key-version", "prompt", "1", "c".repeat(64)].join("|"));
  assert.equal(sql(`SELECT count(*) FROM telemetry.settlements WHERE ledger_call_id='${sampleLedger}'`), "2");
  await assert.rejects(wire(Date.now() + 5000, conn => conn.simpleQuery(seedSettlement(projectId, id(2,319), "duplicate", "c"))),
    error => error.sqlState === "23505");
  console.log("E2-4 item 8: shared ledger ID across projects exists; verification reads only the matching project");

  const updateFingerprint = `UPDATE public.model_call_ledgers SET prompt_sha256=repeat('f',64)
    WHERE call_id=$1 RETURNING prompt_sha256`;
  await assert.rejects(wire(Date.now() + 5000, conn => conn.query(updateFingerprint, [sampleLedger])),
    /immutable/i);
  const undoPrivilegedChange = new Error("roll back the privileged fixture change");
  await assert.rejects(wire(Date.now() + 5000, async conn => {
    await conn.query("SET LOCAL session_replication_role=replica");
    const { rows } = await conn.query(updateFingerprint, [sampleLedger]);
    assert.equal(rows[0].prompt_sha256, "f".repeat(64), "known trust limit: privileged trigger bypass");
    throw undoPrivilegedChange;
  }), error => error === undoPrivilegedChange);
  assert.equal(sql(`SELECT prompt_sha256 FROM public.model_call_ledgers WHERE call_id='${sampleLedger}'`), fingerprint);
  console.log("E2-4 item 9: 0037 rejects mutation normally; privileged bypass remains possible");

  // E3-1: one MVCC snapshot supplies work and checks close eligibility. Every
  // conversion reuses E2's exact link lookup on a fresh deadline-bound host.
  const scanRecovery = (session, deadline) => wire(deadline, async conn => {
    const { rows: [snapshot] } = await conn.query(`
      WITH holds AS (
        SELECT r.reservation_id,a.call_id,a.converted_at,rr.released_at,
          l.actual_total_tokens,l.actual_cost_micro_usd
        FROM telemetry.dispatch_reservations r
        LEFT JOIN telemetry.accounting_links a USING(project_id,reservation_id)
        LEFT JOIN telemetry.dispatch_reservation_releases rr USING(project_id,reservation_id)
        LEFT JOIN public.model_call_ledgers l ON l.project_id=a.project_id AND l.call_id=a.call_id
        WHERE r.project_id=$1 AND r.cost_session_id=$2
      )
      SELECT
        s.tokens_used_total >= COALESCE((SELECT sum(actual_total_tokens) FROM holds),0)
          AND s.cost_used_micro_usd >= COALESCE((SELECT sum(actual_cost_micro_usd) FROM holds),0) AS completion,
        s.tokens_used_total >= COALESCE((SELECT sum(actual_total_tokens) FROM holds WHERE converted_at IS NOT NULL),0)
          AND s.cost_used_micro_usd >= COALESCE((SELECT sum(actual_cost_micro_usd) FROM holds WHERE converted_at IS NOT NULL),0) AS lower_bound,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('reservationId',reservation_id,'callId',call_id,
          'status',CASE WHEN call_id IS NULL THEN 'orphan_hold'
            WHEN converted_at IS NOT NULL AND released_at IS NOT NULL THEN 'converted' ELSE 'pending' END)
          ORDER BY reservation_id) FROM holds WHERE released_at IS NULL OR call_id IS NOT NULL),'[]')::text AS holds
      FROM public.model_cost_sessions s WHERE s.project_id=$1 AND s.cost_session_id=$2`,
      [session.projectId, session.costSessionId]);
    assert(snapshot, "missing fixture session");
    assert.equal(snapshot.lower_bound, true, "converted-ledger lower bound");
    return { holds: JSON.parse(snapshot.holds), completionPassed: snapshot.completion };
  });
  const conversionAttempts = [];
  const recovery = {
    scan: scanRecovery,
    async convert(session, callId, deadline) {
      conversionAttempts.push({ callId, deadline });
      try {
        return await ownedAccounting.convert(session, callId, deadline);
      } catch (error) {
        if (/^(Fixture host transaction|Read projection) deadline exceeded$/.test(error.message) ||
          (error.sqlState === "57014" && error.message.includes("statement timeout"))) {
          return { status: "incomplete", reason: "deadline" };
        }
        throw error;
      }
    },
  };
  const recoveryOptions = {
    maxAttempts: 2, accounting: recovery,
    deadline: phase => Date.now() + (phase === "conversion" ? 150 : 5000),
  };
  const blockedReconciler = composeManagedDispatchReconcilerFixture({ ...recoveryOptions, enabled: true });
  const recoverySession = sessionFor(322);
  const beforeRecovery = await aggregate();
  const recoveryLifecycle = make({
    inProcess: true,
    lifecycle: { maxAttempts: recoveryOptions.maxAttempts, deadline: recoveryOptions.deadline,
      accounting: { ...ownedAccounting, convert: recovery.convert,
        async finalize(ledger, deadline) {
          const result = await ownedAccounting.finalize(ledger, deadline);
          unlock = await lockSession(322);
          return result;
        },
      },
    },
  });
  let stranded;
  try {
    stranded = await recoveryLifecycle.executeStructuredPrompt(request(322));
    const hold = attempts.at(-1);
    assert.deepEqual(stranded, { status: "incomplete", reason: "deadline", unresolved: [hold.reservation_id] });
    assert.equal(state(hold), "1|0|0");
    assert.equal(totals(322), "5|39");
    assert.equal(conversionAttempts.splice(0).length, 2);

    const disabled = composeManagedDispatchReconcilerFixture({
      ...recoveryOptions, accounting: {
        scan: async () => assert.fail("disabled fixture scanned"),
        convert: async () => assert.fail("disabled fixture converted"),
      },
    });
    assert.deepEqual(await disabled.reconcile(recoverySession), { status: "disabled" });
    assert.deepEqual(await blockedReconciler.reconcile(recoverySession), {
      status: "checked", eligibleToClose: false, outcomes: [{ reservationId: hold.reservation_id,
        status: "unresolved", lastAttempt: { status: "incomplete", reason: "deadline" } }],
    });
    const refused = conversionAttempts.splice(0);
    assert.equal(refused.length, 2);
    assert(refused[1].deadline > refused[0].deadline, "every retry obtains a new host deadline");
    assert.equal(state(hold), "1|0|0");
    assert.equal(totals(322), "5|39");
  } finally { await unlock?.(); unlock = undefined; }

  const reconciler = composeManagedDispatchReconcilerFixture({
    ...recoveryOptions, enabled: true, deadline: () => Date.now() + 5000,
  });
  const reservationId = stranded.unresolved[0];
  const hold = attempts.at(-1);
  const recoveredHold = hold;
  const chosenOutsideDb = { ...recoverySession, reservationId: first.reservation_id,
    callId: firstResult.ledger.call_id };
  const recovered = { status: "checked", eligibleToClose: true, outcomes: [{ reservationId, status: "converted" }] };
  assert.deepEqual(await reconciler.reconcile(chosenOutsideDb), recovered);
  assert.equal(conversionAttempts.length, 1);
  assert.equal(conversionAttempts[0].callId, linked(hold).split("|")[0]);
  assert.equal(state(hold), "1|1|1");
  assert.equal(totals(322), "5|39");
  assert.equal(status(322), "ACTIVE", "eligibility never closes the session");
  assert.deepEqual(await reconciler.reconcile(recoverySession), recovered);
  assert.equal(conversionAttempts.length, 1, "already converted links do not invoke conversion");
  assert.equal(totals(322), "5|39");

  const orphanReservationId = unknownResult.unresolved[0];
  assert.deepEqual(await reconciler.reconcile(sessionFor(314)), {
    status: "checked", eligibleToClose: false, outcomes: [{ reservationId: orphanReservationId, status: "orphan_hold" }],
  });
  assert.equal(conversionAttempts.length, 1);
  assert.equal(state({ reservation_id: orphanReservationId }), "0|0|0");
  assert.equal(totals(314), "0|0");
  assert.equal(status(314), "ACTIVE");
  console.log("E3-1: disabled by default, bounded unresolved retry, exact-once recovery, completion, orphan hold reporting");
  // E3-2: durable outcomes are checked against both reservation state and
  // ledger actuals. The only closure operation here is a read of eligibility.
  const observedBeforeProof = observed;
  const compareLifecycle = async (label, n, before, expected, expectedStatus, groups) => {
    const session = sessionFor(n);
    const result = await reconciler.reconcile(session);
    const outcomes = Object.entries(groups).flatMap(([status, holds]) =>
      holds.map(hold => ({ status, reservationId: hold.reservation_id })));
    const byReservation = (a, b) => a.reservationId.localeCompare(b.reservationId);
    assert.equal(result.status, "checked");
    assert.deepEqual(result.outcomes.map(({ status, reservationId }) => ({ status, reservationId })).sort(byReservation),
      outcomes.sort(byReservation));
    for (const [disposition, holds] of Object.entries(groups)) {
      for (const hold of holds) {
        assert.equal(state(hold), { converted: "1|1|1", unresolved: "1|0|0", orphan_hold: "0|0|0" }[disposition]);
      }
    }
    assert.equal(Number(holdCount(n)), outcomes.length, "every admitted hold is accounted for");
    assert.equal(Number(sql(`SELECT count(*) FROM public.model_call_ledgers
      WHERE project_id='${projectId}' AND cost_session_id='${id(2,n)}'`)),
      outcomes.filter(o => o.status !== "orphan_hold").length, "each ledger has an exact link");
    assert.equal(result.eligibleToClose, outcomes.every(o => o.status === "converted"));
    assert.equal(status(n), expectedStatus);
    // checked compares session totals, all ledger actuals and project/task
    // usage. scanRecovery also independently checks the converted lower bound.
    await checked(n, before, expected);
    console.log(`E3-2 ${label}: ${totals(n)} tokens|micro-USD, ${result.outcomes.map(o => o.status).join(",")}, eligible=${result.eligibleToClose}`);
    return result;
  };
  const proofOptions = { inProcess: true, lifecycle: { ...limits, accounting: ownedAccounting } };
  // (c) extends the real 16c/recovery schedule above with the common accounting
  // and eligibility assertions. The outstanding link and retries were checked there.
  await compareLifecycle("9(c)", 322, beforeRecovery, [5,39], "ACTIVE", { converted: [recoveredHold] });

  const beforeSuccess = await aggregate();
  assert.equal((await make(proofOptions).executeStructuredPrompt(request(323))).status, "converted");
  await compareLifecycle("9(a)", 323, beforeSuccess, [5,39], "ACTIVE", { converted: [attempts.at(-1)] });

  const beforeExhausted = await aggregate();
  const afterAdmission = make({ ...proofOptions, async reply() {
    const binding = attempts.at(-1);
    assert.equal(started(binding), "1");
    assert.equal(status(324), "ACTIVE");
    // Fixture-only state change between the acknowledged start and finalize.
    sql(`UPDATE public.model_cost_sessions SET status='EXHAUSTED' WHERE cost_session_id='${id(2,324)}'`);
    return { kind: "completed", response };
  } });
  await assert.rejects(afterAdmission.executeStructuredPrompt(request(324)), { name: "CostBudgetExceededError" });
  const exhaustedHold = attempts.at(-1);
  assert.match(linked(exhaustedHold), /\|BLOCKED_POSTCALL\|5$/);
  assert.equal(sql(`SELECT totals_applied FROM telemetry.accounting_links
    WHERE reservation_id='${exhaustedHold.reservation_id}'`), "f");
  await compareLifecycle("9(b)", 324, beforeExhausted, [5,39], "EXHAUSTED", { converted: [exhaustedHold] });

  const beforeAged = await aggregate();
  const aged = { reservation_id: randomUUID() };
  // Seed a historical unreleased hold in the disposable database. The normal
  // Reserve path uses a server-issued five-minute expiry and never backdates it.
  sql(`INSERT INTO telemetry.dispatch_reservations(project_id,reservation_id,attempt_id,logical_invocation_id,
    attempt_ordinal,cost_session_id,reserved_tokens,reserved_micro_usd,reserved_at,expires_at,lease_id,lease_epoch)
    VALUES('${projectId}','${aged.reservation_id}',gen_random_uuid(),gen_random_uuid(),1,'${id(2,325)}',
      5,39,clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day','${leaseId}',1)`);
  const agedResult = await compareLifecycle("9(d)", 325, beforeAged, [0,0], "ACTIVE", { orphan_hold: [aged] });
  assert.deepEqual(await reconciler.reconcile(sessionFor(325)), agedResult);

  const beforeContention = await aggregate();
  const secondAtProvider = Promise.withResolvers();
  const allowSecondFinalize = Promise.withResolvers();
  const waitingFinalize = Promise.withResolvers();
  const boundedProbe = async (promise, label) => {
    const timeout = new AbortController();
    try {
      return await Promise.race([promise, delay(12000, undefined, { signal: timeout.signal, ref: false })
        .then(() => { throw new Error(`fixture did not reach ${label}`); })]);
    } finally { timeout.abort(); }
  };
  const secondRun = make({
    ...proofOptions,
    async reply() {
      secondAtProvider.resolve();
      await allowSecondFinalize.promise;
      return { kind: "completed", response };
    },
    lifecycle: { ...limits, accounting: { ...ownedAccounting,
      finalize: (ledger, deadline) => pool.withFixtureHostDeadline(deadline, () =>
        pool.withRlsTransaction(hostSession, async conn => {
          const { rows: [backend] } = await conn.query("SELECT pg_backend_pid() AS pid");
          waitingFinalize.resolve(backend.pid);
          return finalizeOwned(ledger);
        })),
    } },
  }).executeStructuredPrompt(request(326));
  // Attach failure handlers before awaiting barriers.
  const secondSettled = secondRun.then(value => ({ value }), error => ({ error }));
  let firstContention;
  try {
    await boundedProbe(Promise.race([secondAtProvider.promise, secondRun]), "second provider");
    const firstRun = make({ ...proofOptions, lifecycle: {
      ...limits, deadline: recoveryOptions.deadline,
      accounting: { ...ownedAccounting, convert: recovery.convert,
        async finalize(ledger, deadline) {
          const result = await ownedAccounting.finalize(ledger, deadline);
          unlock = await lockSession(326);
          allowSecondFinalize.resolve();
          const pid = await boundedProbe(Promise.race([waitingFinalize.promise, secondRun]), "second finalize");
          const until = Date.now() + 5000;
          for (;;) {
            const blocked = await wire(until, conn => conn.query(
              "SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked", [pid]));
            if (blocked.rows[0].blocked) break;
            if (Date.now() >= until) throw new Error("second finalizer never waited on the session lock");
            await delay(20);
          }
          return result;
        },
      },
    } }).executeStructuredPrompt(request(326));
    firstContention = await boundedProbe(firstRun, "first lifecycle retry limit");
    const [strandedHold, waitingHold] = attempts.filter(a => a.request.cost_session_id === id(2,326)).reverse();
    assert.deepEqual(firstContention, { status: "incomplete", reason: "deadline",
      unresolved: [strandedHold.reservation_id, waitingHold.reservation_id].sort() });
    const callsBeforeSaturation = conversionAttempts.length;
    const saturation = await boundedProbe(blockedReconciler.reconcile(sessionFor(326)), "reconciler retry limit");
    assert.deepEqual(saturation.outcomes.sort((a,b) => a.reservationId.localeCompare(b.reservationId)),
      [{ reservationId: strandedHold.reservation_id, status: "unresolved", lastAttempt: { status: "incomplete", reason: "deadline" } },
        { reservationId: waitingHold.reservation_id, status: "orphan_hold" }]
        .sort((a,b) => a.reservationId.localeCompare(b.reservationId)));
    assert.equal(saturation.eligibleToClose, false);
    assert.equal(conversionAttempts.length - callsBeforeSaturation, 2);
    assert.equal(state(strandedHold), "1|0|0");
    assert.equal(state(waitingHold), "0|0|0");
    await checked(326, beforeContention, [5,39]);
  } finally {
    allowSecondFinalize.resolve();
    await unlock?.();
    unlock = undefined;
    await secondSettled;
  }
  assert.equal((await secondRun).status, "converted");
  await compareLifecycle("9(e)", 326, beforeContention, [10,78], "ACTIVE", {
    converted: attempts.filter(a => a.request.cost_session_id === id(2,326)),
  });

  const beforeCrash = await aggregate();
  const crashAfterCommit = new Error("fixture crash after finalize commit");
  const crashBeforeCommit = new Error("fixture crash before finalize");
  const crashing = (point, finalize) => make({ ...proofOptions, lifecycle: {
    ...limits, accounting: { ...ownedAccounting, finalize, convert() { assert.fail("conversion ran after a crash"); } },
  } }).executeStructuredPrompt(request(327)).then(
    () => assert.fail("crashed lifecycle returned a result"), error => assert.equal(error, point));
  await crashing(crashAfterCommit, async (ledger, deadline) => {
    await ownedAccounting.finalize(ledger, deadline);
    throw crashAfterCommit;
  });
  const committedCrash = attempts.at(-1);
  assert.equal(state(committedCrash), "1|0|0");
  await crashing(crashBeforeCommit, () => { throw crashBeforeCommit; });
  const unlinkedCrash = attempts.at(-1);
  assert.equal(started(unlinkedCrash), "1");
  assert.equal(state(unlinkedCrash), "0|0|0");
  await checked(327, beforeCrash, [5,39]);
  await compareLifecycle("9(f)", 327, beforeCrash, [5,39], "ACTIVE", {
    converted: [committedCrash], orphan_hold: [unlinkedCrash],
  });

  const beforeOverlap = await aggregate();
  const allStarted = Promise.withResolvers();
  const firstCommitted = Promise.withResolvers();
  const otherProviders = Promise.withResolvers();
  const lifecycleConversion = Promise.withResolvers();
  let overlapArrivals = 0;
  const overlapping = Array.from({ length: 3 }, (_, index) => make({
    ...proofOptions,
    async reply() {
      if (++overlapArrivals === 3) allStarted.resolve();
      await allStarted.promise;
      if (index !== 0) await otherProviders.promise;
      return { kind: "completed", response };
    },
    lifecycle: { ...limits, accounting: { ...ownedAccounting,
      async finalize(ledger, deadline) {
        const result = await ownedAccounting.finalize(ledger, deadline);
        if (index === 0) {
          firstCommitted.resolve(ledger.reservation_identity.reservation_id);
          await lifecycleConversion.promise;
        }
        return result;
      },
    } },
  }).executeStructuredPrompt(request(328)));
  const finishedOverlap = Promise.all(overlapping);
  const settledOverlap = Promise.allSettled(overlapping);
  try {
    const committedId = await boundedProbe(Promise.race([firstCommitted.promise, finishedOverlap]), "first overlap commit");
    const holds = attempts.filter(a => a.request.cost_session_id === id(2,328));
    await compareLifecycle("10 interleaved", 328, beforeOverlap, [5,39], "ACTIVE", {
      converted: holds.filter(h => h.reservation_id === committedId),
      orphan_hold: holds.filter(h => h.reservation_id !== committedId),
    });
  } finally {
    allStarted.resolve();
    otherProviders.resolve();
    lifecycleConversion.resolve();
    await settledOverlap;
  }
  const overlapResults = await finishedOverlap;
  assert(overlapResults.every(result => result.status === "converted"));
  assert.equal(new Set(overlapResults.map(result => result.result.ledger.call_id)).size, 3);
  await compareLifecycle("10 final", 328, beforeOverlap, [15,117], "ACTIVE", {
    converted: attempts.filter(a => a.request.cost_session_id === id(2,328)),
  });
  assert.equal(observed, observedBeforeProof, "E3-2 fixture never enables observer hooks");
  // M-1a: deliberately lose the Start adapter's database connection before
  // submitting Start. This is distinct from a lost commit acknowledgement.
  const beforeOutage = await aggregate();
  const beforeAuthority = pauseSnapshot();
  let outageSends = 0;
  await assert.rejects(make({
    ...proofOptions,
    beforeStart: () => wire(Date.now() + 5000, conn => conn.query("SELECT pg_terminate_backend(pg_backend_pid())")),
    reply() { outageSends++; return { kind: "completed", response }; },
  }).executeStructuredPrompt(request(329)), /terminating connection|closed|57P01|ECONNRESET/i);
  const outage = attempts.at(-1);
  assert.equal(outageSends, 0);
  assert.equal(started(outage), "0");
  assert.equal(state(outage), "0|0|0");
  assert.equal(holdCount(329), "1");
  assert.equal(pauseSnapshot(), beforeAuthority);
  await compareLifecycle("M-1a DB loss before Start", 329, beforeOutage, [0,0], "ACTIVE", { orphan_hold: [outage] });

  // The disposable DB has no schema at the expected name during this probe.
  // Restore it before reading back the persistent state.
  let absentSchemaSends = 0;
  sql("ALTER SCHEMA telemetry RENAME TO m1a_hidden_telemetry");
  try {
    await assert.rejects(make({ ...proofOptions,
      reply() { absentSchemaSends++; return { kind: "completed", response }; },
    }).executeStructuredPrompt(request(330)), error => error.sqlState === "3F000" || error.sqlState === "42883");
  } finally {
    sql("ALTER SCHEMA m1a_hidden_telemetry RENAME TO telemetry");
  }
  assert.equal(absentSchemaSends, 0);
  assert.equal(holdCount(330), "0");
  assert.equal(totals(330), "0|0");

  const legacyStart = performance.now();
  await original.executeStructuredPrompt(request(332));
  const legacyElapsed = performance.now() - legacyStart;
  assert.equal(holdCount(332), "0");
  assert.equal(totals(332), "5|39");

  const terminalBefore = observed;
  const beforeDuration = performance.now();
  const timing = await make(proofOptions).executeStructuredPrompt(request(331));
  const elapsed = performance.now() - beforeDuration;
  assert.equal(timing.status, "converted");
  assert.equal(state(attempts.at(-1)), "1|1|1");
  assert.equal(totals(331), "5|39");
  assert.equal(observed, terminalBefore);
  console.log(`M-1a fixture wall time: legacy ${legacyElapsed.toFixed(1)} ms, managed ${elapsed.toFixed(1)} ms, delta ${(elapsed - legacyElapsed).toFixed(1)} ms (one paired sample; no threshold)`);
  console.log("M-1a absence and pre-start connection loss: zero sends, no accounting effects");
  console.log("E2-3: connection fence, reset recovery, rollback, aggregate parity and 3 in-process finalizers");
  console.log("E2-2: post-commit conversion, deadlines, retry, unresolved and guarded close");
  console.log("Managed dispatch fixture X1–X9: gates, exact identity, commit fence, permit and outcomes");
} finally {
  try {
    await pool?.close();
    if (created) execFileSync("dropdb", ["--maintenance-db", source, "--force", database], { timeout: 15000 });
  } finally {
    execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-d", source], {
      input: `DROP ROLE IF EXISTS ${guardRole},sf_dispatch_writer_fixture,sf_dispatch_recovery_fixture;`, timeout: 10000,
    });
  }
}
