BEGIN;

DO $$
DECLARE role_name name;
BEGIN
 FOREACH role_name IN ARRAY ARRAY['telemetry_close_evidence_owner','telemetry_close_gate_admin']::name[] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
   EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT',role_name);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname=role_name AND
   (r.rolcanlogin OR r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication
    OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))) THEN
   RAISE EXCEPTION 'CLOSE gate role collision' USING ERRCODE='42501';
  END IF;
 END LOOP;
 IF to_regtype('telemetry.close_dispatch_scope') IS NULL THEN
  CREATE TYPE telemetry.close_dispatch_scope AS (
   project_id uuid, lifecycle_id uuid, execution_ref uuid, generation_ref text,
   cutoff timestamptz, expected_attempt_ids uuid[]
  );
 END IF;
END $$;

ALTER TYPE telemetry.close_dispatch_scope OWNER TO telemetry_owner;
REVOKE ALL ON TYPE telemetry.close_dispatch_scope FROM PUBLIC,app_runtime;
GRANT USAGE ON TYPE telemetry.close_dispatch_scope TO telemetry_operator,telemetry_close_evidence_owner;
GRANT USAGE ON SCHEMA telemetry TO telemetry_close_evidence_owner,telemetry_close_gate_admin;

CREATE TABLE IF NOT EXISTS telemetry.lifecycle_close_gates (
 project_id uuid NOT NULL,
 lifecycle_id uuid NOT NULL,
 execution_ref uuid NOT NULL,
 generation_ref text NOT NULL CHECK (octet_length(generation_ref) BETWEEN 1 AND 128),
 enabled boolean NOT NULL DEFAULT false,
 PRIMARY KEY(project_id,lifecycle_id,execution_ref,generation_ref),
 FOREIGN KEY(project_id,lifecycle_id) REFERENCES telemetry.lifecycles(project_id,lifecycle_id)
);
ALTER TABLE telemetry.lifecycle_close_gates OWNER TO telemetry_owner;
ALTER TABLE telemetry.lifecycle_close_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry.lifecycle_close_gates FORCE ROW LEVEL SECURITY;
REVOKE ALL ON telemetry.lifecycle_close_gates FROM PUBLIC,app_runtime,telemetry_operator,
 telemetry_dispatch_writer,telemetry_cost_guard,telemetry_ingestor,telemetry_reporter;
GRANT SELECT,INSERT,UPDATE(enabled) ON telemetry.lifecycle_close_gates TO telemetry_close_gate_admin;
DROP POLICY IF EXISTS close_gate_reader ON telemetry.lifecycle_close_gates;
CREATE POLICY close_gate_reader ON telemetry.lifecycle_close_gates FOR SELECT TO telemetry_owner
 USING (telemetry.authorized(project_id,'operator'));
DROP POLICY IF EXISTS close_gate_admin ON telemetry.lifecycle_close_gates;
CREATE POLICY close_gate_admin ON telemetry.lifecycle_close_gates TO telemetry_close_gate_admin
 USING (true) WITH CHECK (true);

-- A private, non-login reader isolates evidence privileges from existing writers.
GRANT SELECT(project_id,lifecycle_id,task_id,created_at) ON telemetry.lifecycles TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,task_id,active_lease_id,active_lease_epoch) ON public.tasks TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,task_id,lease_id,lease_epoch,execution_target_request_id)
 ON public.task_leases TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,cost_session_id,lease_id,lease_epoch,reserved_at)
 ON telemetry.dispatch_reservations TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,attempt_id,reservation_id,lifecycle_id,task_id,lease_id,lease_epoch,execution_ref,generation_ref,
 route_version,pipeline_session_id,provider,model,prompt_id,prompt_version)
 ON telemetry.dispatch_attempts TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,attempt_id,sequence,kind,recorded_at,event_digest,prior_digest,ledger_call_id)
 ON telemetry.dispatch_events TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,call_id,linked_at,converted_at)
 ON telemetry.accounting_links TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,reservation_id,released_at) ON telemetry.dispatch_reservation_releases TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,ledger_call_id,invocation_id,ledger_outcome,recorded_at)
 ON telemetry.settlements TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,invocation_id,cost_session_id,task_id,pipeline_session_id,provider,model,prompt_id,prompt_version,
 key_version,created_at) ON telemetry.invocations TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,call_id,key_version,verified_at)
 ON telemetry.dispatch_verifications TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,call_id,cost_session_id,task_id,pipeline_session_id,provider,model,prompt_id,prompt_version,
 status,actual_input_tokens,actual_output_tokens,actual_total_tokens,actual_cost_micro_usd,created_at)
 ON public.model_call_ledgers TO telemetry_close_evidence_owner;
GRANT SELECT(project_id,cost_session_id,task_id,tokens_used_total,cost_used_micro_usd)
 ON public.model_cost_sessions TO telemetry_close_evidence_owner;

DO $$
DECLARE relation_name text;
BEGIN
 FOREACH relation_name IN ARRAY ARRAY['telemetry.lifecycles','public.tasks','public.task_leases',
  'telemetry.dispatch_reservations','telemetry.dispatch_attempts','telemetry.dispatch_events','telemetry.accounting_links',
  'telemetry.dispatch_reservation_releases','telemetry.settlements','telemetry.invocations','telemetry.dispatch_verifications',
  'public.model_call_ledgers','public.model_cost_sessions']
 LOOP
  EXECUTE format('DROP POLICY IF EXISTS close_evidence_read ON %s',relation_name);
  EXECUTE format('CREATE POLICY close_evidence_read ON %s FOR SELECT TO telemetry_close_evidence_owner USING (true)',relation_name);
 END LOOP;
END $$;

-- Match 0030's per-task/lease exclusion without granting table-level UPDATE.
GRANT UPDATE(task_id) ON public.tasks TO telemetry_close_evidence_owner;
GRANT UPDATE(lease_id) ON public.task_leases TO telemetry_close_evidence_owner;
DROP POLICY IF EXISTS close_task_lock ON public.tasks;
CREATE POLICY close_task_lock ON public.tasks FOR UPDATE TO telemetry_close_evidence_owner USING (true) WITH CHECK (false);
DROP POLICY IF EXISTS close_lease_lock ON public.task_leases;
CREATE POLICY close_lease_lock ON public.task_leases FOR UPDATE TO telemetry_close_evidence_owner USING (true) WITH CHECK (false);
DROP POLICY IF EXISTS close_task_no_update ON public.tasks;
CREATE POLICY close_task_no_update ON public.tasks AS RESTRICTIVE FOR UPDATE TO telemetry_close_evidence_owner USING (true) WITH CHECK (false);
DROP POLICY IF EXISTS close_lease_no_update ON public.task_leases;
CREATE POLICY close_lease_no_update ON public.task_leases AS RESTRICTIVE FOR UPDATE TO telemetry_close_evidence_owner USING (true) WITH CHECK (false);

CREATE OR REPLACE FUNCTION telemetry.lock_close_dispatch_scope(p_scope telemetry.close_dispatch_scope)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM 1 FROM public.task_leases k JOIN public.tasks t USING(project_id,task_id)
 JOIN telemetry.lifecycles l USING(project_id,task_id)
 WHERE l.project_id=p_scope.project_id AND l.lifecycle_id=p_scope.lifecycle_id AND k.lease_id=p_scope.execution_ref
 FOR UPDATE OF k,t NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'CLOSE_GENERATION_INVALID' USING ERRCODE='23514'; END IF;
END $$;
ALTER FUNCTION telemetry.lock_close_dispatch_scope(telemetry.close_dispatch_scope) OWNER TO telemetry_close_evidence_owner;
REVOKE ALL ON FUNCTION telemetry.lock_close_dispatch_scope(telemetry.close_dispatch_scope) FROM PUBLIC,app_runtime;
GRANT EXECUTE ON FUNCTION telemetry.lock_close_dispatch_scope(telemetry.close_dispatch_scope) TO telemetry_owner;

CREATE OR REPLACE FUNCTION telemetry.assert_dispatch_close_complete(p_scope telemetry.close_dispatch_scope)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 expected uuid[] := p_scope.expected_attempt_ids;
 root record;
 missing text;
BEGIN
 IF expected IS NULL OR cardinality(expected)=0 THEN
  RAISE EXCEPTION 'CLOSE_INVENTORY_MISSING' USING ERRCODE='23514';
 END IF;
 IF cardinality(expected)>1000 OR array_ndims(expected)<>1 OR array_position(expected,NULL) IS NOT NULL THEN
  RAISE EXCEPTION 'CLOSE_INVENTORY_INVALID' USING ERRCODE='23514';
 END IF;
 IF (SELECT count(DISTINCT id) FROM unnest(expected) AS ids(id))<>cardinality(expected) THEN
  RAISE EXCEPTION 'CLOSE_DUPLICATE_EVIDENCE' USING ERRCODE='23514';
 END IF;
 SELECT l.task_id,l.created_at,t.active_lease_id,t.active_lease_epoch
 INTO root FROM telemetry.lifecycles l JOIN public.tasks t USING(project_id,task_id)
 WHERE l.project_id=p_scope.project_id AND l.lifecycle_id=p_scope.lifecycle_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'CLOSE_SCOPE_INVALID' USING ERRCODE='23514'; END IF;
 IF p_scope.cutoff IS NULL OR NOT isfinite(p_scope.cutoff) OR p_scope.cutoff<root.created_at
  OR p_scope.cutoff>statement_timestamp() THEN
  RAISE EXCEPTION 'CLOSE_CUTOFF_INVALID' USING ERRCODE='23514';
 END IF;
 IF p_scope.execution_ref IS NULL OR p_scope.generation_ref IS NULL
  OR p_scope.execution_ref IS DISTINCT FROM root.active_lease_id
  OR p_scope.generation_ref IS DISTINCT FROM root.active_lease_epoch::text
  OR NOT EXISTS (SELECT 1 FROM public.task_leases k WHERE k.project_id=p_scope.project_id
   AND k.task_id=root.task_id AND k.lease_id=p_scope.execution_ref
   AND k.lease_epoch=root.active_lease_epoch AND k.execution_target_request_id IS NULL) THEN
  RAISE EXCEPTION 'CLOSE_GENERATION_INVALID' USING ERRCODE='23514';
 END IF;
 IF EXISTS (SELECT 1 FROM telemetry.dispatch_attempts d
  WHERE d.project_id=p_scope.project_id AND d.attempt_id=ANY(expected)
   AND (d.lifecycle_id<>p_scope.lifecycle_id OR d.task_id<>root.task_id OR d.execution_ref<>p_scope.execution_ref
    OR d.generation_ref<>p_scope.generation_ref OR d.lease_id<>p_scope.execution_ref
    OR d.lease_epoch<>root.active_lease_epoch OR d.route_version<>'managed-dispatch-v1')) THEN
  RAISE EXCEPTION 'CLOSE_GENERATION_INVALID' USING ERRCODE='23514';
 END IF;

 -- Check the journal independently of every settlement/evidence join.
 WITH observed AS MATERIALIZED (
  SELECT d.attempt_id,d.execution_ref,d.generation_ref,d.lease_id,d.lease_epoch,d.route_version,e.recorded_at,e.sequence,p.event_digest AS prepared_digest,e.prior_digest
  FROM telemetry.dispatch_attempts d JOIN telemetry.dispatch_events e USING(project_id,attempt_id)
  LEFT JOIN telemetry.dispatch_events p ON p.project_id=d.project_id AND p.attempt_id=d.attempt_id
   AND p.kind='PREPARED' AND p.sequence=1
  WHERE d.project_id=p_scope.project_id AND d.lifecycle_id=p_scope.lifecycle_id AND e.kind='DISPATCH_STARTED'
 )
 SELECT CASE
  WHEN EXISTS (SELECT 1 FROM observed WHERE recorded_at>p_scope.cutoff) THEN 'CLOSE_CUTOFF_INVALID'
  WHEN EXISTS (SELECT 1 FROM observed WHERE execution_ref<>p_scope.execution_ref OR generation_ref<>p_scope.generation_ref
    OR lease_id<>p_scope.execution_ref OR lease_epoch<>root.active_lease_epoch OR route_version<>'managed-dispatch-v1')
    THEN 'CLOSE_GENERATION_INVALID'
  WHEN EXISTS (SELECT 1 FROM observed WHERE sequence<>2 OR prepared_digest IS NULL
    OR prior_digest IS DISTINCT FROM prepared_digest) THEN 'CLOSE_START_INVALID'
  WHEN EXISTS (SELECT 1 FROM observed GROUP BY attempt_id HAVING count(*)<>1) THEN 'CLOSE_DUPLICATE_EVIDENCE'
  WHEN EXISTS (SELECT 1 FROM unnest(expected) AS ids(id) WHERE NOT EXISTS
    (SELECT 1 FROM observed WHERE attempt_id=id)) THEN 'CLOSE_START_MISSING'
  WHEN EXISTS (SELECT 1 FROM observed WHERE NOT (attempt_id=ANY(expected))) THEN 'CLOSE_START_UNEXPECTED'
 END INTO missing;
 IF missing IS NOT NULL THEN RAISE EXCEPTION '%',missing USING ERRCODE='23514'; END IF;

 SELECT reason INTO missing
 FROM (
  SELECT d.attempt_id, CASE
   WHEN terminal.attempt_id IS NULL OR terminal.ledger_call_id IS NULL THEN 'CLOSE_TERMINAL_MISSING'
   WHEN l.call_id IS NULL OR l.status='BLOCKED_PREFLIGHT' OR l.cost_session_id IS DISTINCT FROM r.cost_session_id
    OR l.task_id IS DISTINCT FROM d.task_id OR l.pipeline_session_id IS DISTINCT FROM d.pipeline_session_id
    OR (l.provider,l.model,l.prompt_id,l.prompt_version) IS DISTINCT FROM (d.provider,d.model,d.prompt_id,d.prompt_version)
    THEN 'CLOSE_LEDGER_MISSING'
   WHEN s.invocation_id IS NULL OR s.ledger_outcome<>l.status THEN 'CLOSE_SETTLEMENT_MISSING'
   WHEN i.invocation_id IS NULL OR i.cost_session_id<>r.cost_session_id OR i.task_id IS DISTINCT FROM d.task_id
    OR i.pipeline_session_id IS DISTINCT FROM d.pipeline_session_id
    OR (i.provider,i.model,i.prompt_id,i.prompt_version) IS DISTINCT FROM (d.provider,d.model,d.prompt_id,d.prompt_version)
    THEN 'CLOSE_INVOCATION_MISSING'
   WHEN v.call_id IS NULL THEN 'CLOSE_HMAC_MISSING'
   WHEN a.call_id IS NULL THEN 'CLOSE_LINK_MISSING'
   WHEN a.converted_at IS NULL THEN 'CLOSE_CONVERSION_MISSING'
   WHEN rr.reservation_id IS NULL THEN 'CLOSE_HOLD_UNRESOLVED'
   WHEN l.actual_total_tokens::bigint<>l.actual_input_tokens::bigint+l.actual_output_tokens::bigint THEN 'CLOSE_USAGE_INVALID'
   WHEN greatest(r.reserved_at,terminal.recorded_at,l.created_at,s.recorded_at,i.created_at,v.verified_at,
      a.linked_at,a.converted_at,rr.released_at)>p_scope.cutoff THEN 'CLOSE_CUTOFF_INVALID'
  END AS reason
  FROM telemetry.dispatch_attempts d
  JOIN telemetry.dispatch_events start ON start.project_id=d.project_id AND start.attempt_id=d.attempt_id
  LEFT JOIN telemetry.dispatch_events terminal ON terminal.project_id=d.project_id AND terminal.attempt_id=d.attempt_id
   AND terminal.kind='TERMINAL' AND terminal.sequence=3 AND terminal.prior_digest=start.event_digest
  LEFT JOIN telemetry.dispatch_reservations r ON r.project_id=d.project_id AND r.reservation_id=d.reservation_id AND r.attempt_id=d.attempt_id
  LEFT JOIN public.model_call_ledgers l ON l.project_id=d.project_id AND l.call_id=terminal.ledger_call_id
  LEFT JOIN telemetry.settlements s ON s.project_id=d.project_id AND s.ledger_call_id=l.call_id
  LEFT JOIN telemetry.invocations i ON i.project_id=s.project_id AND i.invocation_id=s.invocation_id
  LEFT JOIN telemetry.dispatch_verifications v ON v.project_id=d.project_id AND v.reservation_id=d.reservation_id
   AND v.attempt_id=d.attempt_id AND v.call_id=l.call_id AND v.key_version=i.key_version
  LEFT JOIN telemetry.accounting_links a ON a.project_id=d.project_id AND a.reservation_id=d.reservation_id
   AND a.attempt_id=d.attempt_id AND a.call_id=l.call_id
  LEFT JOIN telemetry.dispatch_reservation_releases rr ON rr.project_id=d.project_id AND rr.reservation_id=d.reservation_id
  WHERE d.project_id=p_scope.project_id AND d.attempt_id=ANY(expected)
   AND start.kind='DISPATCH_STARTED' AND start.sequence=2
 ) evidence WHERE reason IS NOT NULL ORDER BY attempt_id LIMIT 1;
 IF missing IS NOT NULL THEN RAISE EXCEPTION '%',missing USING ERRCODE='23514'; END IF;

 IF EXISTS (SELECT 1 FROM telemetry.dispatch_reservations r
  JOIN public.model_cost_sessions cs USING(project_id,cost_session_id)
  LEFT JOIN telemetry.dispatch_attempts d ON d.project_id=r.project_id AND d.reservation_id=r.reservation_id AND d.attempt_id=r.attempt_id
  LEFT JOIN telemetry.dispatch_reservation_releases rr ON rr.project_id=r.project_id AND rr.reservation_id=r.reservation_id
  LEFT JOIN telemetry.accounting_links a ON a.project_id=r.project_id AND a.reservation_id=r.reservation_id AND a.attempt_id=r.attempt_id
  WHERE r.project_id=p_scope.project_id AND (d.lifecycle_id=p_scope.lifecycle_id
    OR (d.attempt_id IS NULL AND (cs.task_id=root.task_id OR r.lease_id=p_scope.execution_ref)))
   AND (rr.reservation_id IS NULL OR (a.call_id IS NOT NULL AND a.converted_at IS NULL))) THEN
  RAISE EXCEPTION 'CLOSE_HOLD_UNRESOLVED' USING ERRCODE='23514';
 END IF;
 IF EXISTS (
  SELECT 1 FROM public.model_cost_sessions cs
  JOIN telemetry.dispatch_reservations r USING(project_id,cost_session_id)
  JOIN telemetry.accounting_links a USING(project_id,reservation_id,attempt_id)
  JOIN public.model_call_ledgers l USING(project_id,call_id)
  WHERE cs.project_id=p_scope.project_id AND cs.cost_session_id IN (
    SELECT e.cost_session_id FROM telemetry.dispatch_reservations e
    WHERE e.project_id=p_scope.project_id AND e.attempt_id=ANY(expected))
   AND a.converted_at IS NOT NULL
  GROUP BY cs.cost_session_id,cs.tokens_used_total,cs.cost_used_micro_usd
  HAVING cs.tokens_used_total<sum(l.actual_total_tokens) OR cs.cost_used_micro_usd<sum(l.actual_cost_micro_usd)
 ) THEN RAISE EXCEPTION 'CLOSE_ACCOUNTING_INCOMPLETE' USING ERRCODE='23514'; END IF;
END $$;
ALTER FUNCTION telemetry.assert_dispatch_close_complete(telemetry.close_dispatch_scope) OWNER TO telemetry_close_evidence_owner;
REVOKE ALL ON FUNCTION telemetry.assert_dispatch_close_complete(telemetry.close_dispatch_scope) FROM PUBLIC,app_runtime;
GRANT EXECUTE ON FUNCTION telemetry.assert_dispatch_close_complete(telemetry.close_dispatch_scope) TO telemetry_owner;

CREATE OR REPLACE FUNCTION telemetry.close_lifecycle_gated(p_scope telemetry.close_dispatch_scope,p_outcome text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE prior record; event_id uuid; now_at timestamptz; digest text;
BEGIN
 PERFORM telemetry.assert_operator(p_scope.project_id);
 LOCK TABLE telemetry.lifecycle_close_gates IN SHARE MODE NOWAIT;
 IF NOT EXISTS (SELECT 1 FROM telemetry.lifecycle_close_gates g WHERE g.project_id=p_scope.project_id
  AND g.lifecycle_id=p_scope.lifecycle_id AND g.execution_ref=p_scope.execution_ref
  AND g.generation_ref=p_scope.generation_ref AND g.enabled) THEN
  RAISE EXCEPTION 'CLOSE_GATE_LOCKED' USING ERRCODE='23514';
 END IF;
 -- Require fresh snapshots after acquiring writer-conflicting locks.
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'CLOSE_SNAPSHOT_INVALID' USING ERRCODE='23514';
 END IF;
 IF p_outcome IS NULL OR p_outcome NOT IN ('success','failed','abandoned','cancelled') THEN
  RAISE EXCEPTION 'Invalid lifecycle close' USING ERRCODE='22023';
 END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended(p_scope.project_id::text||':'||p_scope.lifecycle_id::text,2402)) THEN
  RAISE EXCEPTION 'CLOSE_SCOPE_BUSY' USING ERRCODE='55P03';
 END IF;
 -- Deny contention rather than evaluate through a concurrent Start or conversion.
 PERFORM telemetry.lock_close_dispatch_scope(p_scope);
 LOCK TABLE telemetry.dispatch_reservations,
  telemetry.dispatch_events,telemetry.accounting_links,telemetry.dispatch_reservation_releases IN SHARE MODE NOWAIT;
 PERFORM telemetry.assert_dispatch_close_complete(p_scope);

 SELECT e.sequence,e.kind,e.event_digest INTO prior FROM telemetry.lifecycle_events e
 WHERE e.project_id=p_scope.project_id AND e.lifecycle_id=p_scope.lifecycle_id ORDER BY e.sequence DESC LIMIT 1;
 IF NOT FOUND OR prior.kind='CLOSE' THEN RAISE EXCEPTION 'Invalid lifecycle transition' USING ERRCODE='23514'; END IF;
 event_id:=gen_random_uuid();
 now_at:=clock_timestamp();
 digest:=encode(public.digest(convert_to(jsonb_build_array('telemetry-lifecycle-event-v1',p_scope.project_id,
  p_scope.lifecycle_id,prior.sequence+1,'CLOSE',p_outcome,session_user,now_at,NULL,prior.event_digest)::text,'UTF8'),'sha256'),'hex');
 INSERT INTO telemetry.lifecycle_events(event_id,project_id,lifecycle_id,sequence,kind,outcome,service_actor_ref,
  observed_at,prior_sequence,prior_event_digest,event_digest)
 VALUES(event_id,p_scope.project_id,p_scope.lifecycle_id,prior.sequence+1,'CLOSE',p_outcome,session_user,
  now_at,prior.sequence,prior.event_digest,digest);
 RETURN event_id;
END $$;
ALTER FUNCTION telemetry.close_lifecycle_gated(telemetry.close_dispatch_scope,text) OWNER TO telemetry_owner;
REVOKE ALL ON FUNCTION telemetry.close_lifecycle_gated(telemetry.close_dispatch_scope,text)
 FROM PUBLIC,app_runtime,telemetry_ingestor,telemetry_reporter;
GRANT EXECUTE ON FUNCTION telemetry.close_lifecycle_gated(telemetry.close_dispatch_scope,text) TO telemetry_operator;
COMMIT;
