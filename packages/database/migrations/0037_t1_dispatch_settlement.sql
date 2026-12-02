BEGIN;

CREATE OR REPLACE FUNCTION telemetry.guard_dispatch_ledger_evidence()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF ROW(NEW.prompt_sha256,NEW.call_id,NEW.project_id,NEW.cost_session_id,NEW.pipeline_session_id,
        NEW.task_id,NEW.provider,NEW.model,NEW.prompt_id,NEW.prompt_version,NEW.actual_input_tokens,
        NEW.actual_output_tokens,NEW.actual_total_tokens,NEW.actual_cost_micro_usd)
 IS DISTINCT FROM
    ROW(OLD.prompt_sha256,OLD.call_id,OLD.project_id,OLD.cost_session_id,OLD.pipeline_session_id,
        OLD.task_id,OLD.provider,OLD.model,OLD.prompt_id,OLD.prompt_version,OLD.actual_input_tokens,
        OLD.actual_output_tokens,OLD.actual_total_tokens,OLD.actual_cost_micro_usd)
 THEN RAISE EXCEPTION 'DISPATCH_LEDGER_EVIDENCE_IMMUTABLE' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS dispatch_ledger_evidence_immutable ON public.model_call_ledgers;
CREATE TRIGGER dispatch_ledger_evidence_immutable BEFORE UPDATE ON public.model_call_ledgers
 FOR EACH ROW EXECUTE FUNCTION telemetry.guard_dispatch_ledger_evidence();

DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='telemetry_dispatch_verify_owner') THEN
  CREATE ROLE telemetry_dispatch_verify_owner NOLOGIN NOINHERIT;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='telemetry_dispatch_verify_owner'
  AND (rolcanlogin OR rolbypassrls OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication))
 OR EXISTS (SELECT 1 FROM pg_auth_members
  WHERE member='telemetry_dispatch_verify_owner'::regrole OR roleid='telemetry_dispatch_verify_owner'::regrole)
 THEN RAISE EXCEPTION 'Dispatch verifier owner role collision' USING ERRCODE='42501'; END IF;
END $$;

GRANT USAGE ON SCHEMA telemetry TO telemetry_dispatch_verify_owner;
GRANT SELECT(project_id,reservation_id,call_id,converted_at)
 ON telemetry.accounting_links TO telemetry_dispatch_verify_owner;
GRANT SELECT(project_id,call_id,prompt_sha256)
 ON public.model_call_ledgers TO telemetry_dispatch_verify_owner;
GRANT SELECT(project_id,ledger_call_id,invocation_id)
 ON telemetry.settlements TO telemetry_dispatch_verify_owner;
GRANT SELECT(invocation_id,key_version,prompt_id,prompt_version,prompt_hmac_ref)
 ON telemetry.invocations TO telemetry_dispatch_verify_owner;
GRANT SELECT(project_id,reservation_id,attempt_id)
 ON telemetry.dispatch_attempts TO telemetry_dispatch_verify_owner;

-- Use the registry as the existing dispatch functions do. Keep registry access
-- out of the verifier's data grants.
CREATE OR REPLACE FUNCTION telemetry.dispatch_settlement_authorized(p_project uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT telemetry.dispatch_writer_authorized(p_project);
$$;
ALTER FUNCTION telemetry.dispatch_settlement_authorized(uuid) OWNER TO telemetry_owner;
REVOKE ALL ON FUNCTION telemetry.dispatch_settlement_authorized(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.dispatch_settlement_authorized(uuid) TO telemetry_dispatch_verify_owner;

DROP POLICY IF EXISTS dispatch_verify_read ON telemetry.accounting_links;
CREATE POLICY dispatch_verify_read ON telemetry.accounting_links FOR SELECT TO telemetry_dispatch_verify_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_verify_read ON public.model_call_ledgers;
CREATE POLICY dispatch_verify_read ON public.model_call_ledgers FOR SELECT TO telemetry_dispatch_verify_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_verify_read ON telemetry.dispatch_attempts;
CREATE POLICY dispatch_verify_read ON telemetry.dispatch_attempts FOR SELECT TO telemetry_dispatch_verify_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_verify_read ON telemetry.settlements;
CREATE POLICY dispatch_verify_read ON telemetry.settlements FOR SELECT TO telemetry_dispatch_verify_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_verify_read ON telemetry.invocations;
CREATE POLICY dispatch_verify_read ON telemetry.invocations FOR SELECT TO telemetry_dispatch_verify_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));

DO $$
BEGIN
 IF to_regtype('telemetry.dispatch_verification_evidence') IS NULL THEN
  CREATE TYPE telemetry.dispatch_verification_evidence AS (
   prompt_sha256 text, key_version text, prompt_id text, prompt_version text, prompt_hmac_ref text
  );
 END IF;
END $$;
ALTER TYPE telemetry.dispatch_verification_evidence OWNER TO telemetry_dispatch_verify_owner;
REVOKE ALL ON TYPE telemetry.dispatch_verification_evidence FROM PUBLIC,app_runtime;
GRANT USAGE ON TYPE telemetry.dispatch_verification_evidence TO telemetry_dispatch_writer;

CREATE OR REPLACE FUNCTION telemetry.read_dispatch_verification_evidence(
 p_project uuid,p_reservation uuid,p_attempt uuid,p_call uuid)
RETURNS telemetry.dispatch_verification_evidence
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE evidence telemetry.dispatch_verification_evidence;
BEGIN
 IF NOT telemetry.dispatch_settlement_authorized(p_project) THEN
  RAISE EXCEPTION 'DISPATCH_AUTHORITY_DENIED' USING ERRCODE='42501';
 END IF;

 SELECT l.prompt_sha256::text,i.key_version,i.prompt_id,i.prompt_version,i.prompt_hmac_ref
 INTO STRICT evidence
 FROM telemetry.accounting_links a
 JOIN telemetry.dispatch_attempts d ON d.project_id=a.project_id AND d.reservation_id=a.reservation_id
 JOIN public.model_call_ledgers l ON l.project_id=a.project_id AND l.call_id=a.call_id
 JOIN telemetry.settlements s ON s.project_id=a.project_id AND s.ledger_call_id=a.call_id
 JOIN telemetry.invocations i ON i.invocation_id=s.invocation_id
 WHERE a.project_id=p_project AND a.reservation_id=p_reservation AND a.call_id=p_call
  AND d.attempt_id=p_attempt AND a.converted_at IS NOT NULL;
 RETURN evidence;
EXCEPTION WHEN no_data_found OR too_many_rows THEN
 RAISE EXCEPTION 'DISPATCH_SETTLEMENT_PENDING' USING ERRCODE='23514';
END $$;
ALTER FUNCTION telemetry.read_dispatch_verification_evidence(uuid,uuid,uuid,uuid) OWNER TO telemetry_dispatch_verify_owner;
REVOKE ALL ON FUNCTION telemetry.read_dispatch_verification_evidence(uuid,uuid,uuid,uuid) FROM PUBLIC,app_runtime;
GRANT EXECUTE ON FUNCTION telemetry.read_dispatch_verification_evidence(uuid,uuid,uuid,uuid) TO telemetry_dispatch_writer;

CREATE TABLE IF NOT EXISTS telemetry.dispatch_verifications (
 project_id uuid NOT NULL,
 reservation_id uuid PRIMARY KEY,
 attempt_id uuid NOT NULL,
 call_id uuid NOT NULL UNIQUE,
 key_version text NOT NULL CHECK(octet_length(key_version) BETWEEN 1 AND 128),
 verified_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(verified_at)),
 FOREIGN KEY(project_id,reservation_id,attempt_id)
  REFERENCES telemetry.dispatch_reservations(project_id,reservation_id,attempt_id) ON DELETE RESTRICT,
 FOREIGN KEY(project_id,call_id)
  REFERENCES public.model_call_ledgers(project_id,call_id) ON DELETE RESTRICT
);
ALTER TABLE telemetry.dispatch_verifications OWNER TO telemetry_owner;
ALTER TABLE telemetry.dispatch_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry.dispatch_verifications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON telemetry.dispatch_verifications FROM PUBLIC,app_runtime,telemetry_dispatch_writer,telemetry_reporter,telemetry_ingestor,telemetry_operator;
DROP TRIGGER IF EXISTS dispatch_verification_immutable ON telemetry.dispatch_verifications;
CREATE TRIGGER dispatch_verification_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
 ON telemetry.dispatch_verifications FOR EACH STATEMENT EXECUTE FUNCTION telemetry.reject_mutation();

DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='telemetry_dispatch_settlement_owner') THEN
  CREATE ROLE telemetry_dispatch_settlement_owner NOLOGIN NOINHERIT;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='telemetry_dispatch_settlement_owner'
  AND (rolcanlogin OR rolbypassrls OR rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolreplication))
 OR EXISTS (SELECT 1 FROM pg_auth_members
  WHERE member='telemetry_dispatch_settlement_owner'::regrole OR roleid='telemetry_dispatch_settlement_owner'::regrole)
 THEN RAISE EXCEPTION 'Dispatch settlement owner role collision' USING ERRCODE='42501'; END IF;
END $$;

GRANT USAGE ON SCHEMA telemetry TO telemetry_dispatch_settlement_owner;
GRANT EXECUTE ON FUNCTION telemetry.dispatch_settlement_authorized(uuid) TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,ledger_call_id,invocation_id)
 ON telemetry.settlements TO telemetry_dispatch_settlement_owner;
GRANT SELECT(invocation_id,key_version,prompt_id,prompt_version,prompt_hmac_ref)
 ON telemetry.invocations TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,cost_session_id)
 ON telemetry.dispatch_reservations TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,task_id,pipeline_session_id,provider,model,prompt_id,prompt_version)
 ON telemetry.dispatch_attempts TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,call_id,converted_at)
 ON telemetry.accounting_links TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,call_id,cost_session_id,task_id,pipeline_session_id,provider,model,prompt_id,prompt_version,status)
 ON public.model_call_ledgers TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,call_id,key_version)
 ON telemetry.dispatch_verifications TO telemetry_dispatch_settlement_owner;
GRANT INSERT(project_id,reservation_id,attempt_id,call_id,key_version)
 ON telemetry.dispatch_verifications TO telemetry_dispatch_settlement_owner;
GRANT SELECT(project_id,attempt_id,sequence,kind,event_digest,ledger_call_id)
 ON telemetry.dispatch_events TO telemetry_dispatch_settlement_owner;
GRANT INSERT(project_id,attempt_id,sequence,kind,prior_kind,prior_digest,event_digest,actor_ref,ledger_call_id)
 ON telemetry.dispatch_events TO telemetry_dispatch_settlement_owner;

DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.settlements;
CREATE POLICY dispatch_settlement_read ON telemetry.settlements FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.invocations;
CREATE POLICY dispatch_settlement_read ON telemetry.invocations FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.dispatch_reservations;
CREATE POLICY dispatch_settlement_read ON telemetry.dispatch_reservations FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.dispatch_attempts;
CREATE POLICY dispatch_settlement_read ON telemetry.dispatch_attempts FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.accounting_links;
CREATE POLICY dispatch_settlement_read ON telemetry.accounting_links FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON public.model_call_ledgers;
CREATE POLICY dispatch_settlement_read ON public.model_call_ledgers FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.dispatch_verifications;
CREATE POLICY dispatch_settlement_read ON telemetry.dispatch_verifications FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_insert ON telemetry.dispatch_verifications;
CREATE POLICY dispatch_settlement_insert ON telemetry.dispatch_verifications FOR INSERT TO telemetry_dispatch_settlement_owner
 WITH CHECK(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_read ON telemetry.dispatch_events;
CREATE POLICY dispatch_settlement_read ON telemetry.dispatch_events FOR SELECT TO telemetry_dispatch_settlement_owner
 USING(telemetry.dispatch_settlement_authorized(project_id));
DROP POLICY IF EXISTS dispatch_settlement_insert ON telemetry.dispatch_events;
CREATE POLICY dispatch_settlement_insert ON telemetry.dispatch_events FOR INSERT TO telemetry_dispatch_settlement_owner
 WITH CHECK(kind='TERMINAL' AND telemetry.dispatch_settlement_authorized(project_id));

-- By design the dispatch service is trusted to invoke this only after verification.
CREATE OR REPLACE FUNCTION telemetry.record_dispatch_verification(
 p_project uuid,p_reservation uuid,p_attempt uuid,p_call uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE v_key_version text;
BEGIN
 SELECT i.key_version INTO STRICT v_key_version
 FROM telemetry.accounting_links a
 JOIN telemetry.settlements s ON s.project_id=a.project_id AND s.ledger_call_id=a.call_id
 JOIN telemetry.invocations i ON i.invocation_id=s.invocation_id
 WHERE a.project_id=p_project AND a.reservation_id=p_reservation AND a.attempt_id=p_attempt
   AND a.call_id=p_call AND a.converted_at IS NOT NULL;
 INSERT INTO telemetry.dispatch_verifications(project_id,reservation_id,attempt_id,call_id,key_version)
 VALUES(p_project,p_reservation,p_attempt,p_call,v_key_version)
 ON CONFLICT(reservation_id) DO NOTHING;
 IF NOT EXISTS (
  SELECT 1 FROM telemetry.dispatch_verifications v WHERE v.project_id=p_project
   AND v.reservation_id=p_reservation AND v.attempt_id=p_attempt AND v.call_id=p_call
   AND v.key_version=v_key_version
 ) THEN RAISE EXCEPTION 'DISPATCH_BINDING_CONFLICT' USING ERRCODE='23505'; END IF;
EXCEPTION
 WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION 'DISPATCH_SETTLEMENT_PENDING' USING ERRCODE='23514';
 WHEN unique_violation THEN RAISE EXCEPTION 'DISPATCH_BINDING_CONFLICT' USING ERRCODE='23505';
END $$;
ALTER FUNCTION telemetry.record_dispatch_verification(uuid,uuid,uuid,uuid) OWNER TO telemetry_dispatch_settlement_owner;
REVOKE ALL ON FUNCTION telemetry.record_dispatch_verification(uuid,uuid,uuid,uuid) FROM PUBLIC,app_runtime;
GRANT EXECUTE ON FUNCTION telemetry.record_dispatch_verification(uuid,uuid,uuid,uuid) TO telemetry_dispatch_writer;

CREATE OR REPLACE FUNCTION telemetry.settle_dispatch_attempt(p_reservation uuid,p_attempt uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE b record; v_key_version text; v_terminal uuid; v_digest text; v_terminal_digest text;
BEGIN
 SELECT a.project_id,a.call_id,l.prompt_id,l.prompt_version,e.event_digest
 INTO b
 FROM telemetry.accounting_links a
 JOIN telemetry.dispatch_reservations r USING(project_id,reservation_id,attempt_id)
 JOIN telemetry.dispatch_attempts d USING(project_id,reservation_id,attempt_id)
 JOIN public.model_call_ledgers l ON l.project_id=a.project_id AND l.call_id=a.call_id
 JOIN telemetry.dispatch_events e ON e.project_id=a.project_id AND e.attempt_id=a.attempt_id
 WHERE a.reservation_id=p_reservation AND a.attempt_id=p_attempt AND a.converted_at IS NOT NULL
   AND e.sequence=2 AND e.kind='DISPATCH_STARTED' AND l.status<>'BLOCKED_PREFLIGHT'
   AND l.cost_session_id=r.cost_session_id AND l.task_id=d.task_id
   AND l.pipeline_session_id IS NOT DISTINCT FROM d.pipeline_session_id
   AND l.provider=d.provider AND l.model=d.model AND l.prompt_id=d.prompt_id AND l.prompt_version=d.prompt_version;
 IF NOT FOUND THEN
  IF EXISTS (
   SELECT 1 FROM telemetry.dispatch_attempts d
   JOIN telemetry.dispatch_events e USING(project_id,attempt_id)
   WHERE d.attempt_id=p_attempt AND d.reservation_id<>p_reservation AND e.sequence=3 AND e.kind='TERMINAL'
  ) THEN RAISE EXCEPTION 'DISPATCH_BINDING_CONFLICT' USING ERRCODE='23505'; END IF;
  RAISE EXCEPTION 'DISPATCH_SETTLEMENT_PENDING' USING ERRCODE='23514';
 END IF;

 SELECT i.key_version INTO STRICT v_key_version
 FROM telemetry.settlements s
 JOIN telemetry.invocations i ON i.invocation_id=s.invocation_id
 WHERE s.project_id=b.project_id AND s.ledger_call_id=b.call_id
   AND i.prompt_id=b.prompt_id AND i.prompt_version=b.prompt_version
   AND i.prompt_hmac_ref ~ '^[a-f0-9]{64}$';
 IF NOT EXISTS (
  SELECT 1 FROM telemetry.dispatch_verifications v WHERE v.project_id=b.project_id
    AND v.reservation_id=p_reservation AND v.attempt_id=p_attempt AND v.call_id=b.call_id
    AND v.key_version=v_key_version
 ) THEN RAISE EXCEPTION 'DISPATCH_SETTLEMENT_PENDING' USING ERRCODE='23514'; END IF;

 v_digest:=encode(public.digest(convert_to(jsonb_build_array('dispatch-terminal-v1',b.project_id,p_attempt,
   p_reservation,b.call_id,b.event_digest,v_key_version)::text,'UTF8'),'sha256'),'hex');
 INSERT INTO telemetry.dispatch_events(project_id,attempt_id,sequence,kind,prior_kind,prior_digest,event_digest,actor_ref,ledger_call_id)
 VALUES(b.project_id,p_attempt,3,'TERMINAL','DISPATCH_STARTED',b.event_digest,v_digest,session_user,b.call_id)
 ON CONFLICT(project_id,attempt_id,sequence) DO NOTHING;
 SELECT e.ledger_call_id,e.event_digest INTO v_terminal,v_terminal_digest FROM telemetry.dispatch_events e
 WHERE e.project_id=b.project_id AND e.attempt_id=p_attempt AND e.sequence=3 AND e.kind='TERMINAL';
 IF v_terminal IS DISTINCT FROM b.call_id OR v_terminal_digest IS DISTINCT FROM v_digest THEN
  RAISE EXCEPTION 'DISPATCH_BINDING_CONFLICT' USING ERRCODE='23505';
 END IF;
 RETURN v_terminal;
EXCEPTION
 WHEN no_data_found OR too_many_rows THEN RAISE EXCEPTION 'DISPATCH_SETTLEMENT_PENDING' USING ERRCODE='23514';
 WHEN unique_violation THEN RAISE EXCEPTION 'DISPATCH_BINDING_CONFLICT' USING ERRCODE='23505';
END $$;
ALTER FUNCTION telemetry.settle_dispatch_attempt(uuid,uuid) OWNER TO telemetry_dispatch_settlement_owner;
REVOKE ALL ON FUNCTION telemetry.settle_dispatch_attempt(uuid,uuid) FROM PUBLIC,app_runtime;
GRANT EXECUTE ON FUNCTION telemetry.settle_dispatch_attempt(uuid,uuid) TO telemetry_dispatch_writer;

COMMIT;
