-- =============================================================================
-- 20261214101700_bootstrap_scheduler.sql
-- Operator administration, the restricted one-time bootstrap, proposed retention
-- defaults, the worker capability report, non-sending connection checks, guarded
-- schedules and the release invariants.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Proposed retention defaults. An explicit, audited choice by an authorised operator;
-- the periods are proposals for the client to confirm, not a compliance statement.
-- ---------------------------------------------------------------------------
create or replace function portal_private.retention_defaults()
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'drafts', 30, 'request_answers', 2555, 'attachments', 2555, 'exports', 1,
    'audit', 2555, 'stock_snapshots', 400, 'import_previews', 7, 'outbox', 90);
$$;

create or replace function api.retention_defaults(p_ctx jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_added integer;
begin
  perform portal_private.require_perm(v_ctx, 'retention.manage');
  perform portal_private.consume_proof(v_ctx, p_proof, 'retention.defaults', v_ctx.company_id, null,
    portal_private.jsonb_digest('{}'::jsonb));
  insert into portal.retention_settings (company_id, category, retain_days, set_by)
  select v_ctx.company_id, d.key, (d.value #>> '{}')::integer, v_ctx.user_id
  from jsonb_each(portal_private.retention_defaults()) d
  on conflict (company_id, category) do nothing;
  get diagnostics v_added = row_count;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'retention.defaults', 'company', v_ctx.company_id, 'success', jsonb_build_object('count', v_added));
  return jsonb_build_object('added', v_added);
end;
$$;

-- ---------------------------------------------------------------------------
-- Operator administration. Adding an operator or changing an operator's permissions takes
-- two people. Disabling an operator is protective and takes one.
-- ---------------------------------------------------------------------------
create table portal_private.operator_proposals (
  id uuid primary key default gen_random_uuid(),
  email_norm text not null check (portal_private.is_valid_email(email_norm)),
  display_name text not null check (length(btrim(display_name)) between 1 and 120),
  permissions text[] not null check (cardinality(permissions) between 1 and 32),
  state text not null default 'pending_identity'
    check (state in ('pending_identity', 'pending_review', 'approved', 'rejected', 'withdrawn')),
  user_id uuid references portal_private.profiles (user_id),
  proposed_by uuid not null references portal_private.profiles (user_id),
  proposed_at timestamptz not null default now(),
  reviewed_by uuid references portal_private.profiles (user_id),
  reviewed_at timestamptz,
  expires_at timestamptz not null default now() + interval '7 days',
  constraint operator_proposal_independent check (reviewed_by is null or reviewed_by <> proposed_by),
  constraint operator_proposal_not_self check (user_id is null or (user_id <> proposed_by and user_id <> reviewed_by))
);
create unique index operator_proposals_open on portal_private.operator_proposals (email_norm)
  where state in ('pending_identity', 'pending_review');
alter table portal_private.operator_proposals enable row level security;
alter table portal_private.operator_proposals force row level security;
grant select, insert, update on portal_private.operator_proposals to portal_definer;
create policy operator_proposals_definer on portal_private.operator_proposals for all to portal_definer
  using (true) with check (true);
grant insert, update on portal_private.operators to portal_definer;

create or replace function api.admin_operators()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.operator.manage');
begin
  return jsonb_build_object(
    'operators', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'userId', o.user_id, 'displayName', p.display_name, 'email', p.email_norm, 'state', o.state,
        'me', o.user_id = v_ctx.user_id,
        'binding', coalesce((select fb.state from portal_private.factor_bindings fb
          where fb.user_id = o.user_id and fb.state in ('approved', 'pending_review')
          order by (fb.state = 'approved') desc limit 1), 'none'),
        'permissions', (select coalesce(jsonb_agg(op.permission order by op.permission), '[]'::jsonb)
          from portal_private.operator_permissions op where op.user_id = o.user_id))
        order by p.display_name), '[]'::jsonb)
      from portal_private.operators o
      join portal_private.profiles p on p.user_id = o.user_id),
    'proposals', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', x.id, 'email', x.email_norm, 'displayName', x.display_name, 'state', x.state,
        'permissions', to_jsonb(x.permissions), 'proposedBy', portal_private.user_name(x.proposed_by),
        'proposedByMe', x.proposed_by = v_ctx.user_id, 'proposedAt', x.proposed_at, 'expiresAt', x.expires_at)
        order by x.proposed_at desc), '[]'::jsonb)
      from portal_private.operator_proposals x
      where x.state in ('pending_identity', 'pending_review') and x.expires_at > now()),
    'catalogue', (
      select jsonb_agg(jsonb_build_object('permission', cp.permission, 'description', cp.description)
        order by cp.permission)
      from portal_private.control_permissions cp));
end;
$$;

create or replace function api.admin_operator_propose(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.operator.manage');
  v_email text := portal_private.normalise_email(p_payload ->> 'email');
  v_name text := btrim(coalesce(p_payload ->> 'displayName', ''));
  v_perms text[];
  v_existing uuid;
  v_id uuid;
  v_state text;
begin
  perform portal_private.require_fresh_step_up(v_ctx);
  if not portal_private.is_valid_email(v_email) then
    perform portal_private.fail(422, 'validation', 'email');
  end if;
  if length(v_name) not between 1 and 120 then
    perform portal_private.fail(422, 'validation', 'displayName');
  end if;
  if jsonb_typeof(p_payload -> 'permissions') <> 'array' then
    perform portal_private.fail(422, 'validation', 'permissions');
  end if;
  select array_agg(distinct x order by x) into v_perms from jsonb_array_elements_text(p_payload -> 'permissions') x;
  if v_perms is null or exists (
    select 1 from unnest(v_perms) q
    where not exists (select 1 from portal_private.control_permissions cp where cp.permission = q)) then
    perform portal_private.fail(422, 'validation', 'permissions');
  end if;
  -- Nobody proposes their own access.
  if v_email = (select p.email_norm from portal_private.profiles p where p.user_id = v_ctx.user_id) then
    perform portal_private.fail(403, 'forbidden', 'self_grant');
  end if;
  if exists (select 1 from portal_private.operator_proposals x
             where x.email_norm = v_email and x.state in ('pending_identity', 'pending_review')
               and x.expires_at > now()) then
    perform portal_private.fail(409, 'conflict', 'proposal_open');
  end if;
  update portal_private.operator_proposals set state = 'withdrawn'
  where email_norm = v_email and state in ('pending_identity', 'pending_review');

  -- A person who is already an operator skips the identity step: this is a permission change.
  select o.user_id into v_existing
  from portal_private.operators o
  join portal_private.profiles p on p.user_id = o.user_id
  where p.email_norm = v_email;
  v_state := case when v_existing is null then 'pending_identity' else 'pending_review' end;

  insert into portal_private.operator_proposals (email_norm, display_name, permissions, state, user_id, proposed_by)
  values (v_email, v_name, v_perms, v_state, v_existing, v_ctx.user_id)
  returning id into v_id;
  perform portal_private.audit_write(null, v_ctx.user_id, 'operator', 'operator.propose', 'operator_proposal', v_id,
    'success', jsonb_build_object('count', cardinality(v_perms), 'state', v_state));
  return jsonb_build_object('id', v_id, 'state', v_state, 'email', v_email);
end;
$$;

-- Called after the web API has ensured a provider identity exists for the address.
create or replace function api.admin_operator_ready(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.operator.manage');
  v_prop portal_private.operator_proposals%rowtype;
  v_uid uuid;
  v_profile portal_private.profiles%rowtype;
begin
  select * into v_prop from portal_private.operator_proposals
  where id = portal_private.try_uuid(p_payload ->> 'proposalId') for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_prop.state = 'pending_review' then
    return jsonb_build_object('id', v_prop.id, 'state', v_prop.state);
  end if;
  if v_prop.state <> 'pending_identity' or v_prop.expires_at <= now() then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  v_uid := portal_private.provider_user_id_by_email(v_prop.email_norm);
  if v_uid is null then
    perform portal_private.fail(409, 'conflict', 'identity_not_ready');
  end if;
  select * into v_profile from portal_private.profiles where email_norm = v_prop.email_norm;
  if found and v_profile.user_id <> v_uid then
    perform portal_private.fail(409, 'conflict', 'identity_conflict');
  end if;
  if v_uid = v_prop.proposed_by then
    perform portal_private.fail(403, 'forbidden', 'self_grant');
  end if;
  insert into portal_private.profiles (user_id, email_norm, display_name)
  values (v_uid, v_prop.email_norm, v_prop.display_name)
  on conflict (user_id) do nothing;
  insert into portal_private.user_security (user_id) values (v_uid) on conflict (user_id) do nothing;
  update portal_private.operator_proposals set state = 'pending_review', user_id = v_uid where id = v_prop.id;
  return jsonb_build_object('id', v_prop.id, 'state', 'pending_review');
end;
$$;

create or replace function api.admin_operator_review(p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.operator.manage');
  v_decision text := p_payload ->> 'decision';
  v_prop portal_private.operator_proposals%rowtype;
begin
  if v_decision is null or v_decision not in ('approve', 'reject') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  select * into v_prop from portal_private.operator_proposals
  where id = portal_private.try_uuid(p_payload ->> 'proposalId') for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_prop.state <> 'pending_review' or v_prop.expires_at <= now() or v_prop.user_id is null then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_prop.proposed_by = v_ctx.user_id or v_prop.user_id = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'operator.review', v_prop.id, null,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));

  update portal_private.operator_proposals set
    state = case when v_decision = 'approve' then 'approved' else 'rejected' end,
    reviewed_by = v_ctx.user_id, reviewed_at = now()
  where id = v_prop.id;

  if v_decision = 'approve' then
    insert into portal_private.operators (user_id, state, created_by, reviewed_by)
    values (v_prop.user_id, 'active', v_prop.proposed_by, v_ctx.user_id)
    on conflict (user_id) do update set
      state = 'active', created_by = excluded.created_by, reviewed_by = excluded.reviewed_by;
    delete from portal_private.operator_permissions where user_id = v_prop.user_id;
    insert into portal_private.operator_permissions (user_id, permission, granted_by, reviewed_by)
    select v_prop.user_id, q, v_prop.proposed_by, v_ctx.user_id from unnest(v_prop.permissions) q;
    -- A privilege change ends the person's sessions: they sign in again with the new rights.
    perform portal_private.bump_security_epoch(v_prop.user_id, 'role_changed');
  end if;
  perform portal_private.audit_write(null, v_ctx.user_id, 'operator', 'operator.review', 'operator_proposal',
    v_prop.id, 'success', jsonb_build_object('decision', v_decision, 'count', cardinality(v_prop.permissions)));
  return jsonb_build_object('id', v_prop.id, 'decision', v_decision);
end;
$$;

create or replace function api.admin_operator_disable(p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.operator.manage');
  v_target uuid := portal_private.try_uuid(p_payload ->> 'userId');
begin
  if v_target is null or not exists (
    select 1 from portal_private.operators o where o.user_id = v_target and o.state = 'active') then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_target = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'operator.disable', v_target, null,
    portal_private.jsonb_digest(jsonb_build_object('userId', v_target)));
  update portal_private.operators set state = 'disabled' where user_id = v_target;
  update portal_private.support_grants set state = 'revoked', revoked_by = v_ctx.user_id, revoked_at = now()
  where operator_user_id = v_target and state in ('requested', 'approved');
  update portal_private.operator_proposals set state = 'withdrawn'
  where state in ('pending_identity', 'pending_review') and (proposed_by = v_target or user_id = v_target);
  perform portal_private.bump_security_epoch(v_target, 'operator_disabled');
  perform portal_private.audit_write(null, v_ctx.user_id, 'operator', 'operator.disable', 'operator', v_target,
    'success', '{}'::jsonb);
  return jsonb_build_object('userId', v_target, 'state', 'disabled');
end;
$$;

-- ---------------------------------------------------------------------------
-- One-time bootstrap and emergency recovery. SQL console only.
--
-- No application role can execute these. They work only while fewer than two operators
-- are able to review each other, so they cannot be used to side-step two-person control
-- once it exists. Every use is recorded twice: in bootstrap_log and in the audit trail.
-- ---------------------------------------------------------------------------
create or replace function portal_private.bootstrap_open()
returns boolean
language sql
stable
set search_path = ''
as $$
  select (
    select count(*)
    from portal_private.operators o
    join portal_private.factor_bindings fb on fb.user_id = o.user_id and fb.state = 'approved'
    join portal_private.operator_permissions op on op.user_id = o.user_id and op.permission = 'control.operator.manage'
    join portal_private.profiles p on p.user_id = o.user_id and p.disabled_at is null
    where o.state = 'active') < 2;
$$;

create or replace function portal_private.bootstrap_operator(p_email text, p_display_name text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_email text := portal_private.normalise_email(p_email);
  v_name text := btrim(coalesce(p_display_name, ''));
  v_uid uuid;
begin
  if session_user in ('authenticator', 'anon', 'authenticated', 'service_role', 'portal_gateway', 'portal_worker') then
    raise exception 'bootstrap is available from the SQL console only';
  end if;
  if not portal_private.bootstrap_open() then
    raise exception 'bootstrap is closed: two operators can already review each other';
  end if;
  if not portal_private.is_valid_email(v_email) or length(v_name) not between 1 and 120 then
    raise exception 'a valid work email and a display name are required';
  end if;
  select u.id into v_uid from auth.users u
  where lower(u.email) = v_email and u.deleted_at is null and u.email_confirmed_at is not null;
  if v_uid is null then
    raise exception 'create and confirm the identity provider user for this address first';
  end if;
  insert into portal_private.profiles (user_id, email_norm, display_name)
  values (v_uid, v_email, v_name)
  on conflict (user_id) do nothing;
  insert into portal_private.user_security (user_id) values (v_uid) on conflict (user_id) do nothing;
  insert into portal_private.operators (user_id) values (v_uid)
  on conflict (user_id) do update set state = 'active';
  insert into portal_private.operator_permissions (user_id, permission)
  select v_uid, cp.permission from portal_private.control_permissions cp
  on conflict (user_id, permission) do nothing;
  insert into portal_private.bootstrap_log (action, user_id) values ('operator', v_uid);
  perform portal_private.audit_write(null, null, 'system', 'bootstrap.operator', 'operator', v_uid, 'success',
    '{}'::jsonb);
  return 'operator registered: sign in with the email code and enrol an authenticator, then run bootstrap_approve_binding';
end;
$$;

-- Confirms the first authenticator of a bootstrap operator. Run it only after confirming,
-- in person or by a verified call, that this person enrolled the authenticator themselves.
create or replace function portal_private.bootstrap_approve_binding(p_email text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_email text := portal_private.normalise_email(p_email);
  v_uid uuid;
  v_binding uuid;
begin
  if session_user in ('authenticator', 'anon', 'authenticated', 'service_role', 'portal_gateway', 'portal_worker') then
    raise exception 'bootstrap is available from the SQL console only';
  end if;
  if not portal_private.bootstrap_open() then
    raise exception 'bootstrap is closed: ask another operator to confirm this authenticator in the portal';
  end if;
  select o.user_id into v_uid
  from portal_private.operators o
  join portal_private.profiles p on p.user_id = o.user_id
  where p.email_norm = v_email and o.state = 'active';
  if v_uid is null then
    raise exception 'no active operator has this address';
  end if;
  select fb.id into v_binding from portal_private.factor_bindings fb
  where fb.user_id = v_uid and fb.state = 'pending_review' and fb.recovery_case_id is null
  for update;
  if v_binding is null then
    raise exception 'this operator has no authenticator waiting for confirmation';
  end if;
  update portal_private.factor_bindings set
    state = 'approved', review_channel = 'bootstrap', reviewed_by = null, reviewed_at = now()
  where id = v_binding;
  insert into portal_private.bootstrap_log (action, user_id) values ('binding', v_uid);
  perform portal_private.audit_write(null, null, 'system', 'bootstrap.binding', 'factor_binding', v_binding,
    'success', '{}'::jsonb);
  return 'authenticator confirmed: the operator can now sign in';
end;
$$;

-- ---------------------------------------------------------------------------
-- Worker capability report. Names of configured secret references only, never values.
-- Drives the "scanner configured" dependency and the non-sending connection check.
-- ---------------------------------------------------------------------------
create table portal_private.worker_capabilities (
  id boolean primary key default true check (id),
  reported_at timestamptz,
  outbound_mode text not null default 'mock' check (outbound_mode in ('mock', 'live')),
  scanner text not null default 'none' check (scanner in ('none', 'mock', 'clamav')),
  adapters text[] not null default '{}',
  secret_refs text[] not null default '{}'
);
insert into portal_private.worker_capabilities default values;
alter table portal_private.worker_capabilities enable row level security;
alter table portal_private.worker_capabilities force row level security;
grant select on portal_private.worker_capabilities to portal_definer;
grant select, update on portal_private.worker_capabilities to portal_job_definer;
create policy worker_capabilities_read on portal_private.worker_capabilities for select to portal_definer using (true);
create policy worker_capabilities_job on portal_private.worker_capabilities for all to portal_job_definer
  using (true) with check (true);

create or replace function worker_api.capabilities_report(p_report jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_mode text := p_report ->> 'outboundMode';
  v_scanner text := p_report ->> 'scanner';
  v_adapters text[];
  v_refs text[];
begin
  if v_mode is null or v_mode not in ('mock', 'live') then
    perform portal_private.fail(422, 'validation', 'outboundMode');
  end if;
  if v_scanner is null or v_scanner not in ('none', 'mock', 'clamav') then
    perform portal_private.fail(422, 'validation', 'scanner');
  end if;
  -- The simulated scanner is a local convenience. It never counts once outbound is live.
  if v_mode = 'live' and v_scanner = 'mock' then
    v_scanner := 'none';
  end if;
  select coalesce(array_agg(distinct x order by x), array[]::text[]) into v_adapters
  from jsonb_array_elements_text(coalesce(p_report -> 'adapters', '[]'::jsonb)) x
  where x in ('mock', 'email', 'connectwise', 'graph');
  select coalesce(array_agg(distinct x order by x), array[]::text[]) into v_refs
  from (select x from jsonb_array_elements_text(coalesce(p_report -> 'secretRefs', '[]'::jsonb)) x
        where x ~ '^[A-Z][A-Z0-9_]{2,60}$' limit 200) r;
  update portal_private.worker_capabilities set
    reported_at = now(), outbound_mode = v_mode, scanner = v_scanner, adapters = v_adapters, secret_refs = v_refs;
  update portal_private.platform_flags set enabled = (v_scanner <> 'none'), updated_at = now()
  where flag = 'scanner_configured' and enabled is distinct from (v_scanner <> 'none');
  return jsonb_build_object('scanner', v_scanner, 'outboundMode', v_mode);
end;
$$;

-- A connection check that sends nothing: destination shape, review state, whether the
-- worker holds the named credential, and whether the worker is alive.
create or replace function api.mapping_check(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_map portal.integration_mappings%rowtype;
  v_caps portal_private.worker_capabilities%rowtype;
  v_shape text;
  v_alive boolean;
begin
  if not (portal_private.has_perm(v_ctx, 'mapping.read') or portal_private.has_perm(v_ctx, 'mapping.propose')
          or portal_private.has_perm(v_ctx, 'mapping.review')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_map from portal.integration_mappings
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'mappingId');
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_caps from portal_private.worker_capabilities;
  v_shape := portal_private.mapping_error(v_map.adapter, v_map.destination, v_map.secret_ref);
  v_alive := exists (select 1 from portal_private.worker_state w
                     where w.name = 'delivery' and w.last_finished_at > now() - interval '10 minutes');
  return jsonb_build_object(
    'mappingId', v_map.id, 'adapter', v_map.adapter, 'sends', false,
    'checks', jsonb_build_array(
      jsonb_build_object('name', 'destination_shape', 'ok', v_shape is null, 'code', v_shape),
      jsonb_build_object('name', 'independently_approved', 'ok', v_map.state = 'approved'),
      jsonb_build_object('name', 'adapter_available', 'ok', v_map.adapter = any (v_caps.adapters)),
      jsonb_build_object('name', 'credential_reference', 'ok',
        v_map.adapter = 'mock' or (v_map.secret_ref is not null and v_map.secret_ref = any (v_caps.secret_refs))),
      jsonb_build_object('name', 'worker_recent', 'ok', v_alive),
      jsonb_build_object('name', 'outbound_enabled', 'ok', v_caps.outbound_mode = 'live' or v_map.adapter = 'mock',
        'code', v_caps.outbound_mode)));
end;
$$;

-- Links a catalogue product to the vendor's own SKU so read-only totals can be matched.
-- Switching the source never changes a count: counts move only on a verified snapshot.
create or replace function api.product_source_set(p_ctx jsonb, p_payload jsonb, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'productId');
  v_source text := p_payload ->> 'source';
  v_sku text := nullif(lower(btrim(coalesce(p_payload ->> 'externalSkuId', ''))), '');
  v_product portal.products%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'stock.source.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  if v_source is null or v_source not in ('manual', 'graph') then
    perform portal_private.fail(422, 'validation', 'source');
  end if;
  if v_source = 'graph' and (v_sku is null or v_sku !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
    perform portal_private.fail(422, 'validation', 'externalSkuId');
  end if;
  select * into v_product from portal.products where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_product.model <> 'seat' then
    perform portal_private.fail(409, 'conflict', 'not_seat_product');
  end if;
  if v_source = 'graph' and exists (
    select 1 from portal.products p
    where p.company_id = v_ctx.company_id and p.id <> v_id and p.external_sku_id = v_sku) then
    perform portal_private.fail(409, 'conflict', 'sku_already_linked');
  end if;
  update portal.products set source = v_source, external_sku_id = case when v_source = 'graph' then v_sku end
  where company_id = v_ctx.company_id and id = v_id and row_version = p_expected_version
  returning * into v_product;
  if not found then
    perform portal_private.fail(409, 'stale');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'catalogue.product_source', 'product', v_id, 'success', jsonb_build_object('source', v_source));
  return portal_private.product_json(v_ctx.company_id, v_product, true, true, false);
end;
$$;

-- ---------------------------------------------------------------------------
-- Scheduler. The database only knocks on the private worker's door; the worker does the
-- work with its own least-privileged login. Without the two Vault entries this is a no-op,
-- so a fresh or restored database never sends anything by itself.
--   vault secret `portal_worker_url`     full HTTPS URL of the private worker function
--   vault secret `portal_worker_secret`  shared bearer secret the worker verifies
-- ---------------------------------------------------------------------------
create or replace function portal_private.invoke_worker(p_task text default 'tick')
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  v_request bigint;
begin
  if p_task not in ('tick', 'hourly', 'daily') then
    raise exception 'unknown worker task';
  end if;
  if to_regclass('vault.decrypted_secrets') is null or to_regproc('net.http_post') is null then
    return null;
  end if;
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v_url using 'portal_worker_url';
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v_secret using 'portal_worker_secret';
  if v_url is null or v_secret is null or v_url !~ '^https://[a-z0-9.-]+(:[0-9]{2,5})?/[A-Za-z0-9/_-]*$'
     or length(v_secret) < 32 then
    return null;
  end if;
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 8000)'
    into v_request
    using v_url, jsonb_build_object('task', p_task),
          jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret);
  return v_request;
end;
$$;

do $schedule$
begin
  if exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net;
  end if;
  if exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    -- Re-running the migration replaces the jobs instead of duplicating them.
    perform cron.unschedule(j.jobid) from cron.job j where j.jobname in (
      'portal-watchdog', 'portal-worker', 'portal-worker-hourly', 'portal-worker-daily');
    perform cron.schedule('portal-watchdog', '*/5 * * * *', 'select portal_private.watchdog()');
    perform cron.schedule('portal-worker', '* * * * *', $job$select portal_private.invoke_worker('tick')$job$);
    perform cron.schedule('portal-worker-hourly', '7 * * * *', $job$select portal_private.invoke_worker('hourly')$job$);
    perform cron.schedule('portal-worker-daily', '23 16 * * *', $job$select portal_private.invoke_worker('daily')$job$);
  else
    raise notice 'pg_cron is not available: schedule the worker externally';
  end if;
end;
$schedule$;

-- ---------------------------------------------------------------------------
-- Release invariants. Run at the end of every migration set and by the test suite: a
-- deployment that weakens isolation fails here instead of in production.
-- ---------------------------------------------------------------------------
create or replace function portal_private.assert_invariants()
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_bad text;
begin
  -- 1. Every table in the application schemas has row level security enabled and forced.
  select string_agg(n.nspname || '.' || c.relname, ', ' order by 1) into v_bad
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('portal', 'portal_private') and c.relkind in ('r', 'p')
    and not (c.relrowsecurity and c.relforcerowsecurity);
  if v_bad is not null then
    raise exception 'row level security is not enabled and forced on: %', v_bad;
  end if;

  -- 2. The Data API roles hold no table, view or sequence privilege in the application schemas.
  select string_agg(distinct n.nspname || '.' || c.relname || ' -> ' || r.rolname, ', ') into v_bad
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  cross join (select rolname from pg_catalog.pg_roles
              where rolname in ('anon', 'authenticated', 'service_role', 'authenticator',
                                'portal_gateway', 'portal_worker')) r
  where n.nspname in ('portal', 'portal_private', 'api', 'gateway_api', 'worker_api')
    and c.relkind in ('r', 'p', 'v', 'm', 'S')
    and (pg_catalog.has_table_privilege(r.rolname, c.oid, 'select')
         or (c.relkind <> 'S' and (
              pg_catalog.has_table_privilege(r.rolname, c.oid, 'insert')
              or pg_catalog.has_table_privilege(r.rolname, c.oid, 'update')
              or pg_catalog.has_table_privilege(r.rolname, c.oid, 'delete'))));
  if v_bad is not null then
    raise exception 'application roles hold direct table privileges: %', v_bad;
  end if;

  -- 3. No routine role may bypass row level security, and the definer roles cannot log in.
  select string_agg(r.rolname, ', ') into v_bad
  from pg_catalog.pg_roles r
  where (r.rolname in ('portal_definer', 'portal_session_definer', 'portal_job_definer',
                       'portal_gateway', 'portal_worker', 'anon', 'authenticated')
         and (r.rolbypassrls or r.rolsuper))
     or (r.rolname in ('portal_definer', 'portal_session_definer', 'portal_job_definer')
         and r.rolcanlogin);
  if v_bad is not null then
    raise exception 'role attributes are too wide: %', v_bad;
  end if;

  -- 3b. The identity-provider lookups are the only functions that run with the migration
  --     role's rights. There are exactly four, they are plain SQL with an empty search path,
  --     only the two definer roles may call them, and they actually work.
  select string_agg(p.oid::regprocedure::text, ', ') into v_bad
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  join pg_catalog.pg_language l on l.oid = p.prolang
  where n.nspname = 'portal_private' and p.proname like 'provider\_%'
    and (not p.prosecdef
         or l.lanname <> 'sql'
         or p.proconfig is null or not ('search_path=""' = any (p.proconfig))
         or pg_catalog.has_function_privilege('public', p.oid, 'execute')
         or pg_catalog.has_function_privilege('anon', p.oid, 'execute')
         or pg_catalog.has_function_privilege('authenticated', p.oid, 'execute')
         or pg_catalog.has_function_privilege('service_role', p.oid, 'execute')
         or pg_catalog.has_function_privilege('portal_gateway', p.oid, 'execute')
         or pg_catalog.has_function_privilege('portal_worker', p.oid, 'execute')
         or pg_catalog.has_function_privilege('portal_job_definer', p.oid, 'execute')
         or not pg_catalog.has_function_privilege('portal_session_definer', p.oid, 'execute')
         or not pg_catalog.has_function_privilege('portal_definer', p.oid, 'execute'));
  if v_bad is not null then
    raise exception 'provider lookups are not locked down: %', v_bad;
  end if;
  if (select count(*) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'portal_private' and p.proname like 'provider\_%') <> 4 then
    raise exception 'unexpected number of provider lookup functions';
  end if;
  -- A lookup that cannot read the provider would stop every sign-in. Fail the release here.
  perform portal_private.provider_user_id_by_email('nobody@invalid.example');
  perform * from portal_private.provider_session('00000000-0000-0000-0000-000000000000');
  perform * from portal_private.provider_factor('00000000-0000-0000-0000-000000000000');
  perform * from portal_private.provider_user('00000000-0000-0000-0000-000000000000');

  -- 4. Entry points are SECURITY DEFINER with an empty search path, owned by their definer
  --    role, and executable only by the one role meant to call them.
  select string_agg(p.oid::regprocedure::text, ', ') into v_bad
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('api', 'gateway_api', 'worker_api')
    and (not p.prosecdef
         or coalesce(array_to_string(p.proconfig, ','), '') not like '%search_path=""%'
         or pg_catalog.pg_get_userbyid(p.proowner) <> case n.nspname
              when 'api' then 'portal_definer' when 'gateway_api' then 'portal_session_definer'
              else 'portal_job_definer' end
         or pg_catalog.has_function_privilege('anon', p.oid, 'execute')
         or pg_catalog.has_function_privilege('service_role', p.oid, 'execute')
         or (n.nspname <> 'api' and pg_catalog.has_function_privilege('authenticated', p.oid, 'execute'))
         or (n.nspname <> 'gateway_api' and pg_catalog.has_function_privilege('portal_gateway', p.oid, 'execute'))
         or (n.nspname <> 'worker_api' and pg_catalog.has_function_privilege('portal_worker', p.oid, 'execute')));
  if v_bad is not null then
    raise exception 'entry points are not locked down: %', v_bad;
  end if;

  -- 5. Internal helpers are never callable from the Data API or the login roles.
  select string_agg(p.oid::regprocedure::text, ', ') into v_bad
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'portal_private'
    and (pg_catalog.has_function_privilege('anon', p.oid, 'execute')
         or pg_catalog.has_function_privilege('authenticated', p.oid, 'execute')
         or pg_catalog.has_function_privilege('service_role', p.oid, 'execute')
         or pg_catalog.has_function_privilege('portal_gateway', p.oid, 'execute')
         or pg_catalog.has_function_privilege('portal_worker', p.oid, 'execute'));
  if v_bad is not null then
    raise exception 'internal helpers are exposed: %', v_bad;
  end if;

  -- 6. The private schemas are invisible to the Data API roles.
  select string_agg(n.nspname || ' -> ' || r.rolname, ', ') into v_bad
  from pg_catalog.pg_namespace n
  cross join (select rolname from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role')) r
  where n.nspname in ('portal', 'portal_private', 'gateway_api', 'worker_api')
    and pg_catalog.has_schema_privilege(r.rolname, n.oid, 'usage');
  if v_bad is not null then
    raise exception 'private schemas are reachable from the Data API: %', v_bad;
  end if;

  -- 7. The file bucket is private.
  if exists (select 1 from storage.buckets b where b.id = 'client-files' and b.public) then
    raise exception 'the client-files bucket must be private';
  end if;
  return 'ok';
end;
$$;

call portal_private.apply_function_security();
select portal_private.assert_invariants();
