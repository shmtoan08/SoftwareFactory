\set ON_ERROR_STOP on
-- Run after telemetry-dispatch-recovery.sql with dispatch_concurrency_seed=1.
BEGIN;
DO $$
BEGIN
 IF NOT EXISTS (
  SELECT 1 FROM pg_index i
  WHERE i.indrelid='telemetry.settlements'::regclass AND i.indisunique AND i.indisvalid
   AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=2
   AND pg_get_indexdef(i.indexrelid,1,true)='project_id'
   AND pg_get_indexdef(i.indexrelid,2,true)='ledger_call_id'
 ) THEN RAISE EXCEPTION 'Missing project/ledger uniqueness'; END IF;
END $$;

-- FORCE RLS requires fixture-only access for the ordinary table owner.
SAVEPOINT ledger_guard_owner;
CREATE ROLE sf_dispatch_ledger_owner_fixture NOLOGIN NOBYPASSRLS;
ALTER TABLE public.model_call_ledgers OWNER TO sf_dispatch_ledger_owner_fixture;
CREATE POLICY fixture_ordinary_ledger_owner ON public.model_call_ledgers TO sf_dispatch_ledger_owner_fixture USING(true) WITH CHECK(true);
SET LOCAL ROLE sf_dispatch_ledger_owner_fixture;
DO $$
DECLARE v_call_id uuid:='a0000000-0000-0000-0000-000000000291';
BEGIN
 BEGIN
  UPDATE public.model_call_ledgers l SET prompt_sha256=repeat('f',64) WHERE l.call_id=v_call_id;
  RAISE EXCEPTION 'Ledger trigger accepted fingerprint change';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_LEDGER_EVIDENCE_IMMUTABLE' THEN RAISE; END IF;
 END;
 UPDATE public.model_call_ledgers l SET latency_ms=latency_ms+1 WHERE l.call_id=v_call_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Expected update outside evidence columns'; END IF;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT ledger_guard_owner;

DO $$
DECLARE
 verifier name:='telemetry_dispatch_verify_owner';
 actual text[];
BEGIN
 SELECT array_agg(n.nspname||'.'||c.relname||'.'||a.attname ORDER BY n.nspname,c.relname,a.attname)
 INTO actual
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 WHERE c.oid IN ('public.model_call_ledgers'::regclass,'telemetry.accounting_links'::regclass,
  'telemetry.dispatch_attempts'::regclass,'telemetry.settlements'::regclass,'telemetry.invocations'::regclass)
  AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(verifier,c.oid,a.attnum,'SELECT');
 IF actual IS DISTINCT FROM ARRAY[
  'public.model_call_ledgers.call_id','public.model_call_ledgers.project_id','public.model_call_ledgers.prompt_sha256',
  'telemetry.accounting_links.call_id','telemetry.accounting_links.converted_at',
  'telemetry.accounting_links.project_id','telemetry.accounting_links.reservation_id',
  'telemetry.dispatch_attempts.attempt_id','telemetry.dispatch_attempts.project_id','telemetry.dispatch_attempts.reservation_id',
  'telemetry.invocations.invocation_id','telemetry.invocations.key_version','telemetry.invocations.prompt_hmac_ref',
  'telemetry.invocations.prompt_id','telemetry.invocations.prompt_version',
  'telemetry.settlements.invocation_id','telemetry.settlements.ledger_call_id','telemetry.settlements.project_id'
 ] THEN RAISE EXCEPTION 'Verification role projection changed'; END IF;
 IF EXISTS (
  SELECT 1 FROM pg_class c
  WHERE c.oid IN ('public.model_call_ledgers'::regclass,'telemetry.accounting_links'::regclass,
   'telemetry.dispatch_attempts'::regclass,'telemetry.settlements'::regclass,'telemetry.invocations'::regclass)
   AND (has_table_privilege(verifier,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    OR has_any_column_privilege(verifier,c.oid,'INSERT,UPDATE'))
 ) THEN RAISE EXCEPTION 'Verification role has excessive table privileges'; END IF;
 IF NOT EXISTS (
  SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
  WHERE p.oid='telemetry.read_dispatch_verification_evidence(uuid,uuid,uuid,uuid)'::regprocedure
   AND p.prosecdef AND NOT r.rolcanlogin AND r.rolname=verifier AND p.proconfig=ARRAY['search_path=pg_catalog']
 ) OR EXISTS (
  SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) acl
  WHERE p.oid='telemetry.read_dispatch_verification_evidence(uuid,uuid,uuid,uuid)'::regprocedure
   AND acl.privilege_type='EXECUTE' AND acl.grantee NOT IN (p.proowner,'telemetry_dispatch_writer'::regrole)
 ) THEN RAISE EXCEPTION 'Verification function authority changed'; END IF;
 IF EXISTS (
  SELECT 1 FROM pg_roles r WHERE r.rolname IN ('app_runtime','telemetry_dispatch_writer','sf_dispatch_writer_fixture',
    'telemetry_cost_guard','telemetry_owner','telemetry_accounting_link_owner','telemetry_accounting_conversion_owner',
    'telemetry_dispatch_verify_owner','telemetry_dispatch_settlement_owner')
   AND has_any_column_privilege(r.oid,'public.model_call_ledgers'::regclass,'UPDATE')
 ) THEN RAISE EXCEPTION 'Application principal can mutate ledger'; END IF;
 IF EXISTS (
  SELECT 1 FROM pg_roles r WHERE r.rolname IN ('app_runtime','telemetry_ingestor','telemetry_reporter','telemetry_dispatch_writer')
   AND has_table_privilege(r.oid,'telemetry.dispatch_verifications'::regclass,'SELECT,INSERT,UPDATE,DELETE')
 ) THEN RAISE EXCEPTION 'Certificate table leaked to service caller'; END IF;
 IF (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
  WHERE attrelid='telemetry.dispatch_verifications'::regclass AND attnum>0 AND NOT attisdropped)
  IS DISTINCT FROM ARRAY['project_id','reservation_id','attempt_id','call_id','key_version','verified_at']
 THEN RAISE EXCEPTION 'Unexpected certificate data columns'; END IF;
END $$;
DO $$
DECLARE
 settlement_owner oid:='telemetry_dispatch_settlement_owner'::regrole;
 dispatch_writer oid:='telemetry_dispatch_writer'::regrole;
 routine regprocedure;
BEGIN
 FOREACH routine IN ARRAY ARRAY[
  'telemetry.record_dispatch_verification(uuid,uuid,uuid,uuid)'::regprocedure,
  'telemetry.settle_dispatch_attempt(uuid,uuid)'::regprocedure
 ] LOOP
  IF NOT EXISTS (
   SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
   WHERE p.oid=routine AND p.proowner=settlement_owner AND p.prosecdef
    AND NOT r.rolcanlogin AND p.proconfig=ARRAY['search_path=pg_catalog']
  ) OR NOT has_function_privilege(dispatch_writer,routine,'EXECUTE') OR EXISTS (
   SELECT 1 FROM pg_proc p
   CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) acl
   WHERE p.oid=routine AND acl.privilege_type='EXECUTE'
    AND (acl.grantee NOT IN (settlement_owner,dispatch_writer)
     OR (acl.grantee=dispatch_writer AND acl.is_grantable))
  ) THEN RAISE EXCEPTION 'Settlement function authority changed for %',routine; END IF;
 END LOOP;

 IF EXISTS (
  SELECT 1 FROM pg_auth_members WHERE member=settlement_owner OR roleid=settlement_owner
 ) THEN RAISE EXCEPTION 'Settlement owner has role memberships'; END IF;

 IF EXISTS (
  WITH allowed(relation,access,columns) AS (VALUES
   ('telemetry.settlements','SELECT','project_id,ledger_call_id,invocation_id'),
   ('telemetry.invocations','SELECT','invocation_id,key_version,prompt_id,prompt_version,prompt_hmac_ref'),
   ('telemetry.dispatch_reservations','SELECT','project_id,reservation_id,attempt_id,cost_session_id'),
   ('telemetry.dispatch_attempts','SELECT','project_id,reservation_id,attempt_id,task_id,pipeline_session_id,provider,model,prompt_id,prompt_version'),
   ('telemetry.accounting_links','SELECT','project_id,reservation_id,attempt_id,call_id,converted_at'),
   ('public.model_call_ledgers','SELECT','project_id,call_id,cost_session_id,task_id,pipeline_session_id,provider,model,prompt_id,prompt_version,status'),
   ('telemetry.dispatch_verifications','SELECT','project_id,reservation_id,attempt_id,call_id,key_version'),
   ('telemetry.dispatch_verifications','INSERT','project_id,reservation_id,attempt_id,call_id,key_version'),
   ('telemetry.dispatch_events','SELECT','project_id,attempt_id,sequence,kind,event_digest,ledger_call_id'),
   ('telemetry.dispatch_events','INSERT','project_id,attempt_id,sequence,kind,prior_kind,prior_digest,event_digest,actor_ref,ledger_call_id')
  ), expected AS (
   SELECT relation::regclass AS relation,access,unnest(string_to_array(columns,',')) AS column_name
   FROM allowed
  ), actual AS (
   SELECT a.attrelid::regclass AS relation,acl.privilege_type AS access,a.attname::text AS column_name
   FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl
   WHERE acl.grantee=settlement_owner AND NOT acl.is_grantable AND NOT a.attisdropped
  )
  (SELECT * FROM expected EXCEPT SELECT * FROM actual)
  UNION ALL
  (SELECT * FROM actual EXCEPT SELECT * FROM expected)
 ) OR EXISTS (
  SELECT 1 FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl
  WHERE acl.grantee=settlement_owner AND acl.is_grantable
 ) OR EXISTS (
  SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
  WHERE acl.grantee=settlement_owner
 ) OR EXISTS (
  SELECT 1 FROM pg_class c
  WHERE c.oid IN ('telemetry.settlements'::regclass,'telemetry.invocations'::regclass,
   'telemetry.dispatch_reservations'::regclass,'telemetry.dispatch_attempts'::regclass,
   'telemetry.accounting_links'::regclass,'public.model_call_ledgers'::regclass,
   'telemetry.dispatch_verifications'::regclass,'telemetry.dispatch_events'::regclass)
   AND (has_table_privilege(settlement_owner,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_any_column_privilege(settlement_owner,c.oid,'UPDATE,REFERENCES'))
 ) THEN RAISE EXCEPTION 'Settlement owner column grants changed'; END IF;
END $$;
SET LOCAL ROLE app_runtime;
SELECT set_config('app.current_project_id','10000000-0000-0000-0000-000000000291',true);
DO $$ BEGIN
 BEGIN
  PERFORM telemetry.read_dispatch_verification_evidence(
   '10000000-0000-0000-0000-000000000291','70000000-0000-0000-0000-000000000295',
   '80000000-0000-0000-0000-000000000295','a0000000-0000-0000-0000-000000000295');
  RAISE EXCEPTION 'GUC granted verifier access';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
 BEGIN
  PERFORM 1 FROM telemetry.dispatch_verifications;
  RAISE EXCEPTION 'App runtime sees verification certificates';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
RESET ROLE;
-- Known trust limit: the privileged migration/fixture login can bypass the
-- trigger. The enclosing rollback discards the fixture change.
SET LOCAL session_replication_role=replica;
UPDATE public.model_call_ledgers SET prompt_sha256=repeat('f',64)
 WHERE call_id='a0000000-0000-0000-0000-000000000291';
SET LOCAL session_replication_role=origin;

INSERT INTO public.model_call_ledgers(call_id,project_id,cost_session_id,task_id,stage,provider,model,prompt_id,prompt_version,
 prompt_sha256,request_sha256,estimated_input_tokens,reserved_output_tokens,estimated_cost_micro_usd,status)
VALUES ('a0000000-0000-0000-0000-000000000295','10000000-0000-0000-0000-000000000291',
 '20000000-0000-0000-0000-000000000291','30000000-0000-0000-0000-000000000291',
 'fixture','anthropic','fixture','prompt','1',repeat('a',64),repeat('b',64),1,1,1,'ALLOWED');
INSERT INTO telemetry.accounting_links(project_id,reservation_id,attempt_id,call_id,totals_applied,converted_at)
VALUES ('10000000-0000-0000-0000-000000000291','70000000-0000-0000-0000-000000000295',
 '80000000-0000-0000-0000-000000000295','a0000000-0000-0000-0000-000000000295',true,NULL);
INSERT INTO telemetry.invocations(invocation_id,project_id,cost_session_id,binding_state,binding_reason,provider,model,
 prompt_id,prompt_version,prompt_hmac_ref,key_version,mapping_id,binding_digest)
SELECT ('b0000000-0000-0000-0000-00000000029'||n)::uuid,('10000000-0000-0000-0000-00000000029'||n)::uuid,
 ('20000000-0000-0000-0000-00000000029'||n)::uuid,'CALL_ONLY','execution-authority-unavailable','anthropic','fixture',
 'prompt','1',CASE WHEN n=1 THEN 'ffc59ae27b080ecff4811b4c93e641cf7d6379473dc019235fd0f72c669b42be' ELSE repeat('d',64) END,'invocation-'||n,'UNVERIFIED',repeat('b',64)
FROM generate_series(1,2) n;
INSERT INTO telemetry.settlements(project_id,invocation_id,ledger_call_id,ledger_outcome,settlement_digest)
SELECT project_id,invocation_id,'a0000000-0000-0000-0000-000000000295','ALLOWED',repeat('e',64)
FROM telemetry.invocations;
-- A second started attempt uses the same template HMAC but has its own
-- reservation, converted accounting link, ledger and invocation.
INSERT INTO public.model_call_ledgers(call_id,project_id,cost_session_id,task_id,stage,provider,model,prompt_id,prompt_version,
 prompt_sha256,request_sha256,estimated_input_tokens,reserved_output_tokens,estimated_cost_micro_usd,status)
SELECT 'a0000000-0000-0000-0000-000000000296',project_id,cost_session_id,task_id,stage,provider,model,prompt_id,prompt_version,
 prompt_sha256,request_sha256,estimated_input_tokens,reserved_output_tokens,estimated_cost_micro_usd,status
FROM public.model_call_ledgers WHERE call_id='a0000000-0000-0000-0000-000000000295';
INSERT INTO telemetry.accounting_links(project_id,reservation_id,attempt_id,call_id,totals_applied,converted_at)
VALUES ('10000000-0000-0000-0000-000000000291','70000000-0000-0000-0000-000000000296',
 '80000000-0000-0000-0000-000000000296','a0000000-0000-0000-0000-000000000296',true,clock_timestamp());
INSERT INTO telemetry.invocations(invocation_id,project_id,cost_session_id,binding_state,binding_reason,provider,model,
 prompt_id,prompt_version,prompt_hmac_ref,key_version,mapping_id,binding_digest)
SELECT 'b0000000-0000-0000-0000-000000000296',project_id,cost_session_id,binding_state,binding_reason,provider,model,
 prompt_id,prompt_version,prompt_hmac_ref,key_version,mapping_id,binding_digest
FROM telemetry.invocations WHERE invocation_id='b0000000-0000-0000-0000-000000000291';
INSERT INTO telemetry.settlements(project_id,invocation_id,ledger_call_id,ledger_outcome,settlement_digest)
VALUES ('10000000-0000-0000-0000-000000000291','b0000000-0000-0000-0000-000000000296',
 'a0000000-0000-0000-0000-000000000296','ALLOWED',repeat('e',64));

DO $$ BEGIN
 BEGIN
  INSERT INTO telemetry.settlements(project_id,invocation_id,ledger_call_id,ledger_outcome,settlement_digest)
  VALUES('10000000-0000-0000-0000-000000000291','b0000000-0000-0000-0000-000000000297',
   'a0000000-0000-0000-0000-000000000295','ALLOWED',repeat('e',64));
  RAISE EXCEPTION 'Same-project duplicate ledger settlement allowed';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO telemetry.settlements(project_id,invocation_id,ledger_call_id,ledger_outcome,settlement_digest)
  VALUES('10000000-0000-0000-0000-000000000292','b0000000-0000-0000-0000-000000000297',
   'a0000000-0000-0000-0000-000000000292','ALLOWED',repeat('e',64));
  RAISE EXCEPTION 'Settlement allowed missing invocation';
 EXCEPTION WHEN foreign_key_violation THEN NULL;
 END;
END $$;

SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
SET ROLE telemetry_dispatch_writer;
SELECT telemetry.start_dispatch_attempt('10000000-0000-0000-0000-000000000291',
 '80000000-0000-0000-0000-000000000296','40000000-0000-0000-0000-000000000291',1);
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
SET ROLE telemetry_dispatch_writer;
DO $$ BEGIN
 BEGIN
  PERFORM telemetry.read_dispatch_verification_evidence(
   '10000000-0000-0000-0000-000000000291','70000000-0000-0000-0000-000000000295',
   '80000000-0000-0000-0000-000000000295','a0000000-0000-0000-0000-000000000295');
  RAISE EXCEPTION 'Reader accepted unconverted link';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
 END;
END $$;
RESET SESSION AUTHORIZATION;
UPDATE telemetry.accounting_links SET converted_at=clock_timestamp()
 WHERE reservation_id='70000000-0000-0000-0000-000000000295';
\if :{?dispatch_service_fixture}
COMMIT;
\quit
\endif

-- Run settlement after the active task lease moves to the next generation.
UPDATE public.task_leases SET status='REVOKED',revoked_at=clock_timestamp()
 WHERE lease_id='40000000-0000-0000-0000-000000000291';
INSERT INTO public.task_leases(lease_id,project_id,task_id,attempt_no,lease_epoch,worker_id,status,task_execution_idempotency_key,expires_at)
 VALUES('40000000-0000-0000-0000-000000000299','10000000-0000-0000-0000-000000000291',
 '30000000-0000-0000-0000-000000000291',2,2,'fixture','ACTIVE',repeat('e',64),clock_timestamp()+interval '1 hour');
UPDATE public.tasks SET active_lease_id='40000000-0000-0000-0000-000000000299',active_lease_epoch=2
 WHERE task_id='30000000-0000-0000-0000-000000000291';
SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
SET ROLE telemetry_dispatch_writer;
DO $$
DECLARE
 project_id uuid:='10000000-0000-0000-0000-000000000291';
 reservation_id uuid:='70000000-0000-0000-0000-000000000295';
 attempt_id uuid:='80000000-0000-0000-0000-000000000295';
 call_id uuid:='a0000000-0000-0000-0000-000000000295';
 proof record;
 mismatch record;
BEGIN
 SELECT * INTO STRICT proof FROM telemetry.read_dispatch_verification_evidence(project_id,reservation_id,attempt_id,call_id);
 IF proof IS DISTINCT FROM ROW(repeat('a',64),'invocation-1'::text,'prompt'::text,'1'::text,'ffc59ae27b080ecff4811b4c93e641cf7d6379473dc019235fd0f72c669b42be'::text) THEN
  RAISE EXCEPTION 'Incorrect invocation evidence';
 END IF;
 BEGIN
  PERFORM telemetry.settle_dispatch_attempt(reservation_id,attempt_id);
  RAISE EXCEPTION 'Writer accepted missing certificate';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
 END;
 FOR mismatch IN SELECT * FROM (VALUES
  (reservation_id,'80000000-0000-0000-0000-000000000296'::uuid,call_id),
  ('70000000-0000-0000-0000-000000000296'::uuid,attempt_id,call_id),
  (reservation_id,attempt_id,'a0000000-0000-0000-0000-000000000292'::uuid)
 ) AS ids(reservation,attempt,ledger)
 LOOP
  BEGIN
   PERFORM telemetry.read_dispatch_verification_evidence(project_id,mismatch.reservation,mismatch.attempt,mismatch.ledger);
   RAISE EXCEPTION 'Reader accepted wrong exact-ID binding';
  EXCEPTION WHEN check_violation THEN
   IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
  END;
 END LOOP;
 -- The service, not this SQL function, is responsible for verifying the HMAC.
 PERFORM telemetry.record_dispatch_verification(project_id,reservation_id,attempt_id,call_id);
 IF (SELECT e.prompt_hmac_ref FROM telemetry.read_dispatch_verification_evidence(
  project_id,'70000000-0000-0000-0000-000000000296','80000000-0000-0000-0000-000000000296',
  'a0000000-0000-0000-0000-000000000296') e) IS DISTINCT FROM proof.prompt_hmac_ref THEN
  RAISE EXCEPTION 'Expected same-template HMAC';
 END IF;
 BEGIN
  PERFORM telemetry.settle_dispatch_attempt('70000000-0000-0000-0000-000000000296','80000000-0000-0000-0000-000000000296');
  RAISE EXCEPTION 'Writer accepted a different attempt certificate';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
 END;
 BEGIN
  PERFORM telemetry.record_dispatch_verification(project_id,'70000000-0000-0000-0000-000000000296',
   '80000000-0000-0000-0000-000000000296',call_id);
  RAISE EXCEPTION 'Certificate issuer accepted the other ledger';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
 END;

 IF telemetry.settle_dispatch_attempt(reservation_id,attempt_id) IS DISTINCT FROM call_id
 OR telemetry.settle_dispatch_attempt(reservation_id,attempt_id) IS DISTINCT FROM call_id THEN
  RAISE EXCEPTION 'Invalid settlement receipt or replay';
 END IF;
 BEGIN
  PERFORM telemetry.settle_dispatch_attempt('70000000-0000-0000-0000-000000000296',attempt_id);
  RAISE EXCEPTION 'Writer accepted a changed replay binding';
 EXCEPTION WHEN unique_violation THEN
  IF SQLERRM<>'DISPATCH_BINDING_CONFLICT' THEN RAISE; END IF;
 END;
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
 IF NOT EXISTS (
  SELECT 1 FROM telemetry.dispatch_events e JOIN telemetry.dispatch_attempts a USING(project_id,attempt_id)
  WHERE e.kind='TERMINAL' AND a.attempt_id='80000000-0000-0000-0000-000000000295' AND a.lease_epoch=1
 ) THEN RAISE EXCEPTION 'Late settlement did not preserve original generation'; END IF;
END $$;
-- Check the ledger outcome gate even with an exact certificate present.
-- These are privileged fixture mutations of status, outside the B1 columns.
SAVEPOINT verify_blocked_outcome;
UPDATE public.model_call_ledgers SET status='BLOCKED_PREFLIGHT'
 WHERE call_id='a0000000-0000-0000-0000-000000000296';
SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
SET ROLE telemetry_dispatch_writer;
DO $$ BEGIN
 PERFORM telemetry.record_dispatch_verification(
  '10000000-0000-0000-0000-000000000291','70000000-0000-0000-0000-000000000296',
  '80000000-0000-0000-0000-000000000296','a0000000-0000-0000-0000-000000000296');
 BEGIN
  PERFORM telemetry.settle_dispatch_attempt('70000000-0000-0000-0000-000000000296','80000000-0000-0000-0000-000000000296');
  RAISE EXCEPTION 'Blocked admission settled';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
 END;
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK TO SAVEPOINT verify_blocked_outcome;

-- The same exact-attribution rules apply to all finalized post-start failures.
SELECT format($case$
 SAVEPOINT verify_failure_outcome;
 UPDATE public.model_call_ledgers SET status=%L WHERE call_id='a0000000-0000-0000-0000-000000000296';
 SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
 SET ROLE telemetry_dispatch_writer;
 SELECT telemetry.record_dispatch_verification(
  '10000000-0000-0000-0000-000000000291','70000000-0000-0000-0000-000000000296',
  '80000000-0000-0000-0000-000000000296','a0000000-0000-0000-0000-000000000296');
 DO $assert$
 BEGIN
  IF telemetry.settle_dispatch_attempt('70000000-0000-0000-0000-000000000296','80000000-0000-0000-0000-000000000296')
    IS DISTINCT FROM 'a0000000-0000-0000-0000-000000000296'::uuid
  THEN RAISE EXCEPTION 'Failed finalized ledger did not settle'; END IF;
 END $assert$;
 RESET SESSION AUTHORIZATION;
 ROLLBACK TO SAVEPOINT verify_failure_outcome;
$case$, outcome)
FROM (VALUES ('BLOCKED_POSTCALL'), ('FAILED_PROVIDER'), ('FAILED_VALIDATION')) AS outcomes(outcome)
\gexec
-- A privileged fixture can change the immutable invocation to model stale
-- verification evidence. The writer must compare the live key version.
SET LOCAL session_replication_role=replica;
UPDATE telemetry.invocations SET key_version='rotated'
 WHERE invocation_id='b0000000-0000-0000-0000-000000000291';
SET LOCAL session_replication_role=origin;
SET SESSION AUTHORIZATION sf_dispatch_writer_fixture;
SET ROLE telemetry_dispatch_writer;
DO $$ BEGIN
 BEGIN
  PERFORM telemetry.settle_dispatch_attempt('70000000-0000-0000-0000-000000000295','80000000-0000-0000-0000-000000000295');
  RAISE EXCEPTION 'Writer ignored key version change';
 EXCEPTION WHEN check_violation THEN
  IF SQLERRM<>'DISPATCH_SETTLEMENT_PENDING' THEN RAISE; END IF;
 END;
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM telemetry.dispatch_verifications) OR EXISTS (
  SELECT 1 FROM telemetry.dispatch_events WHERE kind='TERMINAL' AND attempt_id='80000000-0000-0000-0000-000000000295'
 ) THEN RAISE EXCEPTION 'Settlement transaction leaked after rollback'; END IF;
END $$;
