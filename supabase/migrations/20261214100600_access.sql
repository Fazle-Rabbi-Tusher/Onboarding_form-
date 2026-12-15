-- =============================================================================
-- 20261214100600_access.sql
-- Session-derived context, explicit permission resolution, row-level security and grants.
--
-- Two independent layers decide every read and write:
--   1. Guarded functions authorise from the verified JWT, the live portal session, the
--      server-held active company, current membership or grant, and the named permission.
--   2. Row-level security then confines the definer role to the single company held by the
--      caller's live session, so a function that forgot a predicate still cannot cross
--      tenants. Workers are confined to the company of the job they have claimed.
--
-- Policy dependency order is acyclic by construction:
--   live_session() -> (memberships, operators, grants) -> companies -> rls_company()
--   -> every other tenant table.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Live session resolution from verified claims
-- ---------------------------------------------------------------------------
create type portal_private.session_row as (
  session_id uuid,
  user_id uuid,
  company_id uuid,
  context_kind text,
  context_version integer,
  support_grant_id uuid,
  step_up_at timestamptz
);

-- The one place that decides whether the verified JWT belongs to a live portal session.
-- A provider login without a registered portal session resolves to no row.
create or replace function portal_private.live_session()
returns setof portal_private.session_row
language sql
stable
set search_path = ''
as $$
  select s.id, s.user_id, s.active_company_id, s.context_kind, s.context_version,
         s.support_grant_id, s.step_up_at
  from portal_private.sessions s
  join portal_private.user_security us on us.user_id = s.user_id
  join portal_private.profiles p on p.user_id = s.user_id
  join portal_private.factor_bindings fb
    on fb.user_id = s.user_id and fb.factor_id = s.factor_id and fb.state = 'approved'
  where s.provider_session_id = portal_private.claim_session_id()
    and s.user_id = portal_private.claim_uid()
    and portal_private.claim_aal() = 'aal2'
    and s.stage = 'active'
    and s.revoked_at is null
    and s.idle_expires_at > now()
    and s.absolute_expires_at > now()
    and s.security_epoch = us.security_epoch
    and us.frozen_at is null
    and p.disabled_at is null
  limit 1;
$$;

create or replace function portal_private.rls_uid()
returns uuid
language sql
stable
set search_path = ''
as $$
  select ls.user_id from portal_private.live_session() ls;
$$;

-- The company held by the session, without validating company state. Used only by the
-- policies on memberships and companies, which must not depend on rls_company().
create or replace function portal_private.rls_session_company()
returns uuid
language sql
stable
set search_path = ''
as $$
  select ls.company_id from portal_private.live_session() ls;
$$;

create or replace function portal_private.rls_is_operator()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from portal_private.live_session() ls
    join portal_private.operators o on o.user_id = ls.user_id and o.state = 'active');
$$;

create or replace function portal_private.rls_has_control(p_permission text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from portal_private.live_session() ls
    join portal_private.operators o on o.user_id = ls.user_id and o.state = 'active'
    join portal_private.operator_permissions op on op.user_id = o.user_id
    where op.permission = p_permission);
$$;

-- The company every tenant policy binds to. It is the session's active company only while
-- the company is in a state the context may use and the caller's basis for being there
-- (membership, operator role or support grant) is still valid right now.
create or replace function portal_private.rls_company()
returns uuid
language sql
stable
set search_path = ''
as $$
  select c.id
  from portal_private.live_session() ls
  join portal.companies c on c.id = ls.company_id
  where case ls.context_kind
    when 'member' then
      c.state = 'active'
      and exists (
        select 1 from portal.memberships m
        where m.company_id = c.id and m.user_id = ls.user_id and m.state = 'active')
    when 'control' then
      c.state in ('setup', 'active', 'suspended')
      and exists (
        select 1 from portal_private.operators o
        where o.user_id = ls.user_id and o.state = 'active')
    when 'support' then
      c.state = 'active'
      and exists (
        select 1 from portal_private.operators o
        where o.user_id = ls.user_id and o.state = 'active')
      and exists (
        select 1 from portal_private.support_grants g
        where g.id = ls.support_grant_id
          and g.operator_user_id = ls.user_id
          and g.company_id = c.id
          and g.state = 'approved'
          and g.revoked_at is null
          and g.expires_at > now())
    else false
  end;
$$;

-- Worker scope: the company of the job currently being processed, set transaction-locally
-- by worker_api functions after a claim.
create or replace function portal_private.job_company()
returns uuid
language sql
stable
set search_path = ''
as $$
  select portal_private.try_uuid(current_setting('portal.job_company', true));
$$;

-- ---------------------------------------------------------------------------
-- Function-level context and permission checks
-- ---------------------------------------------------------------------------
create type portal_private.ctx_t as (
  user_id uuid,
  session_id uuid,
  company_id uuid,
  context_kind text,
  context_version integer,
  support_grant_id uuid,
  step_up_at timestamptz,
  permissions text[]
);

create or replace function portal_private.session_ctx()
returns portal_private.ctx_t
language plpgsql
stable
set search_path = ''
as $$
declare
  v_row portal_private.session_row;
  v_ctx portal_private.ctx_t;
begin
  select * into v_row from portal_private.live_session();
  if v_row.session_id is null then
    perform portal_private.fail(401, 'unauthenticated');
  end if;
  v_ctx.user_id := v_row.user_id;
  v_ctx.session_id := v_row.session_id;
  v_ctx.company_id := v_row.company_id;
  v_ctx.context_kind := v_row.context_kind;
  v_ctx.context_version := v_row.context_version;
  v_ctx.support_grant_id := v_row.support_grant_id;
  v_ctx.step_up_at := v_row.step_up_at;
  v_ctx.permissions := array[]::text[];
  return v_ctx;
end;
$$;

create or replace function portal_private.effective_permissions(
  p_user_id uuid, p_company_id uuid, p_context_kind text, p_support_grant_id uuid)
returns text[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(distinct perm order by perm), array[]::text[])
  from (
    select unnest(portal_private.role_permissions(r.role)) as perm
    from portal.membership_roles r
    join portal.memberships m on m.company_id = r.company_id and m.user_id = r.user_id
    where p_context_kind = 'member'
      and r.company_id = p_company_id and r.user_id = p_user_id and m.state = 'active'
    union all
    select a.authority
    from portal.membership_authorities a
    join portal.memberships m on m.company_id = a.company_id and m.user_id = a.user_id
    where p_context_kind = 'member'
      and a.company_id = p_company_id and a.user_id = p_user_id and m.state = 'active'
      and (a.expires_at is null or a.expires_at > now())
    union all
    select unnest(portal_private.control_context_permissions(op.permission))
    from portal_private.operator_permissions op
    join portal_private.operators o on o.user_id = op.user_id and o.state = 'active'
    where p_context_kind = 'control' and op.user_id = p_user_id
    union all
    select g_perm
    from portal_private.support_grants g
    cross join lateral unnest(g.permissions) as g_perm
    where p_context_kind = 'support'
      and g.id = p_support_grant_id and g.operator_user_id = p_user_id and g.company_id = p_company_id
      and g.state = 'approved' and g.revoked_at is null and g.expires_at > now()
      and g_perm = any (portal_private.support_grantable_permissions())
  ) granted;
$$;

-- Validates the browser's expected context against the server-held one. The company id
-- from the browser is an untrusted selector: it can only make the call fail, never widen it.
create or replace function portal_private.company_ctx(p_ctx jsonb)
returns portal_private.ctx_t
language plpgsql
stable
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t;
  v_expected_company uuid := portal_private.try_uuid(p_ctx ->> 'companyId');
  v_expected_version integer;
begin
  v_ctx := portal_private.session_ctx();
  if v_ctx.company_id is null then
    perform portal_private.fail(409, 'no_context');
  end if;
  if coalesce(p_ctx ->> 'contextVersion', '') !~ '^[0-9]{1,9}$' then
    perform portal_private.fail(409, 'stale_context');
  end if;
  v_expected_version := (p_ctx ->> 'contextVersion')::integer;
  if v_expected_company is null
     or v_expected_company <> v_ctx.company_id
     or v_expected_version <> v_ctx.context_version then
    perform portal_private.fail(409, 'stale_context');
  end if;
  if portal_private.rls_company() is distinct from v_ctx.company_id then
    -- Suspended company, removed membership, expired grant: indistinguishable from the outside.
    perform portal_private.fail(403, 'context_unavailable');
  end if;
  v_ctx.permissions := portal_private.effective_permissions(
    v_ctx.user_id, v_ctx.company_id, v_ctx.context_kind, v_ctx.support_grant_id);
  return v_ctx;
end;
$$;

create or replace function portal_private.has_perm(p_ctx portal_private.ctx_t, p_permission text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_permission = any (coalesce(p_ctx.permissions, array[]::text[]));
$$;

create or replace function portal_private.require_perm(p_ctx portal_private.ctx_t, p_permission text)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if not portal_private.has_perm(p_ctx, p_permission) then
    perform portal_private.fail(403, 'forbidden');
  end if;
end;
$$;

-- Operator-level context for IC workspace functions that are not inside one company.
create or replace function portal_private.control_ctx(p_permission text)
returns portal_private.ctx_t
language plpgsql
stable
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t;
begin
  v_ctx := portal_private.session_ctx();
  if not portal_private.rls_has_control(p_permission) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return v_ctx;
end;
$$;

-- A fresh authenticator check within the last five minutes. A token refresh never counts.
create or replace function portal_private.require_fresh_step_up(p_ctx portal_private.ctx_t)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_ctx.step_up_at is null or p_ctx.step_up_at < now() - interval '5 minutes' then
    perform portal_private.fail(403, 'step_up_required');
  end if;
end;
$$;

-- Consumes a single-use proof bound to this session, company, action, object, revision and
-- content digest. Runs inside the business transaction: if the write rolls back, so does
-- the consumption.
create or replace function portal_private.consume_proof(
  p_ctx portal_private.ctx_t,
  p_proof text,
  p_action text,
  p_object_id uuid,
  p_revision integer,
  p_content_digest bytea)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_proof portal_private.action_proofs%rowtype;
begin
  if p_proof is null or p_proof !~ '^[A-Za-z0-9_-]{32,128}$' then
    perform portal_private.fail(403, 'step_up_required');
  end if;
  select * into v_proof
  from portal_private.action_proofs
  where token_digest = portal_private.digest_text(p_proof)
  for update;
  if not found
     or v_proof.session_id <> p_ctx.session_id
     or v_proof.user_id <> p_ctx.user_id
     or v_proof.company_id is distinct from p_ctx.company_id
     or v_proof.action <> p_action
     or v_proof.object_id is distinct from p_object_id
     or v_proof.object_revision is distinct from p_revision
     or v_proof.content_digest is distinct from p_content_digest
     or v_proof.consumed_at is not null
     or v_proof.expires_at <= now() then
    perform portal_private.fail(403, 'step_up_required');
  end if;
  update portal_private.action_proofs set consumed_at = now() where id = v_proof.id;
  return v_proof.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Audit writer. Only allowlisted keys with short machine values survive.
-- ---------------------------------------------------------------------------
create or replace function portal_private.audit_detail(p_detail jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
  from jsonb_each(coalesce(p_detail, '{}'::jsonb)) e
  where e.key in (
      'kind', 'role', 'roles', 'revision', 'from', 'to', 'decision', 'reason_code', 'count',
      'adapter', 'error_code', 'quantity', 'mapping_version', 'channel', 'stage', 'context',
      'authority', 'permission', 'version', 'outcome', 'attempt', 'scan', 'category',
      'urgent', 'immediate', 'state', 'source', 'rows', 'action', 'task', 'movement', 'scope',
      'reference', 'http_status', 'code', 'line_no', 'batch_state')
    and (
      jsonb_typeof(e.value) in ('number', 'boolean')
      or (jsonb_typeof(e.value) = 'string' and (e.value #>> '{}') ~ '^[A-Za-z0-9_.:#/+-]{0,64}$')
      or (jsonb_typeof(e.value) = 'array' and length(e.value::text) <= 200
          and not exists (
            select 1 from jsonb_array_elements(e.value) x
            where jsonb_typeof(x) <> 'string' or (x #>> '{}') !~ '^[A-Za-z0-9_.:-]{0,40}$'))
    );
$$;

create or replace function portal_private.request_correlation_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select portal_private.try_uuid(
    coalesce(nullif(current_setting('request.headers', true), ''), '{}')::jsonb ->> 'x-correlation-id');
$$;

create or replace function portal_private.audit_write(
  p_company_id uuid,
  p_actor_id uuid,
  p_actor_kind text,
  p_action text,
  p_object_type text,
  p_object_id uuid,
  p_result text,
  p_detail jsonb default '{}'::jsonb,
  p_correlation_id uuid default null)
returns void
language sql
set search_path = ''
as $$
  insert into portal.audit_events
    (company_id, actor_id, actor_kind, action, object_type, object_id, result, correlation_id, detail)
  values
    (p_company_id, p_actor_id, p_actor_kind, p_action, p_object_type, p_object_id, p_result,
     coalesce(p_correlation_id, portal_private.request_correlation_id()),
     portal_private.audit_detail(p_detail));
$$;

create or replace function portal_private.actor_kind(p_ctx portal_private.ctx_t)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when p_ctx.context_kind in ('control', 'support') then 'operator' else 'user' end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security on every tenant table: enabled and forced.
-- ---------------------------------------------------------------------------
do $rls$
declare
  v_table text;
begin
  for v_table in select tablename from pg_catalog.pg_tables where schemaname = 'portal' loop
    execute format('alter table portal.%I enable row level security', v_table);
    execute format('alter table portal.%I force row level security', v_table);
    execute format('revoke all on table portal.%I from public, anon, authenticated, service_role', v_table);
  end loop;
end
$rls$;

-- Uniform tenant policies: the user path sees only the live session's company; the
-- worker path sees only the company of the job it is processing.
do $policies$
declare
  v_table text;
  v_tables text[] := array[
    'company_counters', 'company_domains', 'company_contacts', 'invitations',
    'idempotency_keys', 'delivery_attempts', 'retention_settings', 'legal_holds',
    'export_jobs', 'purge_jobs', 'employees', 'forms', 'form_versions', 'drafts', 'requests',
    'request_revisions', 'request_lines', 'request_requirements', 'decisions', 'request_events',
    'tasks', 'products', 'stock', 'stock_movements', 'reservations', 'assignments',
    'import_batches', 'stock_sources', 'sync_snapshots', 'stock_disputes',
    'integration_mappings', 'ticket_links', 'files', 'mock_tickets'];
begin
  foreach v_table in array v_tables loop
    execute format(
      'create policy tenant_user on portal.%I for all to portal_definer
         using (company_id = (select portal_private.rls_company()))
         with check (company_id = (select portal_private.rls_company()))', v_table);
    execute format(
      'create policy tenant_job on portal.%I for all to portal_job_definer
         using (company_id = (select portal_private.job_company()))
         with check (company_id = (select portal_private.job_company()))', v_table);
  end loop;
end
$policies$;

-- Companies. No dependency on rls_company().
create policy companies_user_read on portal.companies for select to portal_definer
  using (
    id = (select portal_private.rls_session_company())
    or exists (
      select 1 from portal.memberships m
      where m.company_id = companies.id
        and m.user_id = (select portal_private.rls_uid())
        and m.state = 'active')
    or (select portal_private.rls_has_control('control.company.read')));
create policy companies_user_insert on portal.companies for insert to portal_definer
  with check ((select portal_private.rls_has_control('control.company.register')));
create policy companies_user_update on portal.companies for update to portal_definer
  using (id = (select portal_private.rls_session_company()))
  with check (id = (select portal_private.rls_session_company()));
create policy companies_job_read on portal.companies for select to portal_job_definer using (true);
create policy companies_gateway_read on portal.companies for select to portal_session_definer using (true);

-- The counter row is created when an operator registers the company.
create policy company_counters_register on portal.company_counters for insert to portal_definer
  with check ((select portal_private.rls_has_control('control.company.register')));

-- Memberships and roles. No dependency on rls_company().
create policy memberships_user_read on portal.memberships for select to portal_definer
  using (user_id = (select portal_private.rls_uid())
         or company_id = (select portal_private.rls_session_company()));
create policy memberships_user_write on portal.memberships for all to portal_definer
  using (company_id = (select portal_private.rls_session_company()))
  with check (company_id = (select portal_private.rls_session_company()));
create policy memberships_gateway on portal.memberships for all to portal_session_definer using (true) with check (true);
create policy memberships_job on portal.memberships for select to portal_job_definer
  using (company_id = (select portal_private.job_company()));

create policy membership_roles_user_read on portal.membership_roles for select to portal_definer
  using (user_id = (select portal_private.rls_uid())
         or company_id = (select portal_private.rls_session_company()));
create policy membership_roles_user_write on portal.membership_roles for all to portal_definer
  using (company_id = (select portal_private.rls_session_company()))
  with check (company_id = (select portal_private.rls_session_company()));
create policy membership_roles_gateway on portal.membership_roles for all to portal_session_definer using (true) with check (true);
create policy membership_roles_job on portal.membership_roles for select to portal_job_definer
  using (company_id = (select portal_private.job_company()));

create policy membership_authorities_user_read on portal.membership_authorities for select to portal_definer
  using (user_id = (select portal_private.rls_uid())
         or company_id = (select portal_private.rls_session_company()));
create policy membership_authorities_user_write on portal.membership_authorities for all to portal_definer
  using (company_id = (select portal_private.rls_session_company()))
  with check (company_id = (select portal_private.rls_session_company()));
create policy membership_authorities_gateway on portal.membership_authorities for select to portal_session_definer using (true);

-- Invitations are redeemed before a company context exists, through the session store role.
create policy invitations_gateway on portal.invitations for all to portal_session_definer using (true) with check (true);
create policy company_domains_gateway on portal.company_domains for select to portal_session_definer using (true);

-- Two-person control changes: inside the company context, or operator-level when not
-- tied to a company.
create policy control_changes_user on portal.control_changes for all to portal_definer
  using (company_id = (select portal_private.rls_company())
         or (company_id is null and (select portal_private.rls_is_operator())))
  with check (company_id = (select portal_private.rls_company())
              or (company_id is null and (select portal_private.rls_is_operator())));

-- Audit: appended from every path; read inside the company context or by an operator with
-- the audit control permission. Sealing is a worker-only update.
create policy audit_user_insert on portal.audit_events for insert to portal_definer
  with check (company_id is null
              or company_id = (select portal_private.rls_session_company())
              or (select portal_private.rls_is_operator()));
create policy audit_user_read on portal.audit_events for select to portal_definer
  using (company_id = (select portal_private.rls_company())
         or (select portal_private.rls_has_control('control.audit.read')));
create policy audit_gateway_insert on portal.audit_events for insert to portal_session_definer with check (true);
create policy audit_job on portal.audit_events for all to portal_job_definer using (true) with check (true);
create policy audit_heads_job on portal.audit_chain_heads for all to portal_job_definer using (true) with check (true);
create policy audit_heads_user_read on portal.audit_chain_heads for select to portal_definer
  using (chain_id = (select portal_private.rls_company())
         or (select portal_private.rls_has_control('control.audit.read')));

-- Outbox, alerts and reconciliation: company context for users; operators with the jobs
-- control permission may also read across companies (rows hold references only).
create policy outbox_user on portal.outbox_events for all to portal_definer
  using (company_id = (select portal_private.rls_company()))
  with check (company_id = (select portal_private.rls_company()));
create policy outbox_operator_read on portal.outbox_events for select to portal_definer
  using ((select portal_private.rls_has_control('control.jobs.manage')));
create policy outbox_job on portal.outbox_events for all to portal_job_definer using (true) with check (true);
create policy outbox_gateway_insert on portal.outbox_events for insert to portal_session_definer with check (true);
create policy delivery_attempts_job_all on portal.delivery_attempts for all to portal_job_definer using (true) with check (true);

create policy alerts_user on portal.alerts for all to portal_definer
  using (company_id = (select portal_private.rls_company()))
  with check (company_id = (select portal_private.rls_company()));
create policy alerts_operator_read on portal.alerts for select to portal_definer
  using ((select portal_private.rls_has_control('control.jobs.manage')));
create policy alerts_job on portal.alerts for all to portal_job_definer using (true) with check (true);
create policy alerts_gateway_insert on portal.alerts for insert to portal_session_definer with check (true);

create policy reconciliation_user on portal.reconciliation_items for all to portal_definer
  using (company_id = (select portal_private.rls_company()))
  with check (company_id = (select portal_private.rls_company()));
create policy reconciliation_operator_read on portal.reconciliation_items for select to portal_definer
  using ((select portal_private.rls_has_control('control.jobs.manage')));
create policy reconciliation_job on portal.reconciliation_items for all to portal_job_definer using (true) with check (true);

-- ---------------------------------------------------------------------------
-- Grants. API roles (anon, authenticated, service_role) receive nothing on any table.
-- ---------------------------------------------------------------------------
-- User path
grant select, insert, update on portal.companies to portal_definer;
grant select, insert, update on portal.company_counters to portal_definer;
grant select, insert, update on portal.company_domains to portal_definer;
grant select, insert, update on portal.company_contacts to portal_definer;
grant select, insert, update on portal.memberships to portal_definer;
grant select, insert, delete on portal.membership_roles to portal_definer;
grant select, insert, delete on portal.membership_authorities to portal_definer;
grant select, insert, update on portal.invitations to portal_definer;
grant select, insert, update on portal.control_changes to portal_definer;
grant select, insert on portal.audit_events to portal_definer;
grant select on portal.audit_chain_heads to portal_definer;
grant select, insert, update on portal.idempotency_keys to portal_definer;
grant select, insert, update on portal.outbox_events to portal_definer;
grant select on portal.delivery_attempts to portal_definer;
grant select, insert, update on portal.alerts to portal_definer;
grant select, insert, update on portal.reconciliation_items to portal_definer;
grant select, insert, update on portal.retention_settings to portal_definer;
grant select, insert, update on portal.legal_holds to portal_definer;
grant select, insert, update on portal.export_jobs to portal_definer;
grant select on portal.purge_jobs to portal_definer;
grant select, insert, update on portal.employees to portal_definer;
grant select, insert, update on portal.forms to portal_definer;
grant select, insert, update, delete on portal.form_versions to portal_definer;
grant select, insert, update, delete on portal.drafts to portal_definer;
grant select, insert, update on portal.requests to portal_definer;
grant select, insert on portal.request_revisions to portal_definer;
grant select, insert, update on portal.request_lines to portal_definer;
grant select, insert, update on portal.request_requirements to portal_definer;
grant select, insert on portal.decisions to portal_definer;
grant select, insert on portal.request_events to portal_definer;
grant select, insert, update on portal.tasks to portal_definer;
grant select, insert, update on portal.products to portal_definer;
grant select, insert, update on portal.stock to portal_definer;
grant select, insert on portal.stock_movements to portal_definer;
grant select, insert, update on portal.reservations to portal_definer;
grant select, insert, update on portal.assignments to portal_definer;
grant select, insert, update on portal.import_batches to portal_definer;
grant select, insert, update on portal.stock_sources to portal_definer;
grant select on portal.sync_snapshots to portal_definer;
grant select, insert, update on portal.stock_disputes to portal_definer;
grant select, insert, update on portal.integration_mappings to portal_definer;
grant select, insert, update on portal.ticket_links to portal_definer;
grant select, insert, update on portal.files to portal_definer;

-- Session store path (pre-context identity work only)
grant select on portal.companies, portal.company_domains, portal.membership_authorities to portal_session_definer;
grant select, insert, update on portal.memberships to portal_session_definer;
grant select, insert on portal.membership_roles to portal_session_definer;
grant select, update on portal.invitations to portal_session_definer;
grant insert on portal.audit_events to portal_session_definer;
grant insert on portal.outbox_events, portal.alerts to portal_session_definer;

-- Worker path
grant select on portal.companies, portal.company_contacts, portal.memberships, portal.membership_roles,
  portal.integration_mappings, portal.products, portal.forms, portal.request_lines,
  portal.employees, portal.retention_settings, portal.legal_holds to portal_job_definer;
grant select, update on portal.invitations to portal_job_definer;
grant select, insert, update on portal.audit_events to portal_job_definer;
grant delete on portal.audit_events to portal_job_definer;
grant select, insert, update on portal.audit_chain_heads to portal_job_definer;
grant select, insert, update, delete on portal.outbox_events to portal_job_definer;
grant select, insert, update on portal.delivery_attempts to portal_job_definer;
grant select, insert, update on portal.alerts to portal_job_definer;
grant select, insert, update on portal.reconciliation_items to portal_job_definer;
grant select, update on portal.requests to portal_job_definer;
grant select, insert on portal.request_events to portal_job_definer;
grant select, insert, update on portal.ticket_links to portal_job_definer;
grant select, insert, update on portal.mock_tickets to portal_job_definer;
grant select, update on portal.files to portal_job_definer;
grant select, update on portal.stock to portal_job_definer;
grant select, insert on portal.stock_movements to portal_job_definer;
grant select, update on portal.stock_sources to portal_job_definer;
grant select, insert on portal.sync_snapshots to portal_job_definer;
grant select, insert, update on portal.stock_disputes to portal_job_definer;
grant select, delete on portal.drafts, portal.idempotency_keys, portal.import_batches, portal.export_jobs to portal_job_definer;
grant select, insert on portal.purge_jobs to portal_job_definer;

-- Identity sequences are used implicitly by identity columns; no sequence grants are needed
-- because identity columns do not require USAGE for the inserting role.
