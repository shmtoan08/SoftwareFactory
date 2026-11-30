import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  buildPostgresPoolConfigFromEnv,
  PostgresControlPlaneRepository,
  PostgresRuntimePool,
  SoftwareFactoryControlPlaneStore,
} from "../src/index.ts";

const id = (kind, n) => `${kind}0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const project = id(1, 291);
const task = id(3, 291);
const session = id(2, 302);
const lease = id(4, 291);
const reservation = id(7, 302);
const attempt = id(8, 302);
const context = { currentProjectId: project, currentRole: "core_api_service", currentPrincipalId: "fixture" };
const accountingContext = { ...context, currentPrincipalId: "accounting" };
const input = {
  project_id: project, cost_session_id: session, task_id: task, stage: "fixture",
  provider: "anthropic", model: "fixture", prompt_id: "prompt", prompt_version: "1",
  prompt_sha256: "a".repeat(64), request_sha256: "b".repeat(64),
  estimated_input_tokens: 1, reserved_output_tokens: 0, actual_input_tokens: 1,
  actual_output_tokens: 0, estimated_cost_micro_usd: 1, actual_cost_micro_usd: 1,
  outcome: "ALLOWED", latency_ms: 0,
  reservation_identity: { reservation_id: reservation, attempt_id: attempt },
};

async function verifyVisibility(label, finalizeTransaction, convert, verifyState, afterCommit) {
  for (const commit of [false, true]) {
    const staged = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const rollback = new Error("fixture rollback");
    const writing = finalizeTransaction(async () => {
      staged.resolve();
      await finish.promise;
      if (!commit) throw rollback;
    });
    await Promise.race([staged.promise, writing]);
    try {
      assert.equal(await convert(), "unlinked", `${label}: conversion before commit`);
    } finally {
      finish.resolve();
      if (commit) await writing;
      else await assert.rejects(writing, error => error === rollback);
    }
    await verifyState(commit ? 1 : 0, 0);
    if (commit && afterCommit) await afterCommit();
    else assert.equal(await convert(), commit ? "converted" : "unlinked");
    await verifyState(commit ? 1 : 0, commit ? 1 : 0);
  }
  assert.equal(await convert(), "already_converted");
  console.log(`${label}: uncommitted link invisible; rollback and commit verified`);
}

const memoryAttempts = new Map([[reservation, {
  attemptId: attempt, costSessionId: session, taskId: task, pipelineSessionId: null, provider: "anthropic", model: "fixture",
}]]);
const memory = new SoftwareFactoryControlPlaneStore(undefined, {
  readStartedReservation: (p, r) => p === project ? memoryAttempts.get(r) : undefined,
  canConvert: (p, principal) => p === project && principal === "accounting",
});
await memory.withRlsTransaction({ ...context, currentRole: "system_admin_role" }, () => {
  memory.createProject({ project_id: project, slug: "fixture", name: "Fixture", repo_bare_path: "/unused", initial_main_commit_hash: "a".repeat(40) });
  memory.createTask({ project_id: project, task_id: task, title: "Fixture", task_contract: {}, base_main_commit_hash: "a".repeat(40) });
  memory.createCostSession({ project_id: project, task_id: task, cost_session_id: session,
    max_tokens_per_request: 10, max_cost_micro_usd_per_request: 10, session_token_budget: 10, session_cost_budget_micro_usd: 10 });
});
await verifyVisibility("memory",
  body => memory.withRlsTransaction(context, async () => { await memory.finalizeModelCallLedger(input); await body(); }),
  () => memory.withRlsTransaction(accountingContext, () => memory.convertDispatchAccounting(project, reservation)),
  (count, converted) => memory.withRlsTransaction(context, () => {
    assert.equal(memory.listModelCallLedgers({ cost_session_id: session }).length, count);
    assert.equal(memory.getCostSession(session).cost_used_micro_usd, count);
    if (converted === 0 && count === 0) assert.equal(memory.getCostSession(session).tokens_used_total, 0);
  }),
  async () => {
    const converted = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const rollback = new Error("conversion rollback");
    const first = memory.withRlsTransaction(accountingContext, async () => {
      assert.equal(await memory.convertDispatchAccounting(project, reservation), "converted");
      converted.resolve();
      await finish.promise;
      throw rollback;
    });
    await Promise.race([converted.promise, first]);
    let finished = false;
    const second = memory.withRlsTransaction(accountingContext, () =>
      memory.convertDispatchAccounting(project, reservation)).then(result => {
      finished = true;
      return result;
    });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(finished, false, "a concurrent conversion must wait for the owning transaction");
    } finally {
      finish.resolve();
      await assert.rejects(first, error => error === rollback);
    }
    assert.equal(await second, "converted");
  },
);

async function waitForFinalize({ finalize, conversions, commit, wait }) {
  const staged = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rollback = new Error("owner transaction rollback");
  const writing = finalize(async () => {
    staged.resolve();
    await release.promise;
    if (!commit) throw rollback;
  });
  await Promise.race([staged.promise, writing]);
  let finished = 0;
  const requests = conversions.map(convert => Promise.resolve().then(convert).then(result => {
    finished++;
    return result;
  }));
  // Attach a handler early so an unexpected failure remains observable after rollback.
  const outcomes = Promise.allSettled(requests);
  try {
    await wait();
    assert.equal(finished, 0, "conversion returned before the owning finalize transaction ended");
  } finally {
    release.resolve();
    if (commit) await writing;
    else await assert.rejects(writing, error => error === rollback);
    await outcomes;
  }
  for (const result of await outcomes) assert.deepEqual(result, { status: "fulfilled", value: "converted" });
}

const accountingWait = () => new Promise(resolve => setImmediate(resolve));
const amountInput = (sessionId, index, amount) => ({ ...input, cost_session_id: sessionId,
  actual_input_tokens: amount, actual_cost_micro_usd: amount,
  reservation_identity: { reservation_id: id(7,index), attempt_id: id(8,index) } });
const memoryConvert = index => memory.withRlsTransaction(accountingContext,
  () => memory.convertDispatchAccounting(project, id(7,index)));
const memoryTotals = sessionId => memory.withRlsTransaction(context, () => {
  const record = memory.getCostSession(sessionId);
  return [record.tokens_used_total, record.cost_used_micro_usd];
});
function registerMemoryHold(sessionId, index) {
  memoryAttempts.set(id(7,index), { ...memoryAttempts.get(reservation), costSessionId: sessionId, attemptId: id(8,index) });
}
function createMemorySession(sessionId) {
  return memory.withRlsTransaction(context, () =>
    memory.createCostSession({ project_id: project, task_id: task, cost_session_id: sessionId,
      max_tokens_per_request: 30, max_cost_micro_usd_per_request: 30, session_token_budget: 30, session_cost_budget_micro_usd: 30 }));
}

for (const [index, commit] of [[610,false],[620,true]]) {
  const sessionId = id(2,index);
  await createMemorySession(sessionId);
  registerMemoryHold(sessionId,index);
  registerMemoryHold(sessionId,index+1);
  await memory.finalizeModelCallLedger(amountInput(sessionId,index,commit ? 11 : 6));
  await waitForFinalize({
    finalize: body => memory.withRlsTransaction(context, async () => {
      if (!commit) {
        const record = memory.getCostSession(sessionId);
        memory.setInMap(memory.costSessions, sessionId, { ...record, status: "CLOSED" });
      }
      const result = await memory.finalizeModelCallLedger(amountInput(sessionId,index+1,6));
      assert.equal(result.session.cost_used_micro_usd, commit ? 17 : 6);
      await body();
    }),
    conversions: [() => memoryConvert(index)], commit, wait: accountingWait,
  });
  assert.deepEqual(await memoryTotals(sessionId), commit ? [17,17] : [6,6]);
  if (commit) assert.equal(await memoryConvert(index+1), "converted");
  else assert.equal(await memoryConvert(index+1), "unlinked");
}

const reentrantSession = id(2,640);
await createMemorySession(reentrantSession);
registerMemoryHold(reentrantSession,640);
registerMemoryHold(reentrantSession,641);
await memory.finalizeModelCallLedger(amountInput(reentrantSession,640,1));
await memory.withRlsTransaction(accountingContext, async () => {
  await memory.finalizeModelCallLedger(amountInput(reentrantSession,641,1));
  await memory.withRlsTransaction(accountingContext, async () => {
    assert.equal(await memory.convertDispatchAccounting(project,id(7,640)), "converted");
  });
});
assert.deepEqual(await memoryTotals(reentrantSession), [2,2]);
console.log("memory C1/C2/C4: rollback and commit visibility, same-transaction reentry");

const deadlineSession = id(2,650);
const independentSession = id(2,660);
for (const sessionId of [deadlineSession,independentSession]) await createMemorySession(sessionId);
registerMemoryHold(deadlineSession,650);
registerMemoryHold(deadlineSession,651);
registerMemoryHold(independentSession,660);
await memory.finalizeModelCallLedger(amountInput(deadlineSession,650,1));
await memory.finalizeModelCallLedger(amountInput(independentSession,660,1));
const deadlineReady = Promise.withResolvers();
const ownerDeadline = new AbortController();
const ownerExpired = new Error("owner deadline expired");
const owner = memory.withRlsTransaction(context, async () => {
  await memory.finalizeModelCallLedger(amountInput(deadlineSession,651,1));
  deadlineReady.resolve();
  await new Promise((resolve,reject) => ownerDeadline.signal.addEventListener("abort", () => reject(ownerExpired), { once: true }));
});
const ownerEnded = assert.rejects(owner, error => error === ownerExpired);
await Promise.race([deadlineReady.promise,owner]);
let waiterFinished = false;
const waiter = memoryConvert(650).then(result => {
  waiterFinished = true;
  return result;
});
try {
  assert.equal(await memoryConvert(660), "converted");
  assert.equal(waiterFinished, false);
} finally {
  ownerDeadline.abort();
  await ownerEnded;
}
assert.equal(await waiter, "converted");
assert.deepEqual(await memoryTotals(deadlineSession), [1,1]);

registerMemoryHold(independentSession,661);
await memory.finalizeModelCallLedger(amountInput(independentSession,661,1));
const clockFailure = new Error("conversion clock failure");
memory.setClock(() => { throw clockFailure; });
try {
  await assert.rejects(memoryConvert(661), error => error === clockFailure);
} finally {
  memory.setClock(() => new Date());
}
assert.equal(await memoryConvert(661), "converted");
console.log("memory C5–C7: independent session, owner deadline, error unlock");

const c3MemorySession = id(2,630);
await createMemorySession(c3MemorySession);
for (const index of [630,631,632]) registerMemoryHold(c3MemorySession,index);
const closeMemoryFixture = () => {
  const record = memory.getCostSession(c3MemorySession);
  memory.setInMap(memory.costSessions, c3MemorySession, { ...record, status: "CLOSED" });
};
await memory.withRlsTransaction(context, closeMemoryFixture);
for (const index of [630,631]) await memory.finalizeModelCallLedger(amountInput(c3MemorySession,index,6));
await waitForFinalize({
  finalize: body => memory.withRlsTransaction(context, async () => {
    closeMemoryFixture(); // Keep this finalize in the row-owning outer transaction.
    await memory.finalizeModelCallLedger(amountInput(c3MemorySession,632,4));
    await body();
  }),
  conversions: [() => memoryConvert(630), () => memoryConvert(631)],
  commit: true,
  wait: accountingWait,
});
assert.deepEqual(await memoryTotals(c3MemorySession), [12,12]);
assert.equal(await memoryConvert(632), "converted");
assert.deepEqual(await memoryTotals(c3MemorySession), [16,16]);
console.log("memory C3: both conversions wait; the newly committed hold converts last");

for (const [index,dimension] of [[670,"tokens_used_total"],[671,"cost_used_micro_usd"]]) {
  const sessionId = id(2,index);
  await createMemorySession(sessionId);
  registerMemoryHold(sessionId,index);
  await memory.finalizeModelCallLedger(amountInput(sessionId,index,6));
  await memory.withRlsTransaction(context, () => {
    const record = memory.getCostSession(sessionId);
    memory.setInMap(memory.costSessions, sessionId, { ...record, status: "CLOSED", [dimension]: 5 });
  });
  const before = await memoryTotals(sessionId);
  await assert.rejects(memoryConvert(index), /DISPATCH_ACCOUNTING_TOTALS_INCOMPLETE/);
  assert.deepEqual(await memoryTotals(sessionId), before);
  await memory.withRlsTransaction(context, () => {
    const record = memory.getCostSession(sessionId);
    memory.setInMap(memory.costSessions, sessionId, { ...record, [dimension]: 6 });
  });
  assert.equal(await memoryConvert(index), "converted");
  assert.deepEqual(await memoryTotals(sessionId), [6,6]);
}
console.log("memory: each totals dimension independently refuses a deficient applied flag");

const permutations = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
const actuals = [11,2,3];
async function verifyOrder(order, convertAt, totals) {
  let expected = 11;
  let booked = 0;
  for (const index of order) {
    assert.equal(await convertAt(index), "converted");
    expected += index === 0 ? 0 : actuals[index];
    booked += actuals[index];
    const state = await totals();
    assert.deepEqual(state, ["EXHAUSTED", expected, expected]);
    assert.ok(expected >= booked);
  }
  assert.equal(expected, 16);
}
for (const [group, order] of permutations.entries()) {
  const sessionId = id(2, 400 + group);
  await memory.withRlsTransaction(context, () =>
    memory.createCostSession({ project_id: project, task_id: task, cost_session_id: sessionId,
      max_tokens_per_request: 10, max_cost_micro_usd_per_request: 10, session_token_budget: 10, session_cost_budget_micro_usd: 10 }));
  const members = actuals.map((_, index) => 410 + group * 3 + index);
  for (const n of members) {
    memoryAttempts.set(id(7,n), { ...memoryAttempts.get(reservation), costSessionId: sessionId, attemptId: id(8,n) });
  }
  for (const [index, n] of members.entries()) {
    await memory.finalizeModelCallLedger({ ...input, cost_session_id: sessionId,
      actual_input_tokens: actuals[index], actual_cost_micro_usd: actuals[index],
      reservation_identity: { reservation_id: id(7,n), attempt_id: id(8,n) } });
  }
  await verifyOrder(order,
    index => memory.withRlsTransaction(accountingContext, () => memory.convertDispatchAccounting(project, id(7,members[index]))),
    () => memory.withRlsTransaction(context, () => {
      const current = memory.getCostSession(sessionId);
      return [current.status, current.tokens_used_total, current.cost_used_micro_usd];
    }),
  );
}
console.log("memory: all six conversion permutations reach totals 16");

const source = process.env.PGDATABASE;
assert(source);
const suffix = randomBytes(6).toString("hex");
const database = `sf_accounting_${suffix}`;
const fixtureRole = `sf_accounting_fixture_${suffix}`;
const dispatchOnly = `sf_dispatch_only_${suffix}`;
const accountingOnly = `sf_accounting_only_${suffix}`;
const args = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-d", database];
const sql = (statement) => execFileSync("psql", args, { input: statement, encoding: "utf8", timeout: 8000 }).trim();
let pool;
let created = false;
try {
  execFileSync("createdb", ["--maintenance-db", source, "--template", source, database], { timeout: 15000 });
  created = true;
  execFileSync("psql", [...args, "-v", "dispatch_concurrency_seed=1"], {
    input: readFileSync(new URL("./telemetry-dispatch-recovery.sql", import.meta.url)),
    timeout: 15000,
  });
  sql(`
    CREATE ROLE ${fixtureRole} LOGIN NOINHERIT;
    GRANT telemetry_cost_guard TO ${fixtureRole};
    INSERT INTO telemetry.service_projects SELECT oid,rolname,'${project}',capability
      FROM pg_roles CROSS JOIN (VALUES ('dispatch'),('accounting')) AS c(capability)
      WHERE rolname='${fixtureRole}';
    INSERT INTO model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,max_cost_micro_usd_per_request,
     session_token_budget,session_cost_budget_micro_usd) VALUES('${session}','${project}','${task}',10,10,10,10);
    SET SESSION AUTHORIZATION ${fixtureRole};
    SET ROLE telemetry_cost_guard;
    SELECT reservation_id FROM telemetry.reserve_dispatch_cost('${project}','${session}','${reservation}','${attempt}',
      '${id(9,302)}',1,'${lease}',1,1,0,1,'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64));
    RESET SESSION AUTHORIZATION;
    SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
    SET ROLE telemetry_dispatch_writer;
    SELECT telemetry.prepare_dispatch_attempt('${project}','${reservation}','${id(6,291)}','${task}','${lease}',
      1,'anthropic','fixture','prompt','1',repeat('a',64),'1');
    SELECT telemetry.start_dispatch_attempt('${project}','${attempt}','${lease}',1);
  `);
  sql(`
    CREATE ROLE ${dispatchOnly} LOGIN NOINHERIT;
    CREATE ROLE ${accountingOnly} LOGIN NOINHERIT;
    GRANT telemetry_cost_guard TO ${dispatchOnly},${accountingOnly};
    GRANT telemetry_dispatch_writer TO ${accountingOnly};
    INSERT INTO telemetry.service_projects
      SELECT oid,rolname,'${project}',CASE WHEN rolname='${dispatchOnly}' THEN 'dispatch' ELSE 'accounting' END
      FROM pg_roles WHERE rolname IN ('${dispatchOnly}','${accountingOnly}');
  `);
  const denies = (login, role, call) => {
    assert.equal(sql(`SET SESSION AUTHORIZATION ${login}; SET ROLE ${role};
      DO $$ BEGIN
        BEGIN PERFORM ${call}; RAISE EXCEPTION 'Expected permission denial';
        EXCEPTION WHEN insufficient_privilege THEN NULL; END;
      END $$;`), "");
  };
  denies(dispatchOnly, "telemetry_cost_guard", `telemetry.convert_dispatch_accounting('${project}','${reservation}')`);
  denies(accountingOnly, "telemetry_cost_guard", `telemetry.reserve_dispatch_cost('${project}','${session}','${reservation}',
    '${attempt}','${id(9,302)}',1,'${lease}',1,1,0,1,'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64))`);
  denies(accountingOnly, "telemetry_dispatch_writer", `telemetry.prepare_dispatch_attempt('${project}','${reservation}',
    '${id(6,291)}','${task}','${lease}',1,'anthropic','fixture','prompt','1',repeat('a',64),'1')`);
  denies(accountingOnly, "telemetry_dispatch_writer", `telemetry.start_dispatch_attempt('${project}','${attempt}','${lease}',1)`);
  assert.equal(sql(`
    SELECT p.proname,r.rolcanlogin,p.prosecdef,p.proconfig,
      (SELECT string_agg(grantee_role.rolname, ',' ORDER BY grantee_role.rolname)
       FROM aclexplode(p.proacl) acl JOIN pg_roles grantee_role ON grantee_role.oid=acl.grantee
       WHERE acl.grantee<>p.proowner AND acl.privilege_type='EXECUTE'),
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE')
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
    WHERE n.nspname='telemetry' AND p.proname IN ('convert_dispatch_accounting','link_dispatch_accounting')
    ORDER BY p.proname;`), [
    "convert_dispatch_accounting|f|t|{search_path=pg_catalog}|telemetry_cost_guard|f",
    "link_dispatch_accounting|f|t|{search_path=pg_catalog}|app_runtime|f",
  ].join("\n"));
  assert.equal(sql(`
    SELECT has_column_privilege('telemetry_accounting_conversion_owner','model_cost_sessions','tokens_used_total','UPDATE'),
      has_column_privilege('telemetry_accounting_conversion_owner','model_cost_sessions','cost_used_micro_usd','UPDATE'),
      has_column_privilege('telemetry_accounting_conversion_owner','model_cost_sessions','status','UPDATE'),
      has_table_privilege('telemetry_accounting_conversion_owner','telemetry.dispatch_events','INSERT'),
      has_table_privilege('app_runtime','telemetry.accounting_links','INSERT,UPDATE,DELETE');`), "t|t|f|f|f");
  pool = new PostgresRuntimePool(buildPostgresPoolConfigFromEnv({ ...process.env, PGDATABASE: database }));
  const pg = new PostgresControlPlaneRepository(pool);
  // 75′ documents the call-site trust boundary. The foreign ledger is committed
  // in another transaction after the finalize-entry snapshot would be pinned.
  const foreignCall = id(1,390);
  const insertForeign = `
    INSERT INTO model_call_ledgers(call_id,project_id,cost_session_id,task_id,stage,provider,model,prompt_id,prompt_version,
      prompt_sha256,request_sha256,estimated_input_tokens,reserved_output_tokens,actual_input_tokens,actual_output_tokens,
      actual_total_tokens,estimated_cost_micro_usd,actual_cost_micro_usd,status)
    VALUES('${foreignCall}','${project}','${session}','${task}','fixture','anthropic','fixture','prompt','1',repeat('a',64),
      repeat('b',64),1,0,1,0,1,1,1,'ALLOWED');`;
  await pool.withRlsTransaction(context, async conn => {
    const snapshot = (await conn.query("SELECT txid_current_snapshot()::text AS snapshot")).rows[0].snapshot;
    sql(insertForeign);
    const link = await conn.query("SELECT telemetry.link_dispatch_accounting($1,$2,$3,false,$4) AS linked",
      [reservation,attempt,foreignCall,snapshot]);
    assert.equal(link.rows[0].linked, true, "known trust boundary: direct role SQL can select a matching ledger");
  });
  await assert.rejects(pg.finalizeModelCallLedger(input), error => error.sqlState === "23505");
  assert.equal(sql(`SELECT count(*) FROM model_call_ledgers WHERE cost_session_id='${session}';`), "1");
  sql(`DELETE FROM telemetry.accounting_links WHERE reservation_id='${reservation}';`);
  await assert.rejects(pool.withRlsTransaction(context, async conn => {
    const snapshot = (await conn.query("SELECT txid_current_snapshot()::text AS snapshot")).rows[0].snapshot;
    await conn.query("SELECT telemetry.link_dispatch_accounting($1,$2,$3,false,$4)",
      [reservation,attempt,foreignCall,snapshot]);
  }), /DISPATCH_ACCOUNTING_LINK_INVALID/);
  sql(`DELETE FROM model_call_ledgers WHERE call_id='${foreignCall}';`);
  const rollbackKnownLimit = new Error("rollback known trust-boundary fixture");
  await assert.rejects(pool.withRlsTransaction(context, async conn => {
    await conn.query(insertForeign);
    const snapshot = (await conn.query("SELECT txid_current_snapshot()::text AS snapshot")).rows[0].snapshot;
    const result = await conn.query("SELECT telemetry.link_dispatch_accounting($1,$2,$3,false,$4) AS linked",
      [reservation,attempt,foreignCall,snapshot]);
    assert.equal(result.rows[0].linked, true, "known trust boundary: a pre-existing ledger of this transaction can match");
    throw rollbackKnownLimit;
  }), error => error === rollbackKnownLimit);
  assert.equal(sql(`SELECT count(*) FROM model_call_ledgers WHERE call_id='${foreignCall}';`), "0");


  sql(`CREATE TABLE public.accounting_savepoint_fixture(id int);
    GRANT INSERT ON public.accounting_savepoint_fixture TO app_runtime;`);
  const observations = [];
  const query = pool.queryInActiveTx.bind(pool);
  const inspect = async (conn) => {
    await conn.query("RESET ROLE");
    try {
      const result = await conn.query(`
        SELECT (SELECT count(*) FROM model_call_ledgers WHERE cost_session_id=$1) AS ledgers,
          (SELECT count(*) FROM telemetry.accounting_links WHERE reservation_id=$2) AS links,
          (SELECT call_id FROM telemetry.accounting_links WHERE reservation_id=$2) AS linked_call,
          cost_used_micro_usd AS cost, tokens_used_total AS tokens
        FROM model_cost_sessions WHERE cost_session_id=$1`, [session, reservation]);
      return result.rows[0];
    } finally {
      await conn.query("SET LOCAL ROLE app_runtime");
    }
  };
  const checkEmpty = (state, cost = 0) => {
    assert.equal(Number(state.ledgers), 0);
    assert.equal(Number(state.links), 0);
    assert.equal(Number(state.cost), cost);
    assert.equal(Number(state.tokens), cost);
  };
  for (const schedule of [false, true]) {
    for (const scenario of ["clean", "written", "nested", "after-capture", "reopened"]) {
      try {
        await pool.withRlsTransaction(context, async conn => {
          if (scenario !== "after-capture") await conn.query("SAVEPOINT probe");
          if (scenario === "written" || scenario === "nested" || scenario === "reopened") {
            await conn.query("INSERT INTO public.accounting_savepoint_fixture VALUES (1)");
          }
          if (scenario === "nested") {
            await conn.query("SAVEPOINT child");
          } else if (scenario === "reopened") {
            await conn.query("ROLLBACK TO SAVEPOINT probe");
            await conn.query("RELEASE SAVEPOINT probe");
            await conn.query("SAVEPOINT probe");
          }
          const target = scenario === "nested" ? "child" : "probe";
          pool.queryInActiveTx = async (statement, params) => {
            if (schedule && statement.startsWith("SELECT txid_current_snapshot()")) sql("SELECT txid_current();");
            const result = await query(statement, params);
            if (scenario === "after-capture" && statement.startsWith("SELECT txid_current_snapshot()")) {
              await conn.query("SAVEPOINT probe");
            }
            return result;
          };
          let finalized;
          try {
            finalized = await pg.finalizeModelCallLedger(input);
          } catch (error) {
            assert.match(error.message, /DISPATCH_ACCOUNTING_LINK_INVALID/);
          }
          if (finalized) {
            const state = await inspect(conn);
            assert.equal(Number(state.ledgers), 1);
            assert.equal(Number(state.links), 1);
            assert.equal(state.linked_call, finalized.ledger.call_id);
          }
          await conn.query(`ROLLBACK TO SAVEPOINT ${target}`);
          checkEmpty(await inspect(conn));
          observations.push(`${scenario}/${schedule ? "advanced" : "quiet"}=${finalized ? "accepted" : "rejected"}`);
        });
      } finally {
        pool.queryInActiveTx = query;
      }
    }
  }
  console.log("savepoint observations:", observations.join(", "));

  const rollbackLimit = new Error("rollback test fixture");
  const { reservation_identity: _enrollment, ...ordinaryInput } = input;
  for (const finalizeInput of [input, ordinaryInput]) {
    try {
      await assert.rejects(pool.withRlsTransaction(context, async conn => {
        pool.queryInActiveTx = async (statement, params) => {
          const result = await query(statement, params);
          if (statement.includes("UPDATE model_cost_sessions")) await conn.query("SAVEPOINT after_totals");
          return result;
        };
        await pg.finalizeModelCallLedger(finalizeInput);
        await conn.query("ROLLBACK TO SAVEPOINT after_totals");
        checkEmpty(await inspect(conn), 1);
        throw rollbackLimit;
      }), error => error === rollbackLimit);
    } finally {
      pool.queryInActiveTx = query;
    }
  }
  console.log("100′/103: totals persist after rollback of the pair, including ordinary finalize");
  // Preserve the over-count fixture across commit and check admission using the real authority.
  try {
    await pool.withRlsTransaction(context, async conn => {
      pool.queryInActiveTx = async (statement, params) => {
        const result = await query(statement, params);
        if (statement.includes("UPDATE model_cost_sessions")) await conn.query("SAVEPOINT after_totals");
        return result;
      };
      await pg.finalizeModelCallLedger(input);
      await conn.query("ROLLBACK TO SAVEPOINT after_totals");
      checkEmpty(await inspect(conn), 1);
    });
  } finally {
    pool.queryInActiveTx = query;
  }
  const tryNine = (n) => sql(`SET SESSION AUTHORIZATION ${fixtureRole}; SET ROLE telemetry_cost_guard;
    SELECT coalesce(reservation_id::text,'blocked') FROM telemetry.reserve_dispatch_cost(
      '${project}','${session}','${id(7,n)}','${id(8,n)}','${id(9,n)}',1,'${lease}',1,9,0,9,
      'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64));`);
  assert.equal(tryNine(308), "blocked");
  assert.equal(sql(`SELECT count(*) FROM telemetry.accounting_links WHERE reservation_id='${reservation}';`), "0");
  sql(`DELETE FROM model_call_ledgers WHERE cost_session_id='${session}' AND status='BLOCKED_PREFLIGHT';
    UPDATE model_cost_sessions SET tokens_used_total=0,cost_used_micro_usd=0 WHERE cost_session_id='${session}';`);
  assert.equal(tryNine(309), id(7,309));
  console.log("104: the known surplus causes earlier Reserve denial");
  await verifyVisibility(`PostgreSQL ${sql("SHOW server_version;")}`,
    body => pg.withRlsTransaction(context, async () => { await pg.finalizeModelCallLedger(input); await body(); }),
    () => sql(`SET statement_timeout='1500ms'; SET SESSION AUTHORIZATION ${fixtureRole}; SET ROLE telemetry_cost_guard;
      SELECT telemetry.convert_dispatch_accounting('${project}','${reservation}');`),
    (count, converted) => assert.equal(sql(`
      SELECT (SELECT count(*) FROM model_call_ledgers WHERE cost_session_id='${session}'),
       (SELECT count(*) FROM telemetry.accounting_links WHERE reservation_id='${reservation}'),
       (SELECT count(*) FROM telemetry.accounting_links WHERE reservation_id='${reservation}' AND converted_at IS NOT NULL),
       cost_used_micro_usd FROM model_cost_sessions WHERE cost_session_id='${session}';`), `${count}|${count}|${converted}|${count}`),
  );
  const exhaustedSession = id(2, 303);
  const admitted = [311, 312, 313];
  sql(`INSERT INTO model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,max_cost_micro_usd_per_request,
    session_token_budget,session_cost_budget_micro_usd) VALUES('${exhaustedSession}','${project}','${task}',10,10,10,10);`);
  for (const n of admitted) {
    assert.equal(sql(`SET SESSION AUTHORIZATION ${fixtureRole}; SET ROLE telemetry_cost_guard;
      SELECT reservation_id FROM telemetry.reserve_dispatch_cost('${project}','${exhaustedSession}','${id(7,n)}','${id(8,n)}',
        '${id(9,n)}',1,'${lease}',1,1,0,1,'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64));`), id(7,n));
    sql(`SET SESSION AUTHORIZATION sf_dispatch_writer_fixture; SET ROLE telemetry_dispatch_writer;
      SELECT telemetry.prepare_dispatch_attempt('${project}','${id(7,n)}','${id(6,291)}','${task}','${lease}',1,
        'anthropic','fixture','prompt','1',repeat('a',64),'1');
      SELECT telemetry.start_dispatch_attempt('${project}','${id(8,n)}','${lease}',1);`);
  }
  const finalizeExhausting = (n, actual) => pg.finalizeModelCallLedger({ ...input, cost_session_id: exhaustedSession,
    actual_input_tokens: actual, actual_cost_micro_usd: actual,
    reservation_identity: { reservation_id: id(7,n), attempt_id: id(8,n) } });
  const inspectAutonomous = () => sql(`SELECT
    (SELECT count(*) FROM model_call_ledgers WHERE cost_session_id='${exhaustedSession}'),
    (SELECT count(*) FROM telemetry.accounting_links WHERE reservation_id='${id(7,311)}'),
    cost_used_micro_usd FROM model_cost_sessions WHERE cost_session_id='${exhaustedSession}';`);
  try {
    pool.queryInActiveTx = (statement, params) => statement.startsWith("SELECT telemetry.link_dispatch_accounting")
      ? query("SELECT 1/0")
      : query(statement, params);
    await assert.rejects(pool.withRlsTransaction(context, () => finalizeExhausting(311,11)), /division by zero/);
  } finally {
    pool.queryInActiveTx = query;
  }
  assert.equal(inspectAutonomous(), "0|0|0");
  await pool.withRlsTransaction(context, async conn => {
    await conn.query("SAVEPOINT caller");
    const result = await finalizeExhausting(311,11);
    assert.equal(result.session.status, "EXHAUSTED");
    await conn.query("ROLLBACK TO SAVEPOINT caller");
  });
  assert.equal(inspectAutonomous(), "1|1|11");
  for (const [n, actual] of [[312,2],[313,3]]) {
    const result = await finalizeExhausting(n,actual);
    assert.equal(result.session.status, "EXHAUSTED");
    assert.equal(result.session.cost_used_micro_usd, 11);
  }
  const convertSql = n => `SET SESSION AUTHORIZATION ${fixtureRole}; SET ROLE telemetry_cost_guard;
    SELECT telemetry.convert_dispatch_accounting('${project}','${id(7,n)}');`;
  function seedConcurrentSession(sessionId, members) {
    sql(`INSERT INTO model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,max_cost_micro_usd_per_request,
      session_token_budget,session_cost_budget_micro_usd) VALUES('${sessionId}','${project}','${task}',30,30,30,30);`);
    for (const index of members) {
      assert.equal(sql(`SET SESSION AUTHORIZATION ${fixtureRole}; SET ROLE telemetry_cost_guard;
        SELECT reservation_id FROM telemetry.reserve_dispatch_cost('${project}','${sessionId}','${id(7,index)}','${id(8,index)}',
          '${id(9,index)}',1,'${lease}',1,1,0,1,'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64));`), id(7,index));
      sql(`SET SESSION AUTHORIZATION sf_dispatch_writer_fixture; SET ROLE telemetry_dispatch_writer;
        SELECT telemetry.prepare_dispatch_attempt('${project}','${id(7,index)}','${id(6,291)}','${task}','${lease}',1,
          'anthropic','fixture','prompt','1',repeat('a',64),'1');
        SELECT telemetry.start_dispatch_attempt('${project}','${id(8,index)}','${lease}',1);`);
    }
  }
  const convertConcurrently = index => execFileAsync("psql", [...args, "-c", convertSql(index)], { timeout: 8000 })
    .then(result => result.stdout.trim());
  function waitForPostgresLocks(count) {
    return (async () => {
      for (let probe = 0; probe < 20; probe++) {
        const waiting = Number(sql(`SELECT count(*) FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'
            AND query LIKE '%SELECT telemetry.convert_dispatch_accounting%';`));
        if (waiting >= count) return;
        await new Promise(resolve => setTimeout(resolve,50));
      }
      assert.fail("conversion did not reach the PostgreSQL session lock");
    })();
  }
  const pgTotals = sessionId => sql(`SELECT tokens_used_total,cost_used_micro_usd FROM model_cost_sessions
    WHERE cost_session_id='${sessionId}';`);
  for (const [index, commit] of [[610,false],[620,true]]) {
    const sessionId = id(2,index);
    seedConcurrentSession(sessionId,[index,index+1]);
    await pg.finalizeModelCallLedger(amountInput(sessionId,index,commit ? 11 : 6));
    await waitForFinalize({
      finalize: body => pool.withRlsTransaction(context, async conn => {
        if (!commit) {
          await conn.query("UPDATE model_cost_sessions SET status='CLOSED' WHERE cost_session_id=$1",[sessionId]);
        }
        const result = await pg.finalizeModelCallLedger(amountInput(sessionId,index+1,6));
        assert.equal(result.session.cost_used_micro_usd, commit ? 17 : 6);
        await body();
      }),
      conversions: [() => convertConcurrently(index)], commit,
      wait: () => waitForPostgresLocks(1),
    });
    assert.equal(pgTotals(sessionId), commit ? "17|17" : "6|6");
    assert.equal(sql(convertSql(index+1)), commit ? "converted" : "unlinked");
  }

  for (const [index,dimension] of [[670,"tokens_used_total"],[671,"cost_used_micro_usd"]]) {
    const sessionId = id(2,index);
    seedConcurrentSession(sessionId,[index]);
    await pg.finalizeModelCallLedger(amountInput(sessionId,index,6));
    sql(`UPDATE model_cost_sessions SET status='CLOSED',${dimension}=5 WHERE cost_session_id='${sessionId}';`);
    const before = pgTotals(sessionId);
    await assert.rejects(convertConcurrently(index), /DISPATCH_ACCOUNTING_TOTALS_INCOMPLETE/);
    assert.equal(pgTotals(sessionId), before);
    assert.equal(sql(`SELECT (converted_at IS NULL) FROM telemetry.accounting_links WHERE reservation_id='${id(7,index)}';`), "t");
    assert.equal(sql(`SELECT count(*) FROM telemetry.dispatch_reservation_releases WHERE reservation_id='${id(7,index)}';`), "0");
    sql(`UPDATE model_cost_sessions SET ${dimension}=6 WHERE cost_session_id='${sessionId}';`);
    assert.equal(await convertConcurrently(index), "converted");
    assert.equal(pgTotals(sessionId), "6|6");
  }
  console.log("PostgreSQL: each totals dimension independently refuses a deficient applied flag");

  const c3Session = id(2,630);
  seedConcurrentSession(c3Session,[630,631,632]);
  sql(`UPDATE model_cost_sessions SET status='CLOSED' WHERE cost_session_id='${c3Session}';`);
  for (const index of [630,631]) await pg.finalizeModelCallLedger(amountInput(c3Session,index,6));
  await waitForFinalize({
    finalize: body => pool.withRlsTransaction(context, async conn => {
      await conn.query("SELECT cost_session_id FROM model_cost_sessions WHERE cost_session_id=$1 FOR UPDATE",[c3Session]);
      await pg.finalizeModelCallLedger(amountInput(c3Session,632,4));
      await body();
    }),
    conversions: [() => convertConcurrently(630), () => convertConcurrently(631)],
    commit: true, wait: () => waitForPostgresLocks(2),
  });
  assert.equal(pgTotals(c3Session), "12|12");
  assert.equal(sql(convertSql(632)), "converted");
  assert.equal(pgTotals(c3Session), "16|16");
  console.log("PostgreSQL C1–C3: owner rollback and commit, two waiting conversions, totals 16");
  assert.equal(sql(convertSql(311)), "converted");
  const concurrent = await Promise.all([312,313].map(n => execFileAsync("psql", [...args, "-c", convertSql(n)], { timeout: 8000 })));
  assert.deepEqual(concurrent.map(result => result.stdout.trim()), ["converted", "converted"]);
  assert.equal(sql(`SELECT status,tokens_used_total,cost_used_micro_usd FROM model_cost_sessions
    WHERE cost_session_id='${exhaustedSession}';`), "EXHAUSTED|16|16");
  assert.equal(sql(`SELECT count(*) FROM telemetry.dispatch_reservation_releases WHERE reservation_id IN
    ('${id(7,311)}','${id(7,312)}','${id(7,313)}');`), "3");
  console.log("concurrent final conversions: both retired, totals 16");

  for (const [group, order] of permutations.entries()) {
    const sessionId = id(2, 500 + group);
    const members = actuals.map((_, index) => 510 + group * 3 + index);
    sql(`INSERT INTO model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,max_cost_micro_usd_per_request,
      session_token_budget,session_cost_budget_micro_usd) VALUES('${sessionId}','${project}','${task}',10,10,10,10);`);
    for (const n of members) {
      assert.equal(sql(`SET SESSION AUTHORIZATION ${fixtureRole}; SET ROLE telemetry_cost_guard;
        SELECT reservation_id FROM telemetry.reserve_dispatch_cost('${project}','${sessionId}','${id(7,n)}','${id(8,n)}',
          '${id(9,n)}',1,'${lease}',1,1,0,1,'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64));`), id(7,n));
      sql(`SET SESSION AUTHORIZATION sf_dispatch_writer_fixture; SET ROLE telemetry_dispatch_writer;
        SELECT telemetry.prepare_dispatch_attempt('${project}','${id(7,n)}','${id(6,291)}','${task}','${lease}',1,
          'anthropic','fixture','prompt','1',repeat('a',64),'1');
        SELECT telemetry.start_dispatch_attempt('${project}','${id(8,n)}','${lease}',1);`);
    }
    for (const [index, n] of members.entries()) {
      await pg.finalizeModelCallLedger({ ...input, cost_session_id: sessionId,
        actual_input_tokens: actuals[index], actual_cost_micro_usd: actuals[index],
        reservation_identity: { reservation_id: id(7,n), attempt_id: id(8,n) } });
    }
    await verifyOrder(order,
      index => sql(convertSql(members[index])),
      () => {
        const [status,tokens,cost] = sql(`SELECT status,tokens_used_total,cost_used_micro_usd FROM model_cost_sessions
          WHERE cost_session_id='${sessionId}';`).split("|");
        return [status,Number(tokens),Number(cost)];
      },
    );
  }
  console.log("PostgreSQL: all six conversion permutations reach totals 16");

} finally {
  await pool?.close();
  if (created) execFileSync("dropdb", ["--maintenance-db", source, "--force", database], { timeout: 15000 });
  execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-d", source], {
    input: `DROP ROLE IF EXISTS ${fixtureRole}, ${dispatchOnly}, ${accountingOnly}, sf_dispatch_writer_fixture, sf_dispatch_recovery_fixture;`, timeout: 10000,
  });
}
