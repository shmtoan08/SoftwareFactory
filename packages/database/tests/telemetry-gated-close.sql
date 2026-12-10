\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.expect_failure(command text, code text, reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 BEGIN EXECUTE command;
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE=code AND (reason IS NULL OR SQLERRM=reason) THEN RETURN; END IF;
  RAISE;
 END;
 RAISE EXCEPTION 'Expected % %: %',code,reason,command;
END $$;

INSERT INTO public.projects(project_id,slug,name,repo_bare_path)
 VALUES('10000000-0000-0000-0000-000000000381','m2-fixture','M2','/unused');
INSERT INTO public.tasks(task_id,project_id,title,task_contract_json,status,base_main_commit_hash)
 VALUES('30000000-0000-0000-0000-000000000381','10000000-0000-0000-0000-000000000381','fixture','{}','Ready',repeat('a',40));
INSERT INTO public.model_cost_sessions(cost_session_id,project_id,task_id,max_tokens_per_request,
 max_cost_micro_usd_per_request,session_token_budget,session_cost_budget_micro_usd,tokens_used_total,cost_used_micro_usd)
 VALUES('20000000-0000-0000-0000-000000000381','10000000-0000-0000-0000-000000000381','30000000-0000-0000-0000-000000000381',10,10,100,100,4,6);
INSERT INTO public.task_leases(lease_id,project_id,task_id,attempt_no,lease_epoch,worker_id,status,task_execution_idempotency_key,expires_at)
 VALUES('40000000-0000-0000-0000-000000000381','10000000-0000-0000-0000-000000000381','30000000-0000-0000-0000-000000000381',
  1,1,'fixture','ACTIVE',repeat('a',64),clock_timestamp()+interval '1 hour');
UPDATE public.tasks SET status='ExecutingInTarget',active_lease_id='40000000-0000-0000-0000-000000000381',active_lease_epoch=1
 WHERE task_id='30000000-0000-0000-0000-000000000381';
INSERT INTO telemetry.cohort_manifests VALUES(
 '50000000-0000-0000-0000-000000000381','10000000-0000-0000-0000-000000000381',repeat('a',64),'1','S',1,1,
 false,false,false,false,false,'fixture',clock_timestamp(),repeat('a',40),'1');
INSERT INTO telemetry.lifecycles(lifecycle_id,project_id,task_id,manifest_id) VALUES(
 '60000000-0000-0000-0000-000000000381','10000000-0000-0000-0000-000000000381',
 '30000000-0000-0000-0000-000000000381','50000000-0000-0000-0000-000000000381');
INSERT INTO telemetry.lifecycle_events(event_id,project_id,lifecycle_id,sequence,kind,service_actor_ref,event_digest)
 VALUES(gen_random_uuid(),'10000000-0000-0000-0000-000000000381','60000000-0000-0000-0000-000000000381',1,'OPEN','fixture',repeat('a',64));
CREATE ROLE sf_close_operator LOGIN NOINHERIT;
CREATE ROLE sf_close_writer LOGIN NOINHERIT;
CREATE ROLE sf_close_gate_custodian LOGIN NOINHERIT;
GRANT telemetry_operator TO sf_close_operator;
GRANT telemetry_dispatch_writer TO sf_close_writer;
GRANT telemetry_close_gate_admin TO sf_close_gate_custodian;
INSERT INTO telemetry.service_projects
 SELECT oid,rolname,'10000000-0000-0000-0000-000000000381',
 CASE rolname WHEN 'sf_close_operator' THEN 'operator' ELSE 'dispatch' END
 FROM pg_roles WHERE rolname IN ('sf_close_operator','sf_close_writer');

-- IDs come from the independent plan, before either Prepare or journal reads.
CREATE TEMP TABLE m2_plan(id uuid PRIMARY KEY);
INSERT INTO m2_plan VALUES ('80000000-0000-0000-0000-000000000381'),('80000000-0000-0000-0000-000000000382');
INSERT INTO telemetry.dispatch_reservations(project_id,reservation_id,attempt_id,logical_invocation_id,attempt_ordinal,
 cost_session_id,reserved_tokens,reserved_micro_usd,expires_at,lease_id,lease_epoch)
 SELECT '10000000-0000-0000-0000-000000000381',('7'||substr(id::text,2))::uuid,id,gen_random_uuid(),1,
 '20000000-0000-0000-0000-000000000381',2,3,clock_timestamp()+interval '1 hour','40000000-0000-0000-0000-000000000381',1
 FROM m2_plan;
GRANT SELECT ON m2_plan TO telemetry_dispatch_writer;
SET SESSION AUTHORIZATION sf_close_writer;
SET ROLE telemetry_dispatch_writer;
SELECT telemetry.prepare_dispatch_attempt('10000000-0000-0000-0000-000000000381',('7'||substr(id::text,2))::uuid,
 '60000000-0000-0000-0000-000000000381','30000000-0000-0000-0000-000000000381','40000000-0000-0000-0000-000000000381',
 1,'anthropic','fixture','prompt','1',repeat('a',64),'1') FROM m2_plan;
SELECT telemetry.start_dispatch_attempt('10000000-0000-0000-0000-000000000381',id,'40000000-0000-0000-0000-000000000381',1)
 FROM m2_plan;
RESET SESSION AUTHORIZATION;

INSERT INTO public.model_call_ledgers(call_id,project_id,cost_session_id,task_id,stage,provider,model,prompt_id,prompt_version,
 prompt_sha256,request_sha256,estimated_input_tokens,reserved_output_tokens,estimated_cost_micro_usd,status,
 actual_input_tokens,actual_output_tokens,actual_total_tokens,actual_cost_micro_usd)
 SELECT ('a'||substr(id::text,2))::uuid,'10000000-0000-0000-0000-000000000381','20000000-0000-0000-0000-000000000381',
 '30000000-0000-0000-0000-000000000381','fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64),1,1,3,'ALLOWED',1,1,2,3
 FROM m2_plan;
INSERT INTO telemetry.invocations(invocation_id,project_id,cost_session_id,task_id,binding_state,binding_reason,provider,model,
 prompt_id,prompt_version,prompt_hmac_ref,key_version,mapping_id,binding_digest)
 SELECT ('b'||substr(id::text,2))::uuid,'10000000-0000-0000-0000-000000000381','20000000-0000-0000-0000-000000000381',
 '30000000-0000-0000-0000-000000000381','CALL_ONLY','execution-authority-unavailable','anthropic','fixture',
 'prompt','1',repeat('a',64),'1','UNVERIFIED',repeat('b',64) FROM m2_plan;
INSERT INTO telemetry.settlements(project_id,invocation_id,ledger_call_id,ledger_outcome,settlement_digest)
 SELECT '10000000-0000-0000-0000-000000000381',('b'||substr(id::text,2))::uuid,('a'||substr(id::text,2))::uuid,'ALLOWED',repeat('c',64) FROM m2_plan;
INSERT INTO telemetry.accounting_links(project_id,reservation_id,attempt_id,call_id,totals_applied,converted_at)
 SELECT '10000000-0000-0000-0000-000000000381',('7'||substr(id::text,2))::uuid,id,('a'||substr(id::text,2))::uuid,true,clock_timestamp() FROM m2_plan;
INSERT INTO telemetry.dispatch_reservation_releases(project_id,reservation_id,actor_ref,released_at)
 SELECT '10000000-0000-0000-0000-000000000381',('7'||substr(id::text,2))::uuid,'fixture',clock_timestamp() FROM m2_plan;

-- Synthetic certificates represent the fixture trust boundary of 0037.
-- The existing settlement service suite independently checks HMAC verification.
SET SESSION AUTHORIZATION sf_close_writer;
SET ROLE telemetry_dispatch_writer;
SELECT telemetry.record_dispatch_verification('10000000-0000-0000-0000-000000000381',
 ('7'||substr(id::text,2))::uuid,id,('a'||substr(id::text,2))::uuid) FROM m2_plan;
SELECT telemetry.settle_dispatch_attempt(('7'||substr(id::text,2))::uuid,id) FROM m2_plan;
RESET SESSION AUTHORIZATION;

CREATE FUNCTION pg_temp.fixture_scope() RETURNS telemetry.close_dispatch_scope
LANGUAGE sql SET search_path=pg_catalog AS $$
 SELECT ROW('10000000-0000-0000-0000-000000000381','60000000-0000-0000-0000-000000000381',
 '40000000-0000-0000-0000-000000000381','1',statement_timestamp(),
 ARRAY['80000000-0000-0000-0000-000000000381','80000000-0000-0000-0000-000000000382']::uuid[])::telemetry.close_dispatch_scope
$$;

CREATE FUNCTION pg_temp.reject_gated(reason text, request telemetry.close_dispatch_scope DEFAULT pg_temp.fixture_scope()) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pg_temp.expect_failure(format('SELECT telemetry.close_lifecycle_gated(%L::telemetry.close_dispatch_scope,''success'')',request),
 '23514',reason);
END $$;
CREATE FUNCTION pg_temp.reject_legacy() RETURNS void LANGUAGE sql AS $$
 SELECT pg_temp.expect_failure(
   'SELECT telemetry.close_lifecycle(''10000000-0000-0000-0000-000000000381'',''60000000-0000-0000-0000-000000000381'',''success'')',
   '23514','Lifecycle coverage authority unavailable')
$$;

-- 5b and 5h: neither mapping nor independent terminal workflow is seeded.
-- Changing the independent source after materializing a typed input and reading
-- the journal cannot change that value or its evaluation.
DO $$
DECLARE frozen telemetry.close_dispatch_scope := pg_temp.fixture_scope(); changed telemetry.close_dispatch_scope;
BEGIN
 SELECT array_agg(id ORDER BY id) INTO frozen.expected_attempt_ids FROM m2_plan;
 PERFORM 1 FROM telemetry.dispatch_events WHERE kind='DISPATCH_STARTED';
 DELETE FROM m2_plan WHERE id='80000000-0000-0000-0000-000000000382';
 PERFORM telemetry.assert_dispatch_close_complete(frozen);
 changed:=frozen;
 SELECT array_agg(id ORDER BY id) INTO changed.expected_attempt_ids FROM m2_plan;
 PERFORM pg_temp.expect_failure(format('SELECT telemetry.assert_dispatch_close_complete(%L::telemetry.close_dispatch_scope)',changed),
 '23514','CLOSE_START_UNEXPECTED');
END $$;

-- 5j: an unverified observer row contributes no condition to E1.
SAVEPOINT observation_fixture;
INSERT INTO telemetry.observations(observation_id,project_id,invocation_id,revision,kind,canonical_status,
 reasoning_inclusion,missing_reason,numeric_usage,mapping_revision,provenance,content_digest)
 VALUES(gen_random_uuid(),'10000000-0000-0000-0000-000000000381','b0000000-0000-0000-0000-000000000381',1,'USAGE',
 'unavailable','unverified','mapping-unverified','{"input_tokens":"1"}','candidate-anthropic-v1-unverified',
 'provider-reported-unverified',repeat('a',64));
SELECT telemetry.assert_dispatch_close_complete(pg_temp.fixture_scope());
ROLLBACK TO observation_fixture;

-- 5a, 7, 8 and 10: no row by default, and an omitted enabled defaults to false.
DO $$ BEGIN
 IF EXISTS(SELECT FROM telemetry.lifecycle_close_gates) THEN RAISE EXCEPTION 'Default gate state seeded'; END IF;
END $$;
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT pg_temp.reject_gated('CLOSE_GATE_LOCKED');
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_close_gate_custodian;
SET ROLE telemetry_close_gate_admin;
INSERT INTO telemetry.lifecycle_close_gates(project_id,lifecycle_id,execution_ref,generation_ref)
 VALUES('10000000-0000-0000-0000-000000000381','60000000-0000-0000-0000-000000000381','40000000-0000-0000-0000-000000000381','1');
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT pg_temp.reject_legacy();
SELECT pg_temp.reject_gated('CLOSE_GATE_LOCKED');
SELECT pg_temp.expect_failure('UPDATE telemetry.lifecycle_close_gates SET enabled=true','42501');
SELECT pg_temp.expect_failure('SELECT telemetry.assert_dispatch_close_complete(pg_temp.fixture_scope())','42501');
RESET SESSION AUTHORIZATION;

-- Only this rollback-only test toggles the gate.
SET SESSION AUTHORIZATION sf_close_gate_custodian;
SET ROLE telemetry_close_gate_admin;
UPDATE telemetry.lifecycle_close_gates SET enabled=true;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT pg_temp.reject_legacy();
DO $$
DECLARE request telemetry.close_dispatch_scope;
BEGIN
 request:=pg_temp.fixture_scope();
 request.expected_attempt_ids:=NULL;
 PERFORM pg_temp.reject_gated('CLOSE_INVENTORY_MISSING',request);
 request.expected_attempt_ids:='{}';
 PERFORM pg_temp.reject_gated('CLOSE_INVENTORY_MISSING',request);
 request:=pg_temp.fixture_scope();
 request.expected_attempt_ids:=array_append(request.expected_attempt_ids,request.expected_attempt_ids[1]);
 PERFORM pg_temp.reject_gated('CLOSE_DUPLICATE_EVIDENCE',request);
 request:=pg_temp.fixture_scope();
 request.expected_attempt_ids:=request.expected_attempt_ids[1:1];
 PERFORM pg_temp.reject_gated('CLOSE_START_UNEXPECTED',request);
 request:=pg_temp.fixture_scope();
 request.cutoff:=statement_timestamp()+interval '1 hour';
 PERFORM pg_temp.reject_gated('CLOSE_CUTOFF_INVALID',request);
 request:=pg_temp.fixture_scope();
 request.generation_ref:='2';
 PERFORM pg_temp.reject_gated('CLOSE_GATE_LOCKED',request);
 request:=pg_temp.fixture_scope();
 request.project_id:=gen_random_uuid();
 PERFORM pg_temp.expect_failure(format('SELECT telemetry.close_lifecycle_gated(%L::telemetry.close_dispatch_scope,''success'')',request),'42501');
END $$;
RESET SESSION AUTHORIZATION;

-- 5c: use a savepoint and bypass fixture-only RI/immutability to hide one item
-- without accidentally deleting any other item on its FK chain.
DO $$
DECLARE item record;
BEGIN
 FOR item IN SELECT * FROM (VALUES
  ('DELETE FROM telemetry.dispatch_events WHERE kind=''DISPATCH_STARTED'' AND attempt_id=''80000000-0000-0000-0000-000000000381''','CLOSE_START_MISSING'),
  ('DELETE FROM telemetry.dispatch_events WHERE kind=''TERMINAL'' AND attempt_id=''80000000-0000-0000-0000-000000000381''','CLOSE_TERMINAL_MISSING'),
  ('DELETE FROM public.model_call_ledgers WHERE call_id=''a0000000-0000-0000-0000-000000000381''','CLOSE_LEDGER_MISSING'),
  ('DELETE FROM telemetry.settlements WHERE ledger_call_id=''a0000000-0000-0000-0000-000000000381''','CLOSE_SETTLEMENT_MISSING'),
  ('DELETE FROM telemetry.invocations WHERE invocation_id=''b0000000-0000-0000-0000-000000000381''','CLOSE_INVOCATION_MISSING'),
  ('DELETE FROM telemetry.dispatch_verifications WHERE call_id=''a0000000-0000-0000-0000-000000000381''','CLOSE_HMAC_MISSING'),
  ('DELETE FROM telemetry.accounting_links WHERE call_id=''a0000000-0000-0000-0000-000000000381''','CLOSE_LINK_MISSING'),
  ('UPDATE telemetry.accounting_links SET converted_at=NULL WHERE call_id=''a0000000-0000-0000-0000-000000000381''','CLOSE_CONVERSION_MISSING'),
  ('DELETE FROM telemetry.dispatch_reservation_releases WHERE reservation_id=''70000000-0000-0000-0000-000000000381''','CLOSE_HOLD_UNRESOLVED'),
  ('UPDATE public.model_cost_sessions SET tokens_used_total=0 WHERE cost_session_id=''20000000-0000-0000-0000-000000000381''','CLOSE_ACCOUNTING_INCOMPLETE')
 ) AS cases(fault,reason)
 LOOP
  BEGIN
   SET LOCAL session_replication_role=replica;
   EXECUTE item.fault;
   SET LOCAL session_replication_role=origin;
   SET SESSION AUTHORIZATION sf_close_operator;
   SET ROLE telemetry_operator;
   PERFORM pg_temp.reject_gated(item.reason);
   RESET SESSION AUTHORIZATION;
   RAISE SQLSTATE 'M2001' USING MESSAGE='restore isolated evidence';
  EXCEPTION WHEN SQLSTATE 'M2001' THEN NULL;
  END;
 END LOOP;
END $$;

-- 9': an unprepared hold is invisible to the observed start set but still
-- prevents a real CLOSE. Only the test plan is altered in this savepoint.
SAVEPOINT orphan_fixture;
INSERT INTO telemetry.dispatch_reservations(project_id,reservation_id,attempt_id,logical_invocation_id,attempt_ordinal,
 cost_session_id,reserved_tokens,reserved_micro_usd,expires_at,lease_id,lease_epoch)
 VALUES('10000000-0000-0000-0000-000000000381',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1,
 '20000000-0000-0000-0000-000000000381',1,1,clock_timestamp()+interval '1 hour','40000000-0000-0000-0000-000000000381',1);
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT pg_temp.reject_gated('CLOSE_HOLD_UNRESOLVED');
RESET SESSION AUTHORIZATION;
ROLLBACK TO orphan_fixture;

-- 5f: switch to epoch 2, and settle an already started epoch-1 attempt.
SAVEPOINT takeover_fixture;
UPDATE public.task_leases SET status='REVOKED',revoked_at=clock_timestamp()
 WHERE lease_id='40000000-0000-0000-0000-000000000381';
INSERT INTO public.task_leases(lease_id,project_id,task_id,attempt_no,lease_epoch,worker_id,status,task_execution_idempotency_key,expires_at)
 VALUES('40000000-0000-0000-0000-000000000382','10000000-0000-0000-0000-000000000381','30000000-0000-0000-0000-000000000381',
 2,2,'fixture','ACTIVE',repeat('b',64),clock_timestamp()+interval '1 hour');
UPDATE public.tasks SET active_lease_id='40000000-0000-0000-0000-000000000382',active_lease_epoch=2
 WHERE task_id='30000000-0000-0000-0000-000000000381';
SET LOCAL session_replication_role=replica;
DELETE FROM telemetry.dispatch_events WHERE kind='TERMINAL' AND attempt_id='80000000-0000-0000-0000-000000000381';
SET LOCAL session_replication_role=origin;
SET SESSION AUTHORIZATION sf_close_writer;
SET ROLE telemetry_dispatch_writer;
SELECT pg_temp.expect_failure($q$SELECT telemetry.start_dispatch_attempt('10000000-0000-0000-0000-000000000381',
 '80000000-0000-0000-0000-000000000381','40000000-0000-0000-0000-000000000381',1)$q$,'23514','DISPATCH_FENCE_REJECTED');
DO $$ BEGIN
 IF telemetry.settle_dispatch_attempt('70000000-0000-0000-0000-000000000381','80000000-0000-0000-0000-000000000381')
  IS DISTINCT FROM 'a0000000-0000-0000-0000-000000000381'::uuid THEN
  RAISE EXCEPTION 'Late settlement lost its original ledger binding';
 END IF;
END $$;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_close_gate_custodian;
SET ROLE telemetry_close_gate_admin;
INSERT INTO telemetry.lifecycle_close_gates(project_id,lifecycle_id,execution_ref,generation_ref,enabled)
 VALUES('10000000-0000-0000-0000-000000000381','60000000-0000-0000-0000-000000000381','40000000-0000-0000-0000-000000000382','2',true);
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT pg_temp.reject_gated('CLOSE_GENERATION_INVALID');
DO $$
DECLARE request telemetry.close_dispatch_scope:=pg_temp.fixture_scope();
BEGIN
 request.execution_ref:='40000000-0000-0000-0000-000000000382';
 request.generation_ref:='2';
 PERFORM pg_temp.reject_gated('CLOSE_GENERATION_INVALID',request);
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
 IF (SELECT count(*) FROM telemetry.dispatch_events WHERE kind='DISPATCH_STARTED')<>2 THEN
  RAISE EXCEPTION 'Stale replay changed the start set';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM telemetry.dispatch_events e JOIN telemetry.dispatch_attempts d USING(project_id,attempt_id)
  WHERE e.kind='TERMINAL' AND e.ledger_call_id='a0000000-0000-0000-0000-000000000381'
   AND d.attempt_id='80000000-0000-0000-0000-000000000381' AND d.generation_ref='1') THEN
  RAISE EXCEPTION 'Old generation terminal missing';
 END IF;
END $$;
ROLLBACK TO takeover_fixture;

DO $$ BEGIN
 IF (SELECT count(*) FROM telemetry.lifecycle_events)<>1 OR
  (SELECT count(*) FROM telemetry.lifecycle_close_gates WHERE enabled)<>1 THEN
  RAISE EXCEPTION 'A negative case mutated lifecycle or gate';
 END IF;
END $$;

-- Criterion 13': a real CLOSE through the new function, then lock again.
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT telemetry.close_lifecycle_gated(pg_temp.fixture_scope(),'success');
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
 IF (SELECT count(*) FROM telemetry.lifecycle_events WHERE kind='CLOSE' AND sequence=2 AND prior_sequence=1
   AND prior_event_digest=repeat('a',64) AND outcome='success' AND service_actor_ref='sf_close_operator')<>1 THEN
  RAISE EXCEPTION 'Gated CLOSE did not append the exact event';
 END IF;
END $$;
SET SESSION AUTHORIZATION sf_close_gate_custodian;
SET ROLE telemetry_close_gate_admin;
UPDATE telemetry.lifecycle_close_gates SET enabled=false;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_close_operator;
SET ROLE telemetry_operator;
SELECT pg_temp.reject_legacy();
SELECT pg_temp.reject_gated('CLOSE_GATE_LOCKED');
RESET SESSION AUTHORIZATION;

DO $$
DECLARE fn oid:='telemetry.close_lifecycle_gated(telemetry.close_dispatch_scope,text)'::regprocedure;
BEGIN
 IF (SELECT r.rolcanlogin OR NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
     FROM pg_proc p JOIN pg_roles r ON p.proowner=r.oid WHERE p.oid=fn)
  OR EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
   WHERE p.oid=fn AND a.privilege_type='EXECUTE' AND a.grantee NOT IN (p.proowner,'telemetry_operator'::regrole))
  OR NOT has_function_privilege('telemetry_operator',fn,'EXECUTE') THEN
  RAISE EXCEPTION 'Gated CLOSE authority broadened';
 END IF;
 IF EXISTS(SELECT FROM unnest(ARRAY['app_runtime','telemetry_operator','telemetry_ingestor','telemetry_reporter',
    'telemetry_dispatch_writer','telemetry_cost_guard']) AS roles(role_name)
   WHERE has_table_privilege(role_name,'telemetry.lifecycle_close_gates','INSERT,UPDATE,DELETE,TRUNCATE')
   OR has_any_column_privilege(role_name,'telemetry.lifecycle_close_gates','INSERT,UPDATE')) THEN
  RAISE EXCEPTION 'Application role gained gate write access';
 END IF;
 IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='telemetry.invocations'::regclass
  AND conname='invocations_binding_state_check' AND pg_get_constraintdef(oid)='CHECK ((binding_state = ''CALL_ONLY''::text))') THEN
  RAISE EXCEPTION 'TASK_BOUND constraint changed';
 END IF;
END $$;
ROLLBACK;
