-- =============================================================================
-- 20261214100900_api_company_stock.sql
-- Company settings, verified domains, authorised contacts, catalogue, the minimal employee
-- directory and licence stock.
--
-- Stock rules (seat products):
--   available = max(0, assignable - used - reserved - outstanding_assign)
--   deficit   = max(0, used + reserved + outstanding_assign - assignable)
-- For manually reconciled products outstanding_assign is always zero, so these are the
-- published formulas. API-sourced products keep verified-but-not-yet-observed actions in
-- outstanding_assign / outstanding_release so a snapshot can never count a seat twice.
-- A count is never invented: unknown usage means unknown availability and no reservation.
-- =============================================================================

-- Platform capabilities reported by the workers. Attachments cannot be switched on for
-- any company until a scanner has reported itself configured.
create table portal_private.platform_flags (
  flag text primary key check (flag in ('scanner_configured', 'outbound_enabled')),
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into portal_private.platform_flags (flag) values ('scanner_configured'), ('outbound_enabled');
alter table portal_private.platform_flags enable row level security;
alter table portal_private.platform_flags force row level security;
grant select on portal_private.platform_flags to portal_definer, portal_job_definer;
grant update (enabled, updated_at) on portal_private.platform_flags to portal_job_definer;
create policy platform_flags_read on portal_private.platform_flags
  for select to portal_definer, portal_job_definer using (true);
create policy platform_flags_job_update on portal_private.platform_flags
  for update to portal_job_definer using (true) with check (true);

-- ---------------------------------------------------------------------------
-- Company settings
-- ---------------------------------------------------------------------------
create or replace function portal_private.company_json(p_company portal.companies)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_company.id, 'name', p_company.display_name, 'state', p_company.state,
    'timeZone', p_company.timezone, 'referencePrefix', p_company.reference_prefix,
    'ticketMode', p_company.ticket_mode, 'deliveryPaused', p_company.delivery_paused,
    'attachmentsEnabled', p_company.attachments_enabled,
    'externalForwardingAllowed', p_company.external_forwarding_allowed,
    'urgentAckMinutes', p_company.urgent_ack_minutes,
    'stockFreshnessDays', p_company.stock_freshness_days,
    'brandPrimary', p_company.brand_primary, 'brandLogoText', p_company.brand_logo_text,
    'emergencyProcedure', p_company.emergency_procedure, 'version', p_company.row_version);
$$;

-- What a client needs before it can go live. The same list drives the setup screen and
-- the activation guard, so the two can never disagree.
create or replace function portal_private.setup_checklist(p_company_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'domainVerified', exists (select 1 from portal.company_domains d
      where d.company_id = p_company_id and d.state = 'verified'),
    'adminActive', exists (select 1 from portal.memberships m
      join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
      where m.company_id = p_company_id and m.state = 'active' and r.role = 'company_admin'),
    'approverActive', exists (select 1 from portal.memberships m
      join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
      where m.company_id = p_company_id and m.state = 'active' and r.role = 'approver'),
    'technicianAssigned', exists (select 1 from portal.memberships m
      join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
      where m.company_id = p_company_id and m.state = 'active' and r.role = 'technician'),
    'formsPublished', (select count(*) from portal.forms f
      where f.company_id = p_company_id and f.published_version is not null),
    'catalogueReady', exists (select 1 from portal.products p
      where p.company_id = p_company_id and p.active),
    'stockBaselined', not exists (select 1 from portal.products p
      join portal.stock s on s.company_id = p.company_id and s.product_id = p.id
      where p.company_id = p_company_id and p.active and p.model = 'seat' and s.usage_state <> 'verified'),
    'mappingApproved', exists (select 1 from portal.integration_mappings im
      where im.company_id = p_company_id and im.state = 'approved'),
    'escalationContact', exists (select 1 from portal.company_contacts cc
      where cc.company_id = p_company_id and cc.active and cc.kind = 'escalation' and cc.verified_at is not null),
    'fallbackContact', exists (select 1 from portal.company_contacts cc
      where cc.company_id = p_company_id and cc.active and cc.kind = 'fallback' and cc.verified_at is not null),
    'retentionConfigured', (select count(*) from portal.retention_settings rs
      where rs.company_id = p_company_id) >= 8,
    'emergencyProcedure', exists (select 1 from portal.companies c
      where c.id = p_company_id and c.emergency_procedure is not null));
$$;

-- The items that block activation. Catalogue and stock baselines are advisory: a client
-- with no licensed products can still go live.
create or replace function portal_private.setup_blockers(p_company_id uuid)
returns text[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(k.key order by k.key), array[]::text[])
  from jsonb_each(portal_private.setup_checklist(p_company_id)) k
  where k.key not in ('catalogueReady', 'stockBaselined')
    and (k.value = 'false'::jsonb or k.value = '0'::jsonb);
$$;

create or replace function api.company_get(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_company portal.companies%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'company.settings.read');
  select * into v_company from portal.companies where id = v_ctx.company_id;

  return jsonb_build_object(
    'company', portal_private.company_json(v_company),
    'domains', (select coalesce(jsonb_agg(jsonb_build_object(
        'domain', d.domain, 'state', d.state, 'method', d.verification_method,
        'verifiedAt', d.verified_at, 'addedByMe', d.added_by = v_ctx.user_id) order by d.domain), '[]'::jsonb)
      from portal.company_domains d where d.company_id = v_ctx.company_id and d.state <> 'removed'),
    'checklist', portal_private.setup_checklist(v_ctx.company_id),
    'blockers', to_jsonb(portal_private.setup_blockers(v_ctx.company_id)),
    'scannerConfigured', (select pf.enabled from portal_private.platform_flags pf where pf.flag = 'scanner_configured'));
end;
$$;

create or replace function api.company_update(p_ctx jsonb, p_payload jsonb, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_company portal.companies%rowtype;
  v_control boolean;
  v_key text;
begin
  perform portal_private.require_perm(v_ctx, 'company.settings.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  v_control := v_ctx.context_kind = 'control';
  if jsonb_typeof(p_payload) <> 'object' then
    perform portal_private.fail(422, 'validation', 'payload');
  end if;
  for v_key in select jsonb_object_keys(p_payload) loop
    if v_key not in ('timeZone', 'ticketMode', 'brandPrimary', 'brandLogoText', 'emergencyProcedure',
                     'urgentAckMinutes', 'stockFreshnessDays', 'attachmentsEnabled', 'displayName') then
      perform portal_private.fail(422, 'validation', 'unknown_field');
    end if;
    if v_key in ('attachmentsEnabled', 'displayName', 'ticketMode') and not v_control then
      perform portal_private.fail(403, 'forbidden');
    end if;
  end loop;
  if p_payload ? 'timeZone' and not portal_private.is_valid_timezone(p_payload ->> 'timeZone') then
    perform portal_private.fail(422, 'validation', 'timeZone');
  end if;
  if p_payload ? 'ticketMode' and (p_payload ->> 'ticketMode') not in ('on_approval', 'on_submission') then
    perform portal_private.fail(422, 'validation', 'ticketMode');
  end if;
  if p_payload ? 'brandPrimary' and (p_payload ->> 'brandPrimary') !~ '^#[0-9a-fA-F]{6}$' then
    perform portal_private.fail(422, 'validation', 'brandPrimary');
  end if;
  if p_payload ? 'brandLogoText' and length(coalesce(p_payload ->> 'brandLogoText', '')) > 40 then
    perform portal_private.fail(422, 'validation', 'brandLogoText');
  end if;
  if p_payload ? 'emergencyProcedure' and length(coalesce(p_payload ->> 'emergencyProcedure', '')) > 600 then
    perform portal_private.fail(422, 'validation', 'emergencyProcedure');
  end if;
  if p_payload ? 'urgentAckMinutes' and (coalesce(p_payload ->> 'urgentAckMinutes', '') !~ '^[0-9]{1,3}$'
      or (p_payload ->> 'urgentAckMinutes')::integer not between 5 and 240) then
    perform portal_private.fail(422, 'validation', 'urgentAckMinutes');
  end if;
  if p_payload ? 'stockFreshnessDays' and (coalesce(p_payload ->> 'stockFreshnessDays', '') !~ '^[0-9]{1,3}$'
      or (p_payload ->> 'stockFreshnessDays')::integer not between 1 and 366) then
    perform portal_private.fail(422, 'validation', 'stockFreshnessDays');
  end if;
  if p_payload ? 'displayName' and length(btrim(coalesce(p_payload ->> 'displayName', ''))) not between 2 and 120 then
    perform portal_private.fail(422, 'validation', 'displayName');
  end if;
  if p_payload ? 'attachmentsEnabled' then
    if jsonb_typeof(p_payload -> 'attachmentsEnabled') <> 'boolean' then
      perform portal_private.fail(422, 'validation', 'attachmentsEnabled');
    end if;
    if (p_payload ->> 'attachmentsEnabled')::boolean and not coalesce((
        select pf.enabled from portal_private.platform_flags pf where pf.flag = 'scanner_configured'), false) then
      -- A specific setup dependency, not a silent failure.
      perform portal_private.fail(409, 'setup_dependency', 'scanner_not_configured');
    end if;
  end if;

  update portal.companies c set
    timezone = coalesce(p_payload ->> 'timeZone', c.timezone),
    ticket_mode = coalesce(p_payload ->> 'ticketMode', c.ticket_mode),
    brand_primary = coalesce(p_payload ->> 'brandPrimary', c.brand_primary),
    brand_logo_text = case when p_payload ? 'brandLogoText'
      then nullif(btrim(coalesce(p_payload ->> 'brandLogoText', '')), '') else c.brand_logo_text end,
    emergency_procedure = case when p_payload ? 'emergencyProcedure'
      then nullif(btrim(coalesce(p_payload ->> 'emergencyProcedure', '')), '') else c.emergency_procedure end,
    urgent_ack_minutes = coalesce((p_payload ->> 'urgentAckMinutes')::integer, c.urgent_ack_minutes),
    stock_freshness_days = coalesce((p_payload ->> 'stockFreshnessDays')::integer, c.stock_freshness_days),
    attachments_enabled = coalesce((p_payload ->> 'attachmentsEnabled')::boolean, c.attachments_enabled),
    display_name = coalesce(btrim(p_payload ->> 'displayName'), c.display_name)
  where c.id = v_ctx.company_id and c.row_version = p_expected_version
  returning * into v_company;
  if not found then
    perform portal_private.fail(409, 'stale');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'company.settings_update', 'company', v_ctx.company_id, 'success',
    jsonb_build_object('count', (select count(*) from jsonb_object_keys(p_payload))));
  return portal_private.company_json(v_company);
end;
$$;

-- Suspension is protective and immediate: one authorised operator. Reactivation needs an
-- independent second operator through a control change.
create or replace function api.company_suspend(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_reason text := p_payload ->> 'reasonCode';
begin
  perform portal_private.require_perm(v_ctx, 'company.suspend');
  if v_reason is null or v_reason not in ('security_incident', 'contract_ended', 'client_request', 'non_payment', 'investigation') then
    perform portal_private.fail(422, 'validation', 'reasonCode');
  end if;
  perform portal_private.lock_company(v_ctx.company_id);
  if not exists (select 1 from portal.companies c where c.id = v_ctx.company_id and c.state in ('setup', 'active')) then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'company.suspend', v_ctx.company_id, null,
    portal_private.jsonb_digest(jsonb_build_object('reasonCode', v_reason)));
  update portal.companies set
    state = 'suspended', suspended_at = now(), suspended_by = v_ctx.user_id, suspended_reason = v_reason,
    delivery_paused = true
  where id = v_ctx.company_id;
  -- Member and support sessions pointed at this company stop on their next operation
  -- because the context check reads company state; revoking them makes it explicit.
  update portal_private.sessions set revoked_at = now(), revoke_reason = 'company_suspended'
  where active_company_id = v_ctx.company_id and context_kind in ('member', 'support') and revoked_at is null;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.suspend', 'company',
    v_ctx.company_id, 'success', jsonb_build_object('reason_code', v_reason));
  return jsonb_build_object('state', 'suspended');
end;
$$;

create or replace function api.company_delivery_pause(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_paused boolean;
begin
  perform portal_private.require_perm(v_ctx, 'jobs.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  if jsonb_typeof(p_payload -> 'paused') <> 'boolean' then
    perform portal_private.fail(422, 'validation', 'paused');
  end if;
  v_paused := (p_payload ->> 'paused')::boolean;
  if not v_paused and exists (select 1 from portal.companies c where c.id = v_ctx.company_id and c.state <> 'active') then
    perform portal_private.fail(409, 'conflict', 'company_not_active');
  end if;
  update portal.companies set delivery_paused = v_paused where id = v_ctx.company_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.delivery_pause', 'company',
    v_ctx.company_id, 'success', jsonb_build_object('state', case when v_paused then 'paused' else 'resumed' end));
  return jsonb_build_object('deliveryPaused', v_paused);
end;
$$;

-- ---------------------------------------------------------------------------
-- Verified domains. A verified domain routes and limits invitations: it never grants access.
-- ---------------------------------------------------------------------------
create or replace function api.domain_add(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_domain text := lower(btrim(coalesce(p_payload ->> 'domain', '')));
begin
  perform portal_private.require_perm(v_ctx, 'domain.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  if length(v_domain) > 253
     or v_domain !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' then
    perform portal_private.fail(422, 'validation', 'domain');
  end if;
  insert into portal.company_domains (company_id, domain, state, added_by)
  values (v_ctx.company_id, v_domain, 'pending', v_ctx.user_id)
  on conflict (company_id, domain) do update
    set state = 'pending', added_by = excluded.added_by, added_at = now(),
        verified_by = null, verified_at = null, verification_method = null
    where portal.company_domains.state = 'removed';
  if not found then
    perform portal_private.fail(409, 'conflict', 'domain_exists');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.domain_add', 'company',
    v_ctx.company_id, 'success', '{}'::jsonb);
  return jsonb_build_object('domain', v_domain, 'state', 'pending');
end;
$$;

create or replace function api.domain_verify(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_domain text := lower(btrim(coalesce(p_payload ->> 'domain', '')));
  v_method text := p_payload ->> 'method';
  v_row portal.company_domains%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'domain.manage');
  if v_method is null or v_method not in ('dns_txt', 'contract_record', 'existing_psa_record') then
    perform portal_private.fail(422, 'validation', 'method');
  end if;
  select * into v_row from portal.company_domains
  where company_id = v_ctx.company_id and domain = v_domain for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_row.state <> 'pending' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_row.added_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'domain.verify', v_ctx.company_id, null,
    portal_private.jsonb_digest(jsonb_build_object('domain', v_domain, 'method', v_method)));
  update portal.company_domains set
    state = 'verified', verified_by = v_ctx.user_id, verified_at = now(), verification_method = v_method
  where company_id = v_ctx.company_id and domain = v_domain;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.domain_verify', 'company',
    v_ctx.company_id, 'success', jsonb_build_object('channel', v_method));
  return jsonb_build_object('domain', v_domain, 'state', 'verified');
end;
$$;

create or replace function api.domain_remove(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_domain text := lower(btrim(coalesce(p_payload ->> 'domain', '')));
begin
  perform portal_private.require_perm(v_ctx, 'domain.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  update portal.company_domains set state = 'removed'
  where company_id = v_ctx.company_id and domain = v_domain and state <> 'removed';
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.domain_remove', 'company',
    v_ctx.company_id, 'success', '{}'::jsonb);
  return jsonb_build_object('domain', v_domain, 'state', 'removed');
end;
$$;

-- ---------------------------------------------------------------------------
-- Authorised and escalation contacts
-- ---------------------------------------------------------------------------
create or replace function api.contacts_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'contact.read');
  return jsonb_build_object('contacts', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', cc.id, 'kind', cc.kind, 'name', cc.contact_name, 'email', cc.email, 'phone', cc.phone,
      'verified', cc.verified_at is not null, 'addedByMe', cc.added_by = v_ctx.user_id)
      order by cc.kind, cc.contact_name), '[]'::jsonb)
    from portal.company_contacts cc where cc.company_id = v_ctx.company_id and cc.active));
end;
$$;

create or replace function api.contact_add(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_kind text := p_payload ->> 'kind';
  v_name text := btrim(coalesce(p_payload ->> 'name', ''));
  v_email text := nullif(portal_private.normalise_email(p_payload ->> 'email'), '');
  v_phone text := nullif(btrim(coalesce(p_payload ->> 'phone', '')), '');
  v_id uuid;
begin
  perform portal_private.require_perm(v_ctx, 'contact.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  if v_kind is null or v_kind not in ('authorised', 'escalation', 'fallback', 'emergency') then
    perform portal_private.fail(422, 'validation', 'kind');
  end if;
  if length(v_name) not between 1 and 120 or v_name ~ '[\x01-\x1f\x7f]' then
    perform portal_private.fail(422, 'validation', 'name');
  end if;
  if v_email is null and v_phone is null then
    perform portal_private.fail(422, 'validation', 'email');
  end if;
  if v_email is not null and not portal_private.is_valid_email(v_email) then
    perform portal_private.fail(422, 'validation', 'email');
  end if;
  if v_phone is not null and v_phone !~ '^\+?[0-9 ()-]{6,24}$' then
    perform portal_private.fail(422, 'validation', 'phone');
  end if;
  if (select count(*) from portal.company_contacts cc where cc.company_id = v_ctx.company_id and cc.active) >= 40 then
    perform portal_private.fail(409, 'conflict', 'too_many_contacts');
  end if;
  insert into portal.company_contacts (company_id, kind, contact_name, email, phone, added_by)
  values (v_ctx.company_id, v_kind, v_name, v_email, v_phone, v_ctx.user_id)
  returning id into v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.contact_add', 'contact',
    v_id, 'success', jsonb_build_object('kind', v_kind));
  return jsonb_build_object('id', v_id, 'verified', false);
end;
$$;

create or replace function api.contact_verify(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'contactId');
  v_row portal.company_contacts%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'contact.verify');
  select * into v_row from portal.company_contacts
  where company_id = v_ctx.company_id and id = v_id and active for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_row.verified_at is not null then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_row.added_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'contact.verify', v_id, null,
    portal_private.jsonb_digest(jsonb_build_object('contactId', v_id)));
  update portal.company_contacts set verified_by = v_ctx.user_id, verified_at = now()
  where company_id = v_ctx.company_id and id = v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.contact_verify', 'contact',
    v_id, 'success', jsonb_build_object('kind', v_row.kind));
  return jsonb_build_object('id', v_id, 'verified', true);
end;
$$;

create or replace function api.contact_remove(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'contactId');
begin
  perform portal_private.require_perm(v_ctx, 'contact.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  update portal.company_contacts set active = false
  where company_id = v_ctx.company_id and id = v_id and active;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'company.contact_remove', 'contact',
    v_id, 'success', '{}'::jsonb);
  return jsonb_build_object('id', v_id, 'removed', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Stock internals
-- ---------------------------------------------------------------------------
create or replace function portal_private.stock_status(
  p_stock portal.stock, p_product portal.products, p_company_freshness integer)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when p_product.model <> 'seat' then 'not_tracked'
    when p_stock.product_id is null then 'usage_unknown'
    when p_stock.usage_state <> 'verified' or p_stock.used is null or p_stock.assignable is null then 'usage_unknown'
    when p_stock.disputed then 'disputed'
    when p_stock.last_verified_at is null
      or p_stock.last_verified_at < now() - make_interval(
           days => coalesce(p_product.freshness_days, p_company_freshness, 35)) then 'stale'
    else 'verified'
  end;
$$;

create or replace function portal_private.stock_available(p_stock portal.stock)
returns integer
language sql
immutable
set search_path = ''
as $$
  select greatest(0, p_stock.assignable - p_stock.used - p_stock.reserved - p_stock.outstanding_assign);
$$;

create or replace function portal_private.stock_snap(p_stock portal.stock)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'contracted', p_stock.contracted, 'assignable', p_stock.assignable, 'used', p_stock.used,
    'reserved', p_stock.reserved, 'pending_return', p_stock.pending_return,
    'outstanding_assign', p_stock.outstanding_assign, 'outstanding_release', p_stock.outstanding_release,
    'usage_state', p_stock.usage_state, 'disputed', p_stock.disputed, 'version', p_stock.version);
$$;

create or replace function portal_private.stock_move(
  p_stock_before jsonb, p_stock_after portal.stock, p_kind text, p_quantity integer,
  p_request_id uuid, p_line_no integer, p_actor uuid, p_actor_kind text, p_reason text,
  p_event_id uuid default null)
returns void
language sql
set search_path = ''
as $$
  insert into portal.stock_movements
    (company_id, product_id, event_id, kind, quantity, request_id, line_no, actor_id, actor_kind,
     reason, before_state, after_state)
  values
    (p_stock_after.company_id, p_stock_after.product_id, coalesce(p_event_id, gen_random_uuid()), p_kind,
     p_quantity, p_request_id, p_line_no, p_actor, p_actor_kind, left(p_reason, 300),
     coalesce(p_stock_before, '{}'::jsonb), portal_private.stock_snap(p_stock_after));
$$;

create or replace function portal_private.stock_view(p_company_id uuid, p_product portal.products, p_detail boolean)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_stock portal.stock%rowtype;
  v_fresh integer;
  v_status text;
  v_named integer;
  v_pending integer;
  v_short integer;
  v_known boolean;
begin
  select c.stock_freshness_days into v_fresh from portal.companies c where c.id = p_company_id;
  select * into v_stock from portal.stock s where s.company_id = p_company_id and s.product_id = p_product.id;
  v_status := portal_private.stock_status(v_stock, p_product, v_fresh);
  v_known := v_stock.used is not null and v_stock.assignable is not null;

  select coalesce(sum(l.quantity) filter (where l.stock_state = 'pending'), 0),
         coalesce(sum(l.quantity) filter (where l.stock_state in ('short', 'unverified')), 0)
    into v_pending, v_short
  from portal.request_lines l
  join portal.requests r on r.company_id = l.company_id and r.id = l.request_id and r.revision = l.revision
  where l.company_id = p_company_id and l.product_id = p_product.id and l.kind = 'software'
    and r.state in ('submitted', 'approved', 'in_progress');

  if not p_detail then
    return jsonb_build_object(
      'status', v_status, 'model', p_product.model,
      'contracted', v_stock.contracted, 'assignable', v_stock.assignable, 'used', v_stock.used,
      'reserved', coalesce(v_stock.reserved, 0), 'pendingReturn', coalesce(v_stock.pending_return, 0),
      'available', case when v_status = 'verified' then portal_private.stock_available(v_stock) end,
      'deficit', case when v_known then greatest(0,
        v_stock.used + v_stock.reserved + v_stock.outstanding_assign - v_stock.assignable) end,
      'pendingDemand', v_pending, 'shortDemand', v_short,
      'source', coalesce(v_stock.verified_source, p_product.source),
      'lastVerifiedAt', v_stock.last_verified_at,
      'freshnessDays', coalesce(p_product.freshness_days, v_fresh),
      'disputed', coalesce(v_stock.disputed, false));
  end if;

  select count(*) into v_named
  from portal.assignments a
  where a.company_id = p_company_id and a.product_id = p_product.id and a.state <> 'released';

  return jsonb_build_object(
    'status', v_status, 'model', p_product.model,
    'contracted', v_stock.contracted, 'assignable', v_stock.assignable, 'used', v_stock.used,
    'reserved', coalesce(v_stock.reserved, 0), 'pendingReturn', coalesce(v_stock.pending_return, 0),
    'outstandingAssign', coalesce(v_stock.outstanding_assign, 0),
    'outstandingRelease', coalesce(v_stock.outstanding_release, 0),
    'available', case when v_status = 'verified' then portal_private.stock_available(v_stock) end,
    'deficit', case when v_known then greatest(0,
      v_stock.used + v_stock.reserved + v_stock.outstanding_assign - v_stock.assignable) end,
    'namedUsers', v_named,
    'unknownUsers', case when v_stock.used is not null then greatest(0, v_stock.used - v_named) end,
    'pendingDemand', v_pending, 'shortDemand', v_short,
    'source', coalesce(v_stock.verified_source, p_product.source),
    'lastVerifiedAt', v_stock.last_verified_at,
    'freshnessDays', coalesce(p_product.freshness_days, v_fresh),
    'disputed', coalesce(v_stock.disputed, false),
    'lastSyncAt', v_stock.last_sync_at, 'lastSyncError', v_stock.last_sync_error,
    'nextSyncAt', v_stock.next_sync_at,
    'version', coalesce(v_stock.version, 0));
end;
$$;

-- Reserve the full quantity for one line, once, or report why not. The caller holds the
-- request row lock and calls this in product_id order so every writer locks in one order.
create or replace function portal_private.stock_reserve_line(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_line_no integer,
  p_product_id uuid, p_quantity integer, p_actor uuid, p_actor_kind text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_before jsonb;
  v_fresh integer;
begin
  select * into v_product from portal.products where company_id = p_company_id and id = p_product_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_product.model <> 'seat' then
    return 'not_tracked';
  end if;
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = p_product_id for update;
  if not found then
    return 'unverified';
  end if;
  if exists (
    select 1 from portal.reservations r
    where r.company_id = p_company_id and r.request_id = p_request_id
      and r.revision = p_revision and r.line_no = p_line_no) then
    return 'reserved';
  end if;
  select c.stock_freshness_days into v_fresh from portal.companies c where c.id = p_company_id;
  if portal_private.stock_status(v_stock, v_product, v_fresh) <> 'verified' then
    return 'unverified';
  end if;
  if portal_private.stock_available(v_stock) < p_quantity then
    return 'short';
  end if;
  v_before := portal_private.stock_snap(v_stock);
  update portal.stock set reserved = reserved + p_quantity, version = version + 1, updated_at = now()
  where company_id = p_company_id and product_id = p_product_id
  returning * into v_stock;
  insert into portal.reservations (company_id, product_id, request_id, revision, line_no, quantity)
  values (p_company_id, p_product_id, p_request_id, p_revision, p_line_no, p_quantity);
  perform portal_private.stock_move(v_before, v_stock, 'reserve', p_quantity, p_request_id, p_line_no,
    p_actor, p_actor_kind, null);
  return 'reserved';
end;
$$;

-- Verifying an assignment converts the reservation into a used seat exactly once.
create or replace function portal_private.stock_convert_line(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_line_no integer,
  p_employee_id uuid, p_vendor_ref text, p_actor uuid, p_actor_kind text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_line portal.request_lines%rowtype;
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_res portal.reservations%rowtype;
  v_before jsonb;
  v_remaining integer;
begin
  select * into v_line from portal.request_lines
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  if not found or v_line.product_id is null then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_product from portal.products where company_id = p_company_id and id = v_line.product_id;
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = v_line.product_id for update;
  select * into v_res from portal.reservations
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no
  for update;
  if not found or v_res.state <> 'active' then
    perform portal_private.fail(409, 'conflict', 'no_reservation');
  end if;
  if p_employee_id is null then
    perform portal_private.fail(409, 'conflict', 'awaiting_identity');
  end if;
  if exists (
    select 1 from portal.assignments a
    where a.company_id = p_company_id and a.product_id = v_line.product_id
      and a.employee_id = p_employee_id and a.state <> 'released') then
    perform portal_private.fail(409, 'conflict', 'already_assigned');
  end if;
  v_remaining := v_res.quantity - v_res.converted;
  v_before := portal_private.stock_snap(v_stock);
  if v_product.source in ('graph', 'adapter') then
    update portal.stock set
      reserved = reserved - v_remaining, outstanding_assign = outstanding_assign + v_remaining,
      version = version + 1, updated_at = now()
    where company_id = p_company_id and product_id = v_line.product_id
    returning * into v_stock;
  else
    update portal.stock set
      reserved = reserved - v_remaining, used = used + v_remaining,
      version = version + 1, updated_at = now()
    where company_id = p_company_id and product_id = v_line.product_id
    returning * into v_stock;
  end if;
  update portal.reservations set converted = quantity, state = 'converted', closed_at = now()
  where company_id = p_company_id and id = v_res.id;
  insert into portal.assignments (company_id, product_id, employee_id, origin, request_id, vendor_ref)
  values (p_company_id, v_line.product_id, p_employee_id, 'request', p_request_id, p_vendor_ref);
  update portal.request_lines set stock_state = 'converted', updated_at = now()
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  perform portal_private.stock_move(v_before, v_stock, 'assign', v_remaining, p_request_id, p_line_no,
    p_actor, p_actor_kind, null);
end;
$$;

-- An approved leaver marks a verified assignment as an expected release. Availability does
-- not change until the vendor release is confirmed.
create or replace function portal_private.stock_mark_return(
  p_company_id uuid, p_request_id uuid, p_line_no integer, p_product_id uuid, p_employee_id uuid,
  p_actor uuid, p_actor_kind text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_asg portal.assignments%rowtype;
  v_before jsonb;
begin
  select * into v_product from portal.products where company_id = p_company_id and id = p_product_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_product.model <> 'seat' then
    return 'not_tracked';
  end if;
  if p_employee_id is null then
    return 'unowned';
  end if;
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = p_product_id for update;
  if not found then
    return 'unowned';
  end if;
  select * into v_asg from portal.assignments
  where company_id = p_company_id and product_id = p_product_id and employee_id = p_employee_id
    and state <> 'released'
  for update;
  if not found then
    return 'unowned';
  end if;
  if v_asg.state = 'pending_return' then
    return case when v_asg.return_request_id = p_request_id then 'pending_return' else 'unowned' end;
  end if;
  if v_stock.used is not null and v_stock.pending_return + 1 > v_stock.used then
    return 'unowned';
  end if;
  v_before := portal_private.stock_snap(v_stock);
  update portal.assignments set state = 'pending_return', return_request_id = p_request_id
  where company_id = p_company_id and id = v_asg.id;
  update portal.stock set pending_return = pending_return + 1, version = version + 1, updated_at = now()
  where company_id = p_company_id and product_id = p_product_id
  returning * into v_stock;
  perform portal_private.stock_move(v_before, v_stock, 'pending_return', 1, p_request_id, p_line_no,
    p_actor, p_actor_kind, null);
  return 'pending_return';
end;
$$;

-- Confirming a vendor release after verifying ownership decrements usage once.
create or replace function portal_private.stock_confirm_release(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_line_no integer,
  p_actor uuid, p_actor_kind text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_line portal.request_lines%rowtype;
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_asg portal.assignments%rowtype;
  v_before jsonb;
begin
  select * into v_line from portal.request_lines
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  if not found or v_line.product_id is null then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_product from portal.products where company_id = p_company_id and id = v_line.product_id;
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = v_line.product_id for update;
  select * into v_asg from portal.assignments
  where company_id = p_company_id and product_id = v_line.product_id
    and return_request_id = p_request_id and state = 'pending_return'
  for update;
  if not found then
    perform portal_private.fail(409, 'conflict', 'no_pending_return');
  end if;
  v_before := portal_private.stock_snap(v_stock);
  update portal.assignments set state = 'released', released_at = now()
  where company_id = p_company_id and id = v_asg.id;
  if v_product.source in ('graph', 'adapter') then
    update portal.stock set
      pending_return = pending_return - 1, outstanding_release = outstanding_release + 1,
      version = version + 1, updated_at = now()
    where company_id = p_company_id and product_id = v_line.product_id
    returning * into v_stock;
  else
    update portal.stock set
      pending_return = pending_return - 1,
      used = case when used is null then null else greatest(0, used - 1) end,
      version = version + 1, updated_at = now()
    where company_id = p_company_id and product_id = v_line.product_id
    returning * into v_stock;
  end if;
  update portal.request_lines set stock_state = 'returned', updated_at = now()
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  perform portal_private.stock_move(v_before, v_stock, 'release_confirmed', 1, p_request_id, p_line_no,
    p_actor, p_actor_kind, null);
end;
$$;

-- Cancellation, rejection or a new revision: release only unused reservations and undo
-- expected releases that never happened. Verified assignments are never rolled back here.
create or replace function portal_private.stock_release_request(
  p_company_id uuid, p_request_id uuid, p_actor uuid, p_actor_kind text, p_reason text)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_res portal.reservations%rowtype;
  v_asg portal.assignments%rowtype;
  v_stock portal.stock%rowtype;
  v_before jsonb;
  v_remaining integer;
  v_released integer := 0;
begin
  for v_res in
    select * from portal.reservations
    where company_id = p_company_id and request_id = p_request_id and state = 'active'
    order by product_id, line_no
  loop
    select * into v_stock from portal.stock
    where company_id = p_company_id and product_id = v_res.product_id for update;
    v_remaining := v_res.quantity - v_res.converted;
    if v_remaining > 0 then
      v_before := portal_private.stock_snap(v_stock);
      update portal.stock set reserved = greatest(0, reserved - v_remaining), version = version + 1, updated_at = now()
      where company_id = p_company_id and product_id = v_res.product_id
      returning * into v_stock;
      perform portal_private.stock_move(v_before, v_stock, 'release_reservation', v_remaining, p_request_id,
        v_res.line_no, p_actor, p_actor_kind, p_reason);
      v_released := v_released + v_remaining;
    end if;
    update portal.reservations set
      state = case when converted > 0 then 'converted' else 'released' end, closed_at = now()
    where company_id = p_company_id and id = v_res.id;
    update portal.request_lines set stock_state = 'released', updated_at = now()
    where company_id = p_company_id and request_id = p_request_id and revision = v_res.revision
      and line_no = v_res.line_no and stock_state = 'reserved';
  end loop;

  for v_asg in
    select * from portal.assignments
    where company_id = p_company_id and return_request_id = p_request_id and state = 'pending_return'
    order by product_id
  loop
    select * into v_stock from portal.stock
    where company_id = p_company_id and product_id = v_asg.product_id for update;
    v_before := portal_private.stock_snap(v_stock);
    update portal.assignments set state = 'active', return_request_id = null
    where company_id = p_company_id and id = v_asg.id;
    update portal.stock set pending_return = greatest(0, pending_return - 1), version = version + 1, updated_at = now()
    where company_id = p_company_id and product_id = v_asg.product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'cancel_return', 1, p_request_id, null,
      p_actor, p_actor_kind, p_reason);
  end loop;

  update portal.request_lines set stock_state = 'none', updated_at = now()
  where company_id = p_company_id and request_id = p_request_id
    and stock_state in ('pending', 'short', 'unverified', 'pending_return', 'unowned');
  return v_released;
end;
$$;

-- ---------------------------------------------------------------------------
-- Catalogue
-- ---------------------------------------------------------------------------
create or replace function portal_private.product_json(
  p_company_id uuid, p_product portal.products, p_commercial boolean, p_stock boolean, p_detail boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
      'id', p_product.id, 'vendor', p_product.vendor, 'sku', p_product.sku, 'name', p_product.name,
      'category', p_product.category, 'model', p_product.model, 'source', p_product.source,
      'requestable', p_product.requestable, 'active', p_product.active, 'version', p_product.row_version)
    || case when p_commercial then jsonb_build_object(
      'unitPrice', p_product.unit_price, 'currency', p_product.currency,
      'renewalDate', p_product.renewal_date, 'freshnessDays', p_product.freshness_days,
      'externalSkuId', p_product.external_sku_id) else '{}'::jsonb end
    || case when p_stock then jsonb_build_object(
      'stock', portal_private.stock_view(p_company_id, p_product, p_detail)) else '{}'::jsonb end;
$$;

create or replace function api.products_list(p_ctx jsonb, p_include_inactive boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_manage boolean;
  v_detail boolean;
  v_stock boolean;
begin
  perform portal_private.require_perm(v_ctx, 'catalogue.read');
  v_manage := portal_private.has_perm(v_ctx, 'catalogue.manage');
  v_detail := portal_private.has_perm(v_ctx, 'stock.read.detail');
  v_stock := portal_private.has_perm(v_ctx, 'stock.read.aggregate');
  return jsonb_build_object('products', (
    select coalesce(jsonb_agg(
      portal_private.product_json(v_ctx.company_id, p, v_manage or v_detail, v_stock, v_detail)
      order by p.vendor, p.name), '[]'::jsonb)
    from portal.products p
    where p.company_id = v_ctx.company_id
      and (p.active or (coalesce(p_include_inactive, false) and (v_manage or v_detail)))),
    'canManage', v_manage,
    'canReconcile', portal_private.has_perm(v_ctx, 'stock.reconcile'));
end;
$$;

create or replace function api.product_upsert(p_ctx jsonb, p_payload jsonb, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'id');
  v_vendor text := btrim(coalesce(p_payload ->> 'vendor', ''));
  v_sku text := btrim(coalesce(p_payload ->> 'sku', ''));
  v_name text := btrim(coalesce(p_payload ->> 'name', ''));
  v_category text := coalesce(p_payload ->> 'category', 'custom');
  v_model text := coalesce(p_payload ->> 'model', 'seat');
  v_price numeric;
  v_currency text := nullif(upper(btrim(coalesce(p_payload ->> 'currency', ''))), '');
  v_renewal date;
  v_fresh integer;
  v_product portal.products%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'catalogue.manage');
  if length(v_name) not between 1 and 160 or v_name ~ '[\x01-\x1f\x7f]' then
    perform portal_private.fail(422, 'validation', 'name');
  end if;
  if v_category not in ('microsoft365', 'codetwo', 'bluebeam', 'adobe', 'autodesk', 'custom') then
    perform portal_private.fail(422, 'validation', 'category');
  end if;
  if v_model not in ('seat', 'usage', 'unlimited') then
    perform portal_private.fail(422, 'validation', 'model');
  end if;
  if p_payload ? 'unitPrice' and jsonb_typeof(p_payload -> 'unitPrice') <> 'null' then
    if (p_payload ->> 'unitPrice') !~ '^[0-9]{1,7}(\.[0-9]{1,2})?$' then
      perform portal_private.fail(422, 'validation', 'unitPrice');
    end if;
    v_price := (p_payload ->> 'unitPrice')::numeric;
  end if;
  if v_currency is not null and v_currency !~ '^[A-Z]{3}$' then
    perform portal_private.fail(422, 'validation', 'currency');
  end if;
  if nullif(p_payload ->> 'renewalDate', '') is not null then
    if (p_payload ->> 'renewalDate') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      perform portal_private.fail(422, 'validation', 'renewalDate');
    end if;
    begin
      v_renewal := (p_payload ->> 'renewalDate')::date;
    exception when others then
      perform portal_private.fail(422, 'validation', 'renewalDate');
    end;
  end if;
  if nullif(p_payload ->> 'freshnessDays', '') is not null then
    if (p_payload ->> 'freshnessDays') !~ '^[0-9]{1,3}$' or (p_payload ->> 'freshnessDays')::integer not between 1 and 366 then
      perform portal_private.fail(422, 'validation', 'freshnessDays');
    end if;
    v_fresh := (p_payload ->> 'freshnessDays')::integer;
  end if;

  if v_id is null then
    if length(v_vendor) not between 1 and 80 or v_vendor ~ '[\x01-\x1f\x7f]' then
      perform portal_private.fail(422, 'validation', 'vendor');
    end if;
    if length(v_sku) not between 1 and 80 or v_sku ~ '[\x01-\x1f\x7f]' then
      perform portal_private.fail(422, 'validation', 'sku');
    end if;
    if (select count(*) from portal.products p where p.company_id = v_ctx.company_id) >= 400 then
      perform portal_private.fail(409, 'conflict', 'catalogue_full');
    end if;
    begin
      insert into portal.products
        (company_id, vendor, sku, name, category, model, requestable, active, unit_price, currency,
         renewal_date, freshness_days)
      values
        (v_ctx.company_id, v_vendor, v_sku, v_name, v_category, v_model,
         coalesce((p_payload ->> 'requestable')::boolean, true), true, v_price, v_currency, v_renewal, v_fresh)
      returning * into v_product;
    exception when unique_violation then
      perform portal_private.fail(409, 'conflict', 'product_exists');
    end;
    -- No count is invented: a new product starts with unknown usage.
    insert into portal.stock (company_id, product_id) values (v_ctx.company_id, v_product.id);
  else
    update portal.products p set
      name = v_name, category = v_category,
      requestable = coalesce((p_payload ->> 'requestable')::boolean, p.requestable),
      active = coalesce((p_payload ->> 'active')::boolean, p.active),
      unit_price = v_price, currency = v_currency, renewal_date = v_renewal, freshness_days = v_fresh
    where p.company_id = v_ctx.company_id and p.id = v_id and p.row_version = p_expected_version
    returning * into v_product;
    if not found then
      if exists (select 1 from portal.products p where p.company_id = v_ctx.company_id and p.id = v_id) then
        perform portal_private.fail(409, 'stale');
      end if;
      perform portal_private.fail(404, 'not_found');
    end if;
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'catalogue.product_save', 'product', v_product.id, 'success',
    jsonb_build_object('category', v_product.category, 'state', case when v_product.active then 'active' else 'inactive' end));
  return portal_private.product_json(v_ctx.company_id, v_product, true, true, false);
end;
$$;

-- ---------------------------------------------------------------------------
-- Employee directory (minimal). Search is restricted by role and audited.
-- ---------------------------------------------------------------------------
create or replace function portal_private.employee_json(p_employee portal.employees)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_employee.id, 'employeeRef', p_employee.employee_ref,
    'name', p_employee.given_name || ' ' || p_employee.family_name,
    'givenName', p_employee.given_name, 'familyName', p_employee.family_name,
    'workEmail', p_employee.work_email, 'jobTitle', p_employee.job_title,
    'department', p_employee.department, 'state', p_employee.state, 'version', p_employee.row_version);
$$;

create or replace function api.employees_search(p_ctx jsonb, p_query text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_query text := lower(btrim(coalesce(p_query, '')));
  v_pattern text;
  v_rows jsonb;
begin
  if not (portal_private.has_perm(v_ctx, 'employee.directory.read')
          or portal_private.has_perm(v_ctx, 'employee.read.work')
          or portal_private.has_perm(v_ctx, 'employee.manage')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if length(v_query) not between 2 and 80 then
    perform portal_private.fail(422, 'validation', 'query');
  end if;
  v_pattern := '%' || replace(replace(replace(v_query, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  select coalesce(jsonb_agg(x.j), '[]'::jsonb) into v_rows
  from (
    select portal_private.employee_json(e) as j
    from portal.employees e
    where e.company_id = v_ctx.company_id
      and (lower(e.given_name || ' ' || e.family_name) like v_pattern
           or lower(e.employee_ref) like v_pattern
           or lower(coalesce(e.work_email, '')) like v_pattern)
    order by e.family_name, e.given_name
    limit 10) x;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'employee.search', 'employee', null, 'success', jsonb_build_object('count', jsonb_array_length(v_rows)));
  return jsonb_build_object('employees', v_rows);
end;
$$;

create or replace function api.employee_upsert(p_ctx jsonb, p_payload jsonb, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'id');
  v_ref text := btrim(coalesce(p_payload ->> 'employeeRef', ''));
  v_given text := btrim(coalesce(p_payload ->> 'givenName', ''));
  v_family text := btrim(coalesce(p_payload ->> 'familyName', ''));
  v_email text := nullif(portal_private.normalise_email(p_payload ->> 'workEmail'), '');
  v_title text := nullif(btrim(coalesce(p_payload ->> 'jobTitle', '')), '');
  v_department text := nullif(btrim(coalesce(p_payload ->> 'department', '')), '');
  v_state text := coalesce(p_payload ->> 'state', 'active');
  v_employee portal.employees%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'employee.manage');
  if length(v_ref) not between 1 and 80 or v_ref ~ '[\x01-\x1f\x7f]' then
    perform portal_private.fail(422, 'validation', 'employeeRef');
  end if;
  if length(v_given) not between 1 and 80 or v_given ~ '[\x01-\x1f\x7f]' then
    perform portal_private.fail(422, 'validation', 'givenName');
  end if;
  if length(v_family) not between 1 and 80 or v_family ~ '[\x01-\x1f\x7f]' then
    perform portal_private.fail(422, 'validation', 'familyName');
  end if;
  if v_email is not null and not portal_private.is_valid_email(v_email) then
    perform portal_private.fail(422, 'validation', 'workEmail');
  end if;
  if length(coalesce(v_title, '')) > 120 or length(coalesce(v_department, '')) > 120 then
    perform portal_private.fail(422, 'validation', 'jobTitle');
  end if;
  if v_state not in ('pending_start', 'active', 'leaving', 'left') then
    perform portal_private.fail(422, 'validation', 'state');
  end if;
  begin
    if v_id is null then
      if (select count(*) from portal.employees e where e.company_id = v_ctx.company_id) >= 20000 then
        perform portal_private.fail(409, 'conflict', 'directory_full');
      end if;
      insert into portal.employees
        (company_id, employee_ref, work_email, given_name, family_name, job_title, department, state)
      values (v_ctx.company_id, v_ref, v_email, v_given, v_family, v_title, v_department, v_state)
      returning * into v_employee;
    else
      update portal.employees e set
        employee_ref = v_ref, work_email = v_email, given_name = v_given, family_name = v_family,
        job_title = v_title, department = v_department, state = v_state
      where e.company_id = v_ctx.company_id and e.id = v_id and e.row_version = p_expected_version
      returning * into v_employee;
      if not found then
        if exists (select 1 from portal.employees e where e.company_id = v_ctx.company_id and e.id = v_id) then
          perform portal_private.fail(409, 'stale');
        end if;
        perform portal_private.fail(404, 'not_found');
      end if;
    end if;
  exception when unique_violation then
    perform portal_private.fail(409, 'conflict', 'employee_exists');
  end;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'employee.save', 'employee', v_employee.id, 'success', jsonb_build_object('state', v_employee.state));
  return portal_private.employee_json(v_employee);
end;
$$;

-- ---------------------------------------------------------------------------
-- Stock API
-- ---------------------------------------------------------------------------
create or replace function api.stock_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_detail boolean;
begin
  perform portal_private.require_perm(v_ctx, 'stock.read.aggregate');
  v_detail := portal_private.has_perm(v_ctx, 'stock.read.detail');
  return jsonb_build_object(
    'products', (
      select coalesce(jsonb_agg(
        portal_private.product_json(v_ctx.company_id, p, v_detail, true, v_detail)
        order by p.vendor, p.name), '[]'::jsonb)
      from portal.products p where p.company_id = v_ctx.company_id and p.active),
    'disputes', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', sd.id, 'productId', sd.product_id, 'reasonCode', sd.reason_code, 'openedAt', sd.opened_at)
        order by sd.opened_at), '[]'::jsonb)
      from portal.stock_disputes sd where sd.company_id = v_ctx.company_id and sd.state = 'open'),
    'canReconcile', portal_private.has_perm(v_ctx, 'stock.reconcile'),
    'canSeeDetail', v_detail);
end;
$$;

create or replace function api.stock_detail(p_ctx jsonb, p_product_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_product portal.products%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'stock.read.detail');
  select * into v_product from portal.products where company_id = v_ctx.company_id and id = p_product_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'stock.detail_read', 'product', p_product_id, 'success', '{}'::jsonb);
  return jsonb_build_object(
    'product', portal_private.product_json(v_ctx.company_id, v_product, true, true, true),
    'assignments', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', a.id, 'employeeId', a.employee_id,
        'holder', coalesce(e.given_name || ' ' || e.family_name, a.assignee_label),
        'state', a.state, 'origin', a.origin, 'assignedAt', a.assigned_at) order by a.assigned_at desc), '[]'::jsonb)
      from (
        select * from portal.assignments a0
        where a0.company_id = v_ctx.company_id and a0.product_id = p_product_id and a0.state <> 'released'
        order by a0.assigned_at desc limit 200) a
      left join portal.employees e on e.company_id = a.company_id and e.id = a.employee_id),
    'movements', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', m.id, 'kind', m.kind, 'quantity', m.quantity, 'occurredAt', m.occurred_at,
        'actorKind', m.actor_kind, 'reason', m.reason, 'requestId', m.request_id,
        'before', m.before_state, 'after', m.after_state) order by m.id desc), '[]'::jsonb)
      from (
        select * from portal.stock_movements m0
        where m0.company_id = v_ctx.company_id and m0.product_id = p_product_id
        order by m0.id desc limit 50) m));
end;
$$;

-- Shared guard for reconciliation writes: authority, single-use proof, expected version.
create or replace function portal_private.stock_lock_expected(
  p_company_id uuid, p_product_id uuid, p_expected_version integer)
returns portal.stock
language plpgsql
set search_path = ''
as $$
declare
  v_stock portal.stock%rowtype;
begin
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = p_product_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if p_expected_version is null or v_stock.version <> p_expected_version then
    perform portal_private.fail(409, 'stale');
  end if;
  return v_stock;
end;
$$;

create or replace function portal_private.int_field(p_payload jsonb, p_key text, p_max integer)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
begin
  if not (p_payload ? p_key) or jsonb_typeof(p_payload -> p_key) = 'null' then
    return null;
  end if;
  if (p_payload ->> p_key) !~ '^[0-9]{1,7}$' or (p_payload ->> p_key)::integer > p_max then
    perform portal_private.fail(422, 'validation', p_key);
  end if;
  return (p_payload ->> p_key)::integer;
end;
$$;

-- Authorised reconciliation. Kinds:
--   baseline        verified counts entered by hand (used may be omitted: usage unknown)
--   verify          confirm the current counts are still correct today
--   capacity_change supply verified after a purchase or reduction (contracted/assignable)
--   correction      used count corrected with a reason
--   link_existing   name the holder of an existing seat; usage is unchanged
--   dispute_open    freeze new allocations pending review
--   dispute_resolve close the dispute after counts are confirmed or corrected
create or replace function api.stock_movement(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_kind text := p_payload ->> 'kind';
  v_product_id uuid := portal_private.try_uuid(p_payload ->> 'productId');
  v_expected integer := portal_private.int_field(p_payload, 'expectedVersion', 9999999);
  v_reason text := nullif(btrim(coalesce(p_payload ->> 'reason', '')), '');
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_before jsonb;
  v_contracted integer;
  v_assignable integer;
  v_used integer;
  v_named integer;
  v_employee uuid;
  v_code text;
  v_result jsonb;
begin
  perform portal_private.require_perm(v_ctx, 'stock.reconcile');
  v_existing := portal_private.idem_begin(v_ctx, 'stock.movement', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_kind is null or v_kind not in ('baseline', 'verify', 'capacity_change', 'correction', 'link_existing',
                                      'dispute_open', 'dispute_resolve') then
    perform portal_private.fail(422, 'validation', 'kind');
  end if;
  if v_reason is not null and (length(v_reason) > 300 or v_reason ~ '[\x01-\x08\x0b-\x1f\x7f]') then
    perform portal_private.fail(422, 'validation', 'reason');
  end if;
  if v_kind in ('capacity_change', 'correction') and v_reason is null then
    perform portal_private.fail(422, 'validation', 'reason');
  end if;
  select * into v_product from portal.products where company_id = v_ctx.company_id and id = v_product_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_product.model <> 'seat' then
    perform portal_private.fail(409, 'conflict', 'not_seat_product');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'stock.movement', v_product_id, null,
    portal_private.jsonb_digest(p_payload));
  v_stock := portal_private.stock_lock_expected(v_ctx.company_id, v_product_id, v_expected);
  v_before := portal_private.stock_snap(v_stock);
  select count(*) into v_named from portal.assignments a
  where a.company_id = v_ctx.company_id and a.product_id = v_product_id and a.state <> 'released';

  if v_kind = 'baseline' then
    v_contracted := portal_private.int_field(p_payload, 'contracted', 1000000);
    v_assignable := portal_private.int_field(p_payload, 'assignable', 1000000);
    v_used := portal_private.int_field(p_payload, 'used', 1000000);
    if v_contracted is null or v_assignable is null then
      perform portal_private.fail(422, 'validation', 'assignable');
    end if;
    if v_assignable > v_contracted then
      perform portal_private.fail(422, 'validation', 'assignable');
    end if;
    if v_used is not null and v_used < greatest(v_named, v_stock.pending_return) then
      perform portal_private.fail(422, 'validation', 'used_below_named');
    end if;
    update portal.stock set
      contracted = v_contracted, assignable = v_assignable, used = v_used,
      outstanding_assign = 0, outstanding_release = 0,
      usage_state = case when v_used is null then 'unknown' else 'verified' end,
      last_verified_at = case when v_used is null then last_verified_at else now() end,
      verified_source = 'manual', version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock,
      case when (v_before ->> 'used') is null and (v_before ->> 'assignable') is null then 'opening' else 'snapshot' end,
      coalesce(v_used, 0), null, null, v_ctx.user_id, portal_private.actor_kind(v_ctx), v_reason);

  elsif v_kind = 'verify' then
    if v_stock.usage_state <> 'verified' or v_stock.disputed then
      perform portal_private.fail(409, 'conflict', 'counts_not_verifiable');
    end if;
    update portal.stock set last_verified_at = now(), verified_source = 'manual', version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'snapshot', coalesce(v_stock.used, 0), null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), coalesce(v_reason, 'Counts confirmed unchanged'));

  elsif v_kind = 'capacity_change' then
    v_contracted := portal_private.int_field(p_payload, 'contracted', 1000000);
    v_assignable := portal_private.int_field(p_payload, 'assignable', 1000000);
    if v_contracted is null or v_assignable is null or v_assignable > v_contracted then
      perform portal_private.fail(422, 'validation', 'assignable');
    end if;
    update portal.stock set
      contracted = v_contracted, assignable = v_assignable, version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'capacity_change',
      abs(v_assignable - coalesce((v_before ->> 'assignable')::integer, 0)), null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), v_reason);

  elsif v_kind = 'correction' then
    v_used := portal_private.int_field(p_payload, 'used', 1000000);
    if v_used is null or v_used < greatest(v_named, v_stock.pending_return) then
      perform portal_private.fail(422, 'validation', 'used_below_named');
    end if;
    update portal.stock set
      used = v_used, usage_state = 'verified', last_verified_at = now(), verified_source = 'manual',
      outstanding_assign = 0, outstanding_release = 0,
      version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'correction',
      abs(v_used - coalesce((v_before ->> 'used')::integer, 0)), null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), v_reason);

  elsif v_kind = 'link_existing' then
    -- Naming the holder of an existing seat consumes one unidentified assignment and
    -- leaves usage unchanged.
    v_employee := portal_private.try_uuid(p_payload ->> 'employeeId');
    if not exists (select 1 from portal.employees e where e.company_id = v_ctx.company_id and e.id = v_employee) then
      perform portal_private.fail(404, 'not_found');
    end if;
    if v_stock.used is null or v_named >= v_stock.used then
      perform portal_private.fail(409, 'conflict', 'no_unidentified_seat');
    end if;
    begin
      insert into portal.assignments (company_id, product_id, employee_id, origin)
      values (v_ctx.company_id, v_product_id, v_employee, 'existing');
    exception when unique_violation then
      perform portal_private.fail(409, 'conflict', 'already_assigned');
    end;
    update portal.stock set version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'link_existing', 0, null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), v_reason);

  elsif v_kind = 'dispute_open' then
    v_code := coalesce(p_payload ->> 'reasonCode', 'manual_review');
    if v_code not in ('count_mismatch', 'sync_ambiguous', 'unknown_holder', 'vendor_discrepancy', 'manual_review') then
      perform portal_private.fail(422, 'validation', 'reasonCode');
    end if;
    begin
      insert into portal.stock_disputes (company_id, product_id, reason_code, note, opened_by)
      values (v_ctx.company_id, v_product_id, v_code, v_reason, v_ctx.user_id);
    exception when unique_violation then
      perform portal_private.fail(409, 'conflict', 'dispute_open');
    end;
    update portal.stock set disputed = true, version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'dispute_open', 0, null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), v_reason);

  else
    v_code := coalesce(p_payload ->> 'resolution', '');
    if v_code not in ('counts_confirmed', 'counts_corrected', 'withdrawn') then
      perform portal_private.fail(422, 'validation', 'resolution');
    end if;
    update portal.stock_disputes set
      state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now(), resolution = v_code
    where company_id = v_ctx.company_id and product_id = v_product_id and state = 'open';
    if not found then
      perform portal_private.fail(409, 'conflict', 'no_open_dispute');
    end if;
    update portal.stock set
      disputed = false,
      last_verified_at = case when v_code = 'withdrawn' then last_verified_at else now() end,
      version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'dispute_resolve', 0, null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), v_reason);
    update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now()
    where company_id = v_ctx.company_id and kind = 'stock_disputed' and object_id = v_product_id and state <> 'resolved';
  end if;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'stock.movement', 'product', v_product_id, 'success', jsonb_build_object('movement', v_kind));
  v_result := jsonb_build_object('productId', v_product_id, 'kind', v_kind,
    'stock', portal_private.stock_view(v_ctx.company_id, v_product, true));
  return portal_private.idem_finish(v_ctx, 'stock.movement', p_key, v_result);
end;
$$;

-- CSV opening snapshot, step 1: preview. The web API parses the file with a strict schema
-- and sends typed rows; this function binds the company, maps rows to catalogue products
-- and records the stock version each row was previewed against.
create or replace function api.stock_import_preview(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_hash bytea;
  v_row jsonb;
  v_rows jsonb := '[]'::jsonb;
  v_preview jsonb := '[]'::jsonb;
  v_errors integer := 0;
  v_index integer := 0;
  v_seen text[] := array[]::text[];
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_error text;
  v_capacity integer;
  v_used integer;
  v_checked timestamptz;
  v_named integer;
  v_key text;
  v_id uuid;
begin
  perform portal_private.require_perm(v_ctx, 'stock.reconcile');
  perform portal_private.require_fresh_step_up(v_ctx);
  if coalesce(p_payload ->> 'fileHash', '') !~ '^[0-9a-f]{64}$' then
    perform portal_private.fail(422, 'validation', 'fileHash');
  end if;
  v_hash := decode(p_payload ->> 'fileHash', 'hex');
  if jsonb_typeof(p_payload -> 'rows') <> 'array' or jsonb_array_length(p_payload -> 'rows') not between 1 and 500 then
    perform portal_private.fail(422, 'validation', 'rows');
  end if;
  if exists (select 1 from portal.import_batches b
             where b.company_id = v_ctx.company_id and b.file_hash = v_hash and b.state = 'confirmed') then
    perform portal_private.fail(409, 'conflict', 'import_replayed');
  end if;
  update portal.import_batches set state = 'expired'
  where company_id = v_ctx.company_id and state = 'previewed' and expires_at <= now();
  if (select count(*) from portal.import_batches b
      where b.company_id = v_ctx.company_id and b.state = 'previewed') >= 3 then
    perform portal_private.fail(429, 'too_many_imports');
  end if;

  for v_row in select * from jsonb_array_elements(p_payload -> 'rows') loop
    v_index := v_index + 1;
    v_error := null;
    v_capacity := null;
    v_used := null;
    v_checked := null;
    v_product := null;
    v_stock := null;
    if jsonb_typeof(v_row) <> 'object'
       or exists (select 1 from jsonb_object_keys(v_row) k
                  where k not in ('vendor', 'sku', 'capacity', 'used', 'source', 'checked_at')) then
      v_error := 'unauthorised_field';
    else
      v_key := lower(btrim(coalesce(v_row ->> 'vendor', ''))) || chr(31) || lower(btrim(coalesce(v_row ->> 'sku', '')));
      if v_key = any (v_seen) then
        v_error := 'conflicting_row';
      else
        v_seen := v_seen || v_key;
        select * into v_product from portal.products p
        where p.company_id = v_ctx.company_id
          and lower(p.vendor) = lower(btrim(coalesce(v_row ->> 'vendor', '')))
          and lower(p.sku) = lower(btrim(coalesce(v_row ->> 'sku', '')));
        if not found then
          v_error := 'unknown_product';
        elsif v_product.model <> 'seat' then
          v_error := 'not_seat_product';
        elsif coalesce(v_row ->> 'capacity', '') !~ '^[0-9]{1,7}$' then
          v_error := 'capacity';
        elsif coalesce(v_row ->> 'used', '') !~ '^[0-9]{0,7}$' then
          v_error := 'used';
        elsif coalesce(v_row ->> 'source', '') !~ '^[A-Za-z0-9 _.-]{1,40}$' then
          v_error := 'source';
        elsif coalesce(v_row ->> 'checked_at', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})?)?$' then
          v_error := 'checked_at';
        else
          v_capacity := (v_row ->> 'capacity')::integer;
          v_used := nullif(v_row ->> 'used', '')::integer;
          begin
            v_checked := (v_row ->> 'checked_at')::timestamptz;
          exception when others then
            v_error := 'checked_at';
          end;
          if v_error is null and (v_checked > now() + interval '1 day' or v_checked < now() - interval '366 days') then
            v_error := 'checked_at';
          end if;
          if v_error is null then
            select * into v_stock from portal.stock s
            where s.company_id = v_ctx.company_id and s.product_id = v_product.id;
            select count(*) into v_named from portal.assignments a
            where a.company_id = v_ctx.company_id and a.product_id = v_product.id and a.state <> 'released';
            if v_used is not null and v_used < greatest(v_named, coalesce(v_stock.pending_return, 0)) then
              v_error := 'used_below_named';
            end if;
          end if;
        end if;
      end if;
    end if;

    if v_error is not null then
      v_errors := v_errors + 1;
      v_preview := v_preview || jsonb_build_array(jsonb_build_object('row', v_index, 'error', v_error));
    else
      v_rows := v_rows || jsonb_build_array(jsonb_build_object(
        'product_id', v_product.id, 'capacity', v_capacity, 'used', v_used,
        'source', v_row ->> 'source', 'checked_at', v_checked, 'expected_version', v_stock.version));
      v_preview := v_preview || jsonb_build_array(jsonb_build_object(
        'row', v_index, 'productId', v_product.id, 'product', v_product.name,
        'vendor', v_product.vendor, 'sku', v_product.sku,
        'currentAssignable', v_stock.assignable, 'currentUsed', v_stock.used,
        'newAssignable', v_capacity, 'newUsed', v_used,
        'reservedKept', v_stock.reserved, 'pendingReturnKept', v_stock.pending_return));
    end if;
  end loop;

  insert into portal.import_batches (company_id, file_hash, row_count, rows, preview, error_count, created_by)
  values (v_ctx.company_id, v_hash, v_index,
          case when v_errors = 0 then v_rows else '[]'::jsonb end, v_preview, v_errors, v_ctx.user_id)
  returning id into v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'stock.import_preview', 'import_batch', v_id, 'success',
    jsonb_build_object('rows', v_index, 'count', v_errors));
  return jsonb_build_object('batchId', v_id, 'rowCount', v_index, 'errorCount', v_errors,
    'preview', v_preview, 'canConfirm', v_errors = 0);
end;
$$;

-- Step 2: confirm atomically. Stock versions are rechecked under lock; a replayed file or a
-- preview made against older counts is refused without changing anything.
create or replace function api.stock_import_confirm(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'batchId');
  v_batch portal.import_batches%rowtype;
  v_row jsonb;
  v_stock portal.stock%rowtype;
  v_before jsonb;
  v_applied integer := 0;
  v_result jsonb;
begin
  perform portal_private.require_perm(v_ctx, 'stock.reconcile');
  v_existing := portal_private.idem_begin(v_ctx, 'stock.import_confirm', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  select * into v_batch from portal.import_batches
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_batch.state <> 'previewed' or v_batch.expires_at <= now() or v_batch.error_count > 0 then
    perform portal_private.fail(409, 'conflict', 'batch_not_confirmable');
  end if;
  if exists (select 1 from portal.import_batches b
             where b.company_id = v_ctx.company_id and b.file_hash = v_batch.file_hash and b.state = 'confirmed') then
    perform portal_private.fail(409, 'conflict', 'import_replayed');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'stock.import_confirm', v_id, null,
    portal_private.jsonb_digest(jsonb_build_object('batchId', v_id)));

  for v_row in
    select x from jsonb_array_elements(v_batch.rows) x order by (x ->> 'product_id')::uuid
  loop
    select * into v_stock from portal.stock
    where company_id = v_ctx.company_id and product_id = (v_row ->> 'product_id')::uuid for update;
    if not found or v_stock.version <> (v_row ->> 'expected_version')::integer then
      perform portal_private.fail(409, 'stale', 'stale_preview');
    end if;
    v_before := portal_private.stock_snap(v_stock);
    update portal.stock set
      contracted = (v_row ->> 'capacity')::integer,
      assignable = (v_row ->> 'capacity')::integer,
      used = (v_row ->> 'used')::integer,
      usage_state = case when (v_row ->> 'used') is null then 'unknown' else 'verified' end,
      last_verified_at = case when (v_row ->> 'used') is null then last_verified_at
                              else (v_row ->> 'checked_at')::timestamptz end,
      verified_source = 'csv', version = version + 1, updated_at = now()
    where company_id = v_ctx.company_id and product_id = v_stock.product_id
    returning * into v_stock;
    perform portal_private.stock_move(v_before, v_stock, 'snapshot', coalesce(v_stock.used, 0), null, null,
      v_ctx.user_id, portal_private.actor_kind(v_ctx), 'CSV import: ' || (v_row ->> 'source'));
    v_applied := v_applied + 1;
  end loop;

  update portal.import_batches set state = 'confirmed', confirmed_by = v_ctx.user_id, confirmed_at = now()
  where company_id = v_ctx.company_id and id = v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'stock.import_confirm', 'import_batch', v_id, 'success', jsonb_build_object('rows', v_applied));
  v_result := jsonb_build_object('batchId', v_id, 'applied', v_applied, 'state', 'confirmed');
  return portal_private.idem_finish(v_ctx, 'stock.import_confirm', p_key, v_result);
end;
$$;

-- Audited refresh. Manual products have nothing to fetch: the caller is told which setup
-- step applies instead of being shown a button that does nothing.
create or replace function api.stock_refresh(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_product_id uuid := portal_private.try_uuid(p_payload ->> 'productId');
  v_product portal.products%rowtype;
  v_event uuid;
begin
  if not (portal_private.has_perm(v_ctx, 'stock.reconcile') or portal_private.has_perm(v_ctx, 'stock.read.detail')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_product from portal.products where company_id = v_ctx.company_id and id = v_product_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_product.source not in ('graph', 'adapter') then
    perform portal_private.fail(409, 'setup_dependency', 'manual_product');
  end if;
  if not exists (select 1 from portal.stock_sources ss
                 where ss.company_id = v_ctx.company_id and ss.source = 'graph' and ss.state = 'enabled') then
    perform portal_private.fail(409, 'setup_dependency', 'source_not_enabled');
  end if;
  v_event := portal_private.enqueue(v_ctx.company_id, 'stock:' || v_ctx.company_id::text, 'stock.sync', 'refresh',
    'stock.sync:' || to_char(date_trunc('hour', now()), 'YYYYMMDDHH24') || ':' || (extract(minute from now())::integer / 5)::text,
    jsonb_build_object('source', 'graph'), 4);
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'stock.refresh', 'product', v_product_id, 'success', jsonb_build_object('source', v_product.source));
  return jsonb_build_object('queued', v_event is not null);
end;
$$;

call portal_private.apply_function_security();
