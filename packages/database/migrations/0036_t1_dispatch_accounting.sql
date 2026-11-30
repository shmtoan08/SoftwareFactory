BEGIN;

DO $$
DECLARE owner_name name;
BEGIN
 FOREACH owner_name IN ARRAY ARRAY['telemetry_accounting_link_owner','telemetry_accounting_conversion_owner']::name[]
 LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=owner_name) THEN
   EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT',owner_name);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname=owner_name AND
   (r.rolcanlogin OR r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication
    OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))) THEN
   RAISE EXCEPTION 'Accounting owner role collision' USING ERRCODE='42501';
  END IF;
 END LOOP;
END $$;

ALTER TABLE telemetry.service_projects DROP CONSTRAINT IF EXISTS service_projects_capability_check;
ALTER TABLE telemetry.service_projects ADD CONSTRAINT service_projects_capability_check
 CHECK(capability IN ('ingest','read','operator','dispatch','accounting'));

CREATE TABLE IF NOT EXISTS telemetry.accounting_links (
 project_id uuid NOT NULL,
 reservation_id uuid PRIMARY KEY,
 attempt_id uuid NOT NULL,
 call_id uuid NOT NULL UNIQUE,
 totals_applied boolean NOT NULL,
 linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 converted_at timestamptz,
 FOREIGN KEY (project_id,reservation_id,attempt_id)
  REFERENCES telemetry.dispatch_reservations(project_id,reservation_id,attempt_id) ON DELETE RESTRICT,
 FOREIGN KEY (project_id,call_id)
  REFERENCES public.model_call_ledgers(project_id,call_id) ON DELETE RESTRICT
);
ALTER TABLE telemetry.accounting_links OWNER TO telemetry_owner;
ALTER TABLE telemetry.accounting_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry.accounting_links FORCE ROW LEVEL SECURITY;
REVOKE ALL ON telemetry.accounting_links FROM PUBLIC,app_runtime;
GRANT USAGE ON SCHEMA telemetry TO telemetry_accounting_link_owner,telemetry_accounting_conversion_owner,app_runtime;

GRANT SELECT(project_id,reservation_id,attempt_id,cost_session_id) ON telemetry.dispatch_reservations TO telemetry_accounting_link_owner;
GRANT SELECT(project_id,reservation_id,attempt_id,task_id,pipeline_session_id,provider,model) ON telemetry.dispatch_attempts TO telemetry_accounting_link_owner;
GRANT SELECT(project_id,attempt_id,kind) ON telemetry.dispatch_events TO telemetry_accounting_link_owner;
GRANT SELECT(project_id,reservation_id) ON telemetry.dispatch_reservation_releases TO telemetry_accounting_link_owner;
GRANT SELECT(project_id,cost_session_id,tokens_used_total,cost_used_micro_usd) ON public.model_cost_sessions TO telemetry_accounting_link_owner;
GRANT SELECT(xmin,project_id,call_id,cost_session_id,task_id,pipeline_session_id,provider,model,actual_total_tokens,actual_cost_micro_usd,status) ON public.model_call_ledgers TO telemetry_accounting_link_owner;
GRANT INSERT(project_id,reservation_id,attempt_id,call_id,totals_applied) ON telemetry.accounting_links TO telemetry_accounting_link_owner;

DO $$
DECLARE relation_name text;
BEGIN
 FOREACH relation_name IN ARRAY ARRAY['telemetry.dispatch_reservations','telemetry.dispatch_attempts','telemetry.dispatch_events',
  'telemetry.dispatch_reservation_releases','public.model_cost_sessions','public.model_call_ledgers']
 LOOP
  EXECUTE format('DROP POLICY IF EXISTS accounting_link_read ON %s',relation_name);
  EXECUTE format('CREATE POLICY accounting_link_read ON %s FOR SELECT TO telemetry_accounting_link_owner USING (true)',relation_name);
 END LOOP;
END $$;
DROP POLICY IF EXISTS accounting_link_insert ON telemetry.accounting_links;
CREATE POLICY accounting_link_insert ON telemetry.accounting_links FOR INSERT TO telemetry_accounting_link_owner WITH CHECK (true);

CREATE OR REPLACE FUNCTION telemetry.link_dispatch_accounting(
 p_reservation uuid,p_attempt uuid,p_call uuid,p_totals_applied boolean,p_snapshot txid_snapshot
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 ledger record;
 current_xid bigint;
 ledger_xid bigint;
BEGIN
 IF p_reservation IS NULL OR p_attempt IS NULL OR p_call IS NULL OR p_totals_applied IS NULL OR p_snapshot IS NULL
  OR txid_snapshot_xmax(p_snapshot)>txid_snapshot_xmax(txid_current_snapshot()) THEN
  RAISE EXCEPTION 'DISPATCH_ACCOUNTING_LINK_INVALID' USING ERRCODE='23514';
 END IF;
 SELECT l.project_id,l.xmin::text::bigint AS low_xid
 INTO ledger
 FROM public.model_call_ledgers l
 JOIN telemetry.dispatch_reservations r ON r.project_id=l.project_id AND r.cost_session_id=l.cost_session_id
 JOIN telemetry.dispatch_attempts a ON a.project_id=r.project_id AND a.reservation_id=r.reservation_id AND a.attempt_id=r.attempt_id
 JOIN public.model_cost_sessions s ON s.project_id=l.project_id AND s.cost_session_id=l.cost_session_id
 WHERE l.call_id=p_call AND r.reservation_id=p_reservation AND r.attempt_id=p_attempt
  AND l.task_id=a.task_id AND l.pipeline_session_id IS NOT DISTINCT FROM a.pipeline_session_id
  AND l.provider=a.provider AND l.model=a.model AND l.status<>'BLOCKED_PREFLIGHT'
  AND (NOT p_totals_applied OR (s.tokens_used_total>=l.actual_total_tokens AND s.cost_used_micro_usd>=l.actual_cost_micro_usd))
  AND EXISTS (SELECT 1 FROM telemetry.dispatch_events e WHERE e.project_id=r.project_id AND e.attempt_id=r.attempt_id AND e.kind='DISPATCH_STARTED')
  AND NOT EXISTS (SELECT 1 FROM telemetry.dispatch_reservation_releases d WHERE d.project_id=r.project_id AND d.reservation_id=r.reservation_id);
 IF NOT FOUND THEN
  RAISE EXCEPTION 'DISPATCH_ACCOUNTING_LINK_INVALID' USING ERRCODE='23514';
 END IF;

 -- Expand the tuple's 32-bit XID in the current epoch, choosing the closest epoch.
 current_xid:=txid_current();
 ledger_xid:=current_xid-current_xid%4294967296+ledger.low_xid;
 IF ledger_xid-current_xid>=2147483648 THEN ledger_xid:=ledger_xid-4294967296;
 ELSIF current_xid-ledger_xid>=2147483648 THEN ledger_xid:=ledger_xid+4294967296;
 END IF;
 IF ledger.low_xid<3 OR ledger_xid<0
  OR (ledger_xid<>current_xid AND txid_visible_in_snapshot(ledger_xid,p_snapshot)) THEN
  RAISE EXCEPTION 'DISPATCH_ACCOUNTING_LINK_INVALID' USING ERRCODE='23514';
 END IF;
 INSERT INTO telemetry.accounting_links(project_id,reservation_id,attempt_id,call_id,totals_applied)
 VALUES (ledger.project_id,p_reservation,p_attempt,p_call,p_totals_applied);
 RETURN true;
END $$;
ALTER FUNCTION telemetry.link_dispatch_accounting(uuid,uuid,uuid,boolean,txid_snapshot) OWNER TO telemetry_accounting_link_owner;
REVOKE ALL ON FUNCTION telemetry.link_dispatch_accounting(uuid,uuid,uuid,boolean,txid_snapshot) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.link_dispatch_accounting(uuid,uuid,uuid,boolean,txid_snapshot) TO app_runtime;

GRANT SELECT(project_id,principal_oid,principal_name,capability) ON telemetry.service_projects TO telemetry_accounting_conversion_owner;
DROP POLICY IF EXISTS accounting_registry_read ON telemetry.service_projects;
CREATE POLICY accounting_registry_read ON telemetry.service_projects FOR SELECT TO telemetry_accounting_conversion_owner
 USING(capability='accounting');

CREATE OR REPLACE FUNCTION telemetry.accounting_conversion_authorized(p_project uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT EXISTS (
  SELECT 1 FROM pg_roles r JOIN telemetry.service_projects s ON s.principal_oid=r.oid AND s.principal_name=r.rolname
  WHERE r.rolname=session_user AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreaterole
   AND NOT r.rolcreatedb AND NOT r.rolbypassrls AND NOT r.rolreplication
   AND NOT pg_has_role(r.oid,'app_runtime','MEMBER')
   AND pg_has_role(r.oid,'telemetry_cost_guard','MEMBER')
   AND s.project_id=p_project AND s.capability='accounting');
$$;
ALTER FUNCTION telemetry.accounting_conversion_authorized(uuid) OWNER TO telemetry_accounting_conversion_owner;
REVOKE ALL ON FUNCTION telemetry.accounting_conversion_authorized(uuid) FROM PUBLIC;

GRANT SELECT(project_id,reservation_id,cost_session_id) ON telemetry.dispatch_reservations TO telemetry_accounting_conversion_owner;
GRANT SELECT(project_id,reservation_id,call_id,converted_at,totals_applied) ON telemetry.accounting_links TO telemetry_accounting_conversion_owner;
GRANT SELECT(project_id,call_id,actual_total_tokens,actual_cost_micro_usd) ON public.model_call_ledgers TO telemetry_accounting_conversion_owner;
GRANT SELECT(project_id,cost_session_id,tokens_used_total,cost_used_micro_usd),
 UPDATE(tokens_used_total,cost_used_micro_usd) ON public.model_cost_sessions TO telemetry_accounting_conversion_owner;
GRANT UPDATE(converted_at) ON telemetry.accounting_links TO telemetry_accounting_conversion_owner;
GRANT INSERT(project_id,reservation_id,actor_ref,released_at) ON telemetry.dispatch_reservation_releases TO telemetry_accounting_conversion_owner;

DO $$
DECLARE relation_name text;
BEGIN
 FOREACH relation_name IN ARRAY ARRAY['telemetry.dispatch_reservations','telemetry.accounting_links','public.model_cost_sessions','public.model_call_ledgers']
 LOOP
  EXECUTE format('DROP POLICY IF EXISTS accounting_conversion_read ON %s',relation_name);
  EXECUTE format('CREATE POLICY accounting_conversion_read ON %s FOR SELECT TO telemetry_accounting_conversion_owner USING (telemetry.accounting_conversion_authorized(project_id))',relation_name);
 END LOOP;
 FOREACH relation_name IN ARRAY ARRAY['telemetry.accounting_links','public.model_cost_sessions']
 LOOP
  EXECUTE format('DROP POLICY IF EXISTS accounting_conversion_update ON %s',relation_name);
  EXECUTE format('CREATE POLICY accounting_conversion_update ON %s FOR UPDATE TO telemetry_accounting_conversion_owner USING (telemetry.accounting_conversion_authorized(project_id)) WITH CHECK (telemetry.accounting_conversion_authorized(project_id))',relation_name);
 END LOOP;
END $$;
DROP POLICY IF EXISTS accounting_retire_hold ON telemetry.dispatch_reservation_releases;
CREATE POLICY accounting_retire_hold ON telemetry.dispatch_reservation_releases FOR INSERT TO telemetry_accounting_conversion_owner
 WITH CHECK (telemetry.accounting_conversion_authorized(project_id));

CREATE OR REPLACE FUNCTION telemetry.convert_dispatch_accounting(p_project uuid,p_reservation uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 session_id uuid;
 book record;
 costs record;
 required record;
 conversion_time timestamptz;
BEGIN
 IF NOT telemetry.accounting_conversion_authorized(p_project) THEN
  RAISE EXCEPTION 'DISPATCH_AUTHORITY_DENIED' USING ERRCODE='42501';
 END IF;
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'DISPATCH_ACCOUNTING_ISOLATION_INVALID' USING ERRCODE='22023';
 END IF;
 SELECT r.cost_session_id INTO session_id FROM telemetry.dispatch_reservations r
 WHERE r.project_id=p_project AND r.reservation_id=p_reservation
  AND EXISTS (SELECT 1 FROM telemetry.accounting_links a
   WHERE a.project_id=r.project_id AND a.reservation_id=r.reservation_id);
 IF NOT FOUND THEN RETURN 'unlinked'; END IF;

 -- Use the same session row lock as Reserve and finalize, including zero-delta conversion.
 SELECT s.tokens_used_total,s.cost_used_micro_usd INTO STRICT costs
 FROM public.model_cost_sessions s WHERE s.project_id=p_project AND s.cost_session_id=session_id FOR UPDATE;
 SELECT a.converted_at,a.totals_applied,l.actual_total_tokens,l.actual_cost_micro_usd INTO book
 FROM telemetry.accounting_links a JOIN public.model_call_ledgers l USING(project_id,call_id)
 WHERE a.project_id=p_project AND a.reservation_id=p_reservation;
 IF NOT FOUND THEN RETURN 'unlinked'; END IF;
 IF book.converted_at IS NOT NULL THEN RETURN 'already_converted'; END IF;

 IF NOT book.totals_applied THEN
  UPDATE public.model_cost_sessions s
  SET tokens_used_total=s.tokens_used_total+book.actual_total_tokens,
      cost_used_micro_usd=s.cost_used_micro_usd+book.actual_cost_micro_usd
  WHERE s.project_id=p_project AND s.cost_session_id=session_id
  RETURNING s.tokens_used_total,s.cost_used_micro_usd INTO STRICT costs;
 END IF;
 conversion_time:=clock_timestamp();
 UPDATE telemetry.accounting_links a SET converted_at=conversion_time
 WHERE a.project_id=p_project AND a.reservation_id=p_reservation;

 SELECT COALESCE(sum(l.actual_total_tokens),0) AS all_tokens,
        COALESCE(sum(l.actual_cost_micro_usd),0) AS all_cost,
        COALESCE(sum(l.actual_total_tokens) FILTER(WHERE a.converted_at IS NOT NULL),0) AS booked_tokens,
        COALESCE(sum(l.actual_cost_micro_usd) FILTER(WHERE a.converted_at IS NOT NULL),0) AS booked_cost,
        count(*) FILTER(WHERE a.converted_at IS NULL) AS pending
 INTO required
 FROM telemetry.dispatch_reservations r
 JOIN telemetry.accounting_links a USING(project_id,reservation_id)
 JOIN public.model_call_ledgers l USING(project_id,call_id)
 WHERE r.project_id=p_project AND r.cost_session_id=session_id;

 IF costs.tokens_used_total<required.booked_tokens OR costs.cost_used_micro_usd<required.booked_cost
  OR (required.pending=0 AND (costs.tokens_used_total<required.all_tokens OR costs.cost_used_micro_usd<required.all_cost)) THEN
  RAISE EXCEPTION 'DISPATCH_ACCOUNTING_TOTALS_INCOMPLETE' USING ERRCODE='23514';
 END IF;
 INSERT INTO telemetry.dispatch_reservation_releases(project_id,reservation_id,actor_ref,released_at)
 VALUES(p_project,p_reservation,session_user,conversion_time);
 RETURN 'converted';
END $$;
ALTER FUNCTION telemetry.convert_dispatch_accounting(uuid,uuid) OWNER TO telemetry_accounting_conversion_owner;
REVOKE ALL ON FUNCTION telemetry.convert_dispatch_accounting(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.convert_dispatch_accounting(uuid,uuid) TO telemetry_cost_guard;
COMMIT;
