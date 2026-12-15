-- =============================================================================
-- 20261214100800_api_identity.sql
-- User-path API: profile, contexts, account sessions, members, invitations, identity
-- review, reviewed recovery, two-person control changes, support grants and the
-- IC workspace's company administration.
--
-- Every function: verified JWT -> live portal session -> server-held company -> named
-- permission -> (idempotency) -> (single-use proof) -> work + audit + outbox in one
-- transaction. Browser values select; they never grant.
-- =============================================================================

create unique index if not exists companies_unique_name
  on portal.companies (lower(display_name)) where state <> 'exited';

-- ---------------------------------------------------------------------------
-- Shared command helpers
-- ---------------------------------------------------------------------------
create or replace function portal_private.idem_begin(
  p_ctx portal_private.ctx_t, p_operation text, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_digest bytea := portal_private.jsonb_digest(p_payload);
  v_row portal.idempotency_keys%rowtype;
begin
  if p_key is null or p_key !~ '^[A-Za-z0-9_-]{16,128}$' then
    perform portal_private.fail(400, 'idempotency_key_required');
  end if;
  insert into portal.idempotency_keys (company_id, principal, operation, idem_key, payload_digest)
  values (p_ctx.company_id, p_ctx.user_id, p_operation, p_key, v_digest)
  on conflict do nothing;
  if found then
    return null;
  end if;
  select * into v_row from portal.idempotency_keys
  where company_id = p_ctx.company_id and principal = p_ctx.user_id
    and operation = p_operation and idem_key = p_key
  for update;
  if not found then
    perform portal_private.fail(409, 'conflict', 'idempotency_retry');
  end if;
  if v_row.payload_digest <> v_digest then
    perform portal_private.fail(409, 'idempotency_mismatch');
  end if;
  if v_row.result_ref is null then
    perform portal_private.fail(409, 'conflict', 'idempotency_retry');
  end if;
  return v_row.result_ref || jsonb_build_object('replayed', true);
end;
$$;

create or replace function portal_private.idem_finish(
  p_ctx portal_private.ctx_t, p_operation text, p_key text, p_result jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  update portal.idempotency_keys set result_ref = p_result
  where company_id = p_ctx.company_id and principal = p_ctx.user_id
    and operation = p_operation and idem_key = p_key;
  return p_result;
end;
$$;

-- Outbox insert with a per-company growth bound. Urgent events are never refused.
create or replace function portal_private.enqueue(
  p_company_id uuid,
  p_stream text,
  p_kind text,
  p_action text,
  p_dedupe_key text,
  p_payload jsonb,
  p_priority integer default 5,
  p_request_id uuid default null,
  p_revision integer default null,
  p_available_at timestamptz default null)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_priority > 1 and (
    select count(*) from portal.outbox_events e
    where e.company_id = p_company_id and e.state = 'pending') >= 2000 then
    perform portal_private.fail(429, 'queue_full');
  end if;
  insert into portal.outbox_events
    (company_id, stream, kind, action, dedupe_key, payload, priority, request_id, revision, available_at)
  values
    (p_company_id, p_stream, p_kind, p_action, p_dedupe_key, coalesce(p_payload, '{}'::jsonb),
     p_priority, p_request_id, p_revision, coalesce(p_available_at, now()))
  on conflict (company_id, dedupe_key) do nothing
  returning id into v_id;
  return v_id;
end;
$$;

-- Invalidates every live session of a user. Used on privilege change, factor change,
-- freeze and "sign out everywhere".
create or replace function portal_private.bump_security_epoch(p_user_id uuid, p_reason text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update portal_private.user_security
    set security_epoch = security_epoch + 1, updated_at = now()
    where user_id = p_user_id;
  update portal_private.sessions
    set revoked_at = now(), revoke_reason = p_reason
    where user_id = p_user_id and revoked_at is null;
end;
$$;

-- Caller must hold the company row lock. Keeps at least one active administrator.
create or replace function portal_private.assert_admin_remains(p_company_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from portal.companies c where c.id = p_company_id and c.state = 'active')
     and not exists (
       select 1
       from portal.memberships m
       join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
       where m.company_id = p_company_id and m.state = 'active' and r.role = 'company_admin') then
    perform portal_private.fail(409, 'last_admin');
  end if;
end;
$$;

create or replace function portal_private.lock_company(p_company_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from portal.companies c where c.id = p_company_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
end;
$$;

create or replace function portal_private.is_privileged_roles(p_roles text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_roles is distinct from array['requester']::text[];
$$;

-- ---------------------------------------------------------------------------
-- Profile and contexts
-- ---------------------------------------------------------------------------
create or replace function api.me()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.session_ctx();
  v_profile portal_private.profiles%rowtype;
  v_session record;
  v_company jsonb;
  v_available boolean := false;
  v_permissions text[] := array[]::text[];
  v_roles text[] := array[]::text[];
  v_control text[];
begin
  select * into v_profile from portal_private.profiles where user_id = v_ctx.user_id;
  select s.idle_expires_at, s.absolute_expires_at, s.signed_in_at into v_session
  from portal_private.sessions s where s.id = v_ctx.session_id;
  select coalesce(array_agg(op.permission order by op.permission), array[]::text[]) into v_control
  from portal_private.operator_permissions op
  join portal_private.operators o on o.user_id = op.user_id and o.state = 'active'
  where op.user_id = v_ctx.user_id;

  if v_ctx.company_id is not null then
    v_available := portal_private.rls_company() is not distinct from v_ctx.company_id;
    if v_available then
      v_permissions := portal_private.effective_permissions(
        v_ctx.user_id, v_ctx.company_id, v_ctx.context_kind, v_ctx.support_grant_id);
      select coalesce(array_agg(r.role order by r.role), array[]::text[]) into v_roles
      from portal.membership_roles r
      where v_ctx.context_kind = 'member' and r.company_id = v_ctx.company_id and r.user_id = v_ctx.user_id;
      select jsonb_build_object(
        'id', c.id, 'name', c.display_name, 'state', c.state, 'timeZone', c.timezone,
        'brandPrimary', c.brand_primary, 'brandLogoText', c.brand_logo_text,
        'ticketMode', c.ticket_mode, 'attachmentsEnabled', c.attachments_enabled,
        'emergencyProcedure', c.emergency_procedure, 'urgentAckMinutes', c.urgent_ack_minutes)
        into v_company
      from portal.companies c where c.id = v_ctx.company_id;
    end if;
  end if;

  return jsonb_build_object(
    'userId', v_ctx.user_id,
    'email', v_profile.email_norm,
    'displayName', v_profile.display_name,
    'isOperator', cardinality(v_control) > 0,
    'controlPermissions', to_jsonb(v_control),
    'context', case when v_ctx.company_id is null then null else jsonb_build_object(
      'companyId', v_ctx.company_id,
      'kind', v_ctx.context_kind,
      'version', v_ctx.context_version,
      'available', v_available) end,
    'contextVersion', v_ctx.context_version,
    'company', v_company,
    'roles', to_jsonb(v_roles),
    'permissions', to_jsonb(v_permissions),
    'session', jsonb_build_object(
      'signedInAt', v_session.signed_in_at,
      'idleExpiresAt', v_session.idle_expires_at,
      'absoluteExpiresAt', v_session.absolute_expires_at,
      'stepUpAt', v_ctx.step_up_at,
      'serverTime', now()));
end;
$$;

-- Only the caller's own active memberships and explicit operator grants. A verified domain
-- is used solely to suggest one of those permitted companies.
create or replace function api.contexts()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.session_ctx();
  v_email text;
  v_member jsonb;
  v_support jsonb;
  v_control boolean;
  v_suggested uuid;
begin
  select p.email_norm into v_email from portal_private.profiles p where p.user_id = v_ctx.user_id;

  select coalesce(jsonb_agg(jsonb_build_object(
      'companyId', c.id, 'name', c.display_name,
      'roles', (select coalesce(jsonb_agg(r.role order by r.role), '[]'::jsonb)
                from portal.membership_roles r
                where r.company_id = m.company_id and r.user_id = m.user_id))
      order by c.display_name), '[]'::jsonb)
    into v_member
  from portal.memberships m
  join portal.companies c on c.id = m.company_id and c.state = 'active'
  where m.user_id = v_ctx.user_id and m.state = 'active';

  select c.id into v_suggested
  from portal.memberships m
  join portal.companies c on c.id = m.company_id and c.state = 'active'
  join portal.company_domains d on d.company_id = c.id and d.state = 'verified'
  where m.user_id = v_ctx.user_id and m.state = 'active'
    and d.domain = portal_private.email_domain(v_email)
  order by c.display_name
  limit 1;

  select coalesce(jsonb_agg(jsonb_build_object(
      'companyId', c.id, 'name', c.display_name, 'grantId', g.id, 'expiresAt', g.expires_at,
      'permissions', to_jsonb(g.permissions)) order by c.display_name), '[]'::jsonb)
    into v_support
  from portal_private.support_grants g
  join portal.companies c on c.id = g.company_id and c.state = 'active'
  join portal_private.operators o on o.user_id = g.operator_user_id and o.state = 'active'
  where g.operator_user_id = v_ctx.user_id and g.state = 'approved'
    and g.revoked_at is null and g.expires_at > now();

  v_control := portal_private.rls_has_control('control.company.read');

  return jsonb_build_object(
    'member', v_member,
    'support', v_support,
    'controlWorkspace', v_control,
    'suggestedCompanyId', v_suggested,
    'current', case when v_ctx.company_id is null then null else jsonb_build_object(
      'companyId', v_ctx.company_id, 'kind', v_ctx.context_kind) end,
    'contextVersion', v_ctx.context_version);
end;
$$;

-- ---------------------------------------------------------------------------
-- Account: own sessions
-- ---------------------------------------------------------------------------
create or replace function api.account_sessions()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.session_ctx();
begin
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'current', s.id = v_ctx.session_id, 'signedInAt', s.signed_in_at,
      'lastSeenAt', s.last_seen_at, 'client', s.client_label,
      'expiresAt', least(s.idle_expires_at, s.absolute_expires_at)) order by s.last_seen_at desc), '[]'::jsonb)
    from portal_private.sessions s
    where s.user_id = v_ctx.user_id and s.stage = 'active' and s.revoked_at is null
      and s.idle_expires_at > now() and s.absolute_expires_at > now());
end;
$$;

create or replace function api.account_session_revoke(p_session_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.session_ctx();
begin
  perform 1 from portal_private.sessions
  where id = p_session_id and user_id = v_ctx.user_id and revoked_at is null
  for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  -- The audit row is written while the caller's session is still live. When the session
  -- being revoked is the current one, an audit insert after the revocation would no longer
  -- have a live session to be checked against and the whole call would be refused.
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'user', 'auth.session_revoke', 'session',
    p_session_id, 'success', '{}'::jsonb);
  update portal_private.sessions set revoked_at = now(), revoke_reason = 'user_revoked'
  where id = p_session_id and user_id = v_ctx.user_id and revoked_at is null;
  return jsonb_build_object('revoked', true, 'current', p_session_id = v_ctx.session_id);
end;
$$;

create or replace function api.account_revoke_all()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.session_ctx();
begin
  -- Audit first: once the epoch is bumped the caller's own session is revoked too, and an
  -- audit insert after that point is refused for want of a live session.
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'user', 'auth.session_revoke_all', 'session',
    v_ctx.session_id, 'success', '{}'::jsonb);
  perform portal_private.bump_security_epoch(v_ctx.user_id, 'user_revoked_all');
  return jsonb_build_object('revoked', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Members
-- ---------------------------------------------------------------------------
create or replace function api.members_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'member.read');
  return jsonb_build_object('members', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'userId', m.user_id,
      'displayName', p.display_name,
      'email', p.email_norm,
      'state', m.state,
      'roles', (select coalesce(jsonb_agg(r.role order by r.role), '[]'::jsonb)
                from portal.membership_roles r where r.company_id = m.company_id and r.user_id = m.user_id),
      'authorities', (select coalesce(jsonb_agg(a.authority order by a.authority), '[]'::jsonb)
                from portal.membership_authorities a
                where a.company_id = m.company_id and a.user_id = m.user_id
                  and (a.expires_at is null or a.expires_at > now())),
      'binding', coalesce((select fb.state from portal_private.factor_bindings fb
                 where fb.user_id = m.user_id and fb.state in ('approved', 'pending_review')
                 order by (fb.state = 'approved') desc limit 1), 'none'),
      'frozen', exists (select 1 from portal_private.user_security us
                 where us.user_id = m.user_id and us.frozen_at is not null),
      'version', m.row_version) order by p.display_name), '[]'::jsonb)
    from portal.memberships m
    join portal_private.profiles p on p.user_id = m.user_id
    where m.company_id = v_ctx.company_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Invitations
-- ---------------------------------------------------------------------------
create or replace function portal_private.invitation_json(p_inv portal.invitations)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_inv.id, 'email', p_inv.email_norm, 'displayName', p_inv.display_name,
    'roles', to_jsonb(p_inv.roles), 'state', p_inv.state, 'invitedAt', p_inv.invited_at,
    'expiresAt', p_inv.expires_at, 'domainException', p_inv.domain_exception,
    'needsReview', p_inv.state = 'pending_review');
$$;

create or replace function api.invitations_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'member.read');
  return jsonb_build_object('invitations', (
    select coalesce(jsonb_agg(portal_private.invitation_json(i) order by i.invited_at desc), '[]'::jsonb)
    from portal.invitations i
    where i.company_id = v_ctx.company_id
      and i.state in ('pending_review', 'pending_identity', 'pending', 'sent')));
end;
$$;

-- Issue an invitation for an exact work address. A company administrator may invite
-- ordinary requesters only. Privileged roles and any address outside the company's
-- verified domains are proposals that an independent reviewer must approve.
create or replace function api.invitation_create(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_email text := portal_private.normalise_email(p_payload ->> 'email');
  v_name text := btrim(coalesce(p_payload ->> 'displayName', ''));
  v_roles text[];
  v_domain_ok boolean;
  v_privileged boolean;
  v_exception boolean := false;
  v_state text;
  v_inv portal.invitations%rowtype;
begin
  if v_ctx.context_kind = 'member' then
    perform portal_private.require_perm(v_ctx, 'member.invite.requester');
  else
    perform portal_private.require_perm(v_ctx, 'member.grant.propose');
  end if;
  perform portal_private.require_fresh_step_up(v_ctx);

  v_existing := portal_private.idem_begin(v_ctx, 'invitation.create', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;

  if jsonb_typeof(p_payload -> 'roles') <> 'array' then
    perform portal_private.fail(422, 'validation', 'roles');
  end if;
  select array_agg(distinct x order by x) into v_roles from jsonb_array_elements_text(p_payload -> 'roles') x;
  if v_roles is null or not (v_roles <@ array['requester', 'approver', 'technician', 'company_admin', 'auditor']) then
    perform portal_private.fail(422, 'validation', 'roles');
  end if;
  if not portal_private.is_valid_email(v_email) then
    perform portal_private.fail(422, 'validation', 'email');
  end if;
  if length(v_name) not between 1 and 120 then
    perform portal_private.fail(422, 'validation', 'displayName');
  end if;

  v_privileged := portal_private.is_privileged_roles(v_roles);
  if v_ctx.context_kind = 'member' and v_privileged then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if v_email = (select p.email_norm from portal_private.profiles p where p.user_id = v_ctx.user_id) then
    perform portal_private.fail(403, 'forbidden');
  end if;

  v_domain_ok := exists (
    select 1 from portal.company_domains d
    where d.company_id = v_ctx.company_id and d.state = 'verified'
      and d.domain = portal_private.email_domain(v_email));
  if not v_domain_ok then
    if v_ctx.context_kind = 'member' then
      perform portal_private.fail(422, 'validation', 'email_domain');
    end if;
    v_exception := true;
  end if;

  perform portal_private.lock_company(v_ctx.company_id);
  if exists (
    select 1 from portal.invitations i
    where i.company_id = v_ctx.company_id and i.email_norm = v_email
      and i.state in ('pending_review', 'pending_identity', 'pending', 'sent')) then
    perform portal_private.fail(409, 'conflict', 'invitation_open');
  end if;

  v_state := case when v_privileged or v_exception then 'pending_review' else 'pending_identity' end;
  insert into portal.invitations
    (company_id, email_norm, display_name, roles, state, invited_by, inviter_context, domain_exception)
  values
    (v_ctx.company_id, v_email, v_name, v_roles, v_state, v_ctx.user_id,
     case when v_ctx.context_kind = 'member' then 'member' else 'control' end, v_exception)
  returning * into v_inv;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'invitation.create', 'invitation', v_inv.id, 'success',
    jsonb_build_object('roles', to_jsonb(v_roles), 'state', v_state));
  return portal_private.idem_finish(v_ctx, 'invitation.create', p_key, portal_private.invitation_json(v_inv));
end;
$$;

-- Independent review of a privileged or out-of-domain invitation.
create or replace function api.invitation_review(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'invitationId');
  v_decision text := p_payload ->> 'decision';
  v_inv portal.invitations%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'member.grant.review');
  v_existing := portal_private.idem_begin(v_ctx, 'invitation.review', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_decision not in ('approve', 'reject') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  select * into v_inv from portal.invitations
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_inv.state <> 'pending_review' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_inv.invited_by = v_ctx.user_id
     or v_inv.email_norm = (select p.email_norm from portal_private.profiles p where p.user_id = v_ctx.user_id) then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'invitation.review', v_id, null,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));

  update portal.invitations set
    state = case when v_decision = 'approve' then 'pending_identity' else 'rejected' end,
    grant_reviewed_by = v_ctx.user_id,
    grant_reviewed_at = now()
  where company_id = v_ctx.company_id and id = v_id
  returning * into v_inv;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'invitation.review', 'invitation',
    v_id, 'success', jsonb_build_object('decision', v_decision, 'roles', to_jsonb(v_inv.roles)));
  return portal_private.idem_finish(v_ctx, 'invitation.review', p_key, portal_private.invitation_json(v_inv));
end;
$$;

-- Called after the web API has ensured that a provider identity exists for the address.
-- Verifies that against the provider, creates the portal profile and queues the email.
-- The single-use token is minted by the mail worker at send time: only its digest is stored.
create or replace function api.invitation_ready(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'invitationId');
  v_inv portal.invitations%rowtype;
  v_uid uuid;
  v_existing_profile portal_private.profiles%rowtype;
begin
  if not (portal_private.has_perm(v_ctx, 'member.invite.requester')
          or portal_private.has_perm(v_ctx, 'member.grant.propose')
          or portal_private.has_perm(v_ctx, 'member.grant.review')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_inv from portal.invitations
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_inv.state in ('pending', 'sent') then
    return portal_private.invitation_json(v_inv);
  end if;
  if v_inv.state <> 'pending_identity' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;

  v_uid := portal_private.provider_user_id_by_email(v_inv.email_norm);
  if v_uid is null then
    perform portal_private.fail(409, 'conflict', 'identity_not_ready');
  end if;
  select * into v_existing_profile from portal_private.profiles where email_norm = v_inv.email_norm;
  if found and v_existing_profile.user_id <> v_uid then
    perform portal_private.fail(409, 'conflict', 'identity_conflict');
  end if;
  insert into portal_private.profiles (user_id, email_norm, display_name)
  values (v_uid, v_inv.email_norm, v_inv.display_name)
  on conflict (user_id) do nothing;
  insert into portal_private.user_security (user_id) values (v_uid) on conflict (user_id) do nothing;

  update portal.invitations set state = 'pending', expires_at = now() + interval '24 hours'
  where company_id = v_ctx.company_id and id = v_id
  returning * into v_inv;

  perform portal_private.enqueue(v_ctx.company_id, 'invite:' || v_id::text, 'invitation.send', 'send',
    'invitation.send:' || v_id::text, jsonb_build_object('invitation_id', v_id), 3);
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'invitation.queue', 'invitation', v_id, 'success', '{}'::jsonb);
  return portal_private.invitation_json(v_inv);
end;
$$;

-- Reissue invalidates the earlier invitation and its token.
create or replace function api.invitation_reissue(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'invitationId');
  v_old portal.invitations%rowtype;
  v_new portal.invitations%rowtype;
begin
  if v_ctx.context_kind = 'member' then
    perform portal_private.require_perm(v_ctx, 'member.invite.requester');
  else
    perform portal_private.require_perm(v_ctx, 'member.grant.propose');
  end if;
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'invitation.reissue', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  select * into v_old from portal.invitations
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_old.state not in ('pending_identity', 'pending', 'sent', 'expired') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_ctx.context_kind = 'member' and v_old.roles <> array['requester'] then
    perform portal_private.fail(403, 'forbidden');
  end if;

  update portal.invitations set state = 'superseded', token_digest = null
  where company_id = v_ctx.company_id and id = v_id;
  update portal.outbox_events set state = 'superseded', updated_at = now()
  where company_id = v_ctx.company_id and dedupe_key = 'invitation.send:' || v_id::text
    and state = 'pending';

  insert into portal.invitations
    (company_id, email_norm, display_name, roles, state, invited_by, inviter_context,
     domain_exception, grant_reviewed_by, grant_reviewed_at)
  values
    (v_ctx.company_id, v_old.email_norm, v_old.display_name, v_old.roles, 'pending_identity',
     v_old.invited_by, v_old.inviter_context, v_old.domain_exception,
     v_old.grant_reviewed_by, v_old.grant_reviewed_at)
  returning * into v_new;
  update portal.invitations set superseded_by = v_new.id
  where company_id = v_ctx.company_id and id = v_id;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'invitation.reissue', 'invitation', v_new.id, 'success', '{}'::jsonb);
  return portal_private.idem_finish(v_ctx, 'invitation.reissue', p_key, portal_private.invitation_json(v_new));
end;
$$;

create or replace function api.invitation_revoke(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'invitationId');
  v_inv portal.invitations%rowtype;
begin
  if not (portal_private.has_perm(v_ctx, 'member.invite.requester')
          or portal_private.has_perm(v_ctx, 'member.grant.propose')
          or portal_private.has_perm(v_ctx, 'member.revoke')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_inv from portal.invitations
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_ctx.context_kind = 'member' and v_inv.roles <> array['requester'] then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if v_inv.state not in ('pending_review', 'pending_identity', 'pending', 'sent') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.invitations set state = 'revoked', token_digest = null, revoked_by = v_ctx.user_id, revoked_at = now()
  where company_id = v_ctx.company_id and id = v_id;
  update portal.outbox_events set state = 'cancelled', updated_at = now()
  where company_id = v_ctx.company_id and dedupe_key = 'invitation.send:' || v_id::text and state = 'pending';
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'invitation.revoke', 'invitation', v_id, 'success', '{}'::jsonb);
  return jsonb_build_object('revoked', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Membership disablement and role removal (protective, single authorised actor)
-- ---------------------------------------------------------------------------
create or replace function api.member_disable(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_target uuid := portal_private.try_uuid(p_payload ->> 'userId');
  v_member portal.memberships%rowtype;
  v_roles text[];
begin
  if not (portal_private.has_perm(v_ctx, 'member.disable.requester') or portal_private.has_perm(v_ctx, 'member.revoke')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'member.disable', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  perform portal_private.lock_company(v_ctx.company_id);
  select * into v_member from portal.memberships
  where company_id = v_ctx.company_id and user_id = v_target for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_target = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select coalesce(array_agg(r.role order by r.role), array[]::text[]) into v_roles
  from portal.membership_roles r where r.company_id = v_ctx.company_id and r.user_id = v_target;
  if not portal_private.has_perm(v_ctx, 'member.revoke') and portal_private.is_privileged_roles(v_roles)
     and cardinality(v_roles) > 0 then
    perform portal_private.fail(403, 'forbidden');
  end if;

  update portal.memberships set state = 'disabled', disabled_at = now(), disabled_by = v_ctx.user_id
  where company_id = v_ctx.company_id and user_id = v_target;
  perform portal_private.assert_admin_remains(v_ctx.company_id);
  perform portal_private.bump_security_epoch(v_target, 'membership_disabled');

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'member.disable', 'membership', v_target, 'success', jsonb_build_object('roles', to_jsonb(v_roles)));
  return portal_private.idem_finish(v_ctx, 'member.disable', p_key, jsonb_build_object('userId', v_target, 'state', 'disabled'));
end;
$$;

create or replace function api.member_role_revoke(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_target uuid := portal_private.try_uuid(p_payload ->> 'userId');
  v_role text := p_payload ->> 'role';
  v_count integer;
begin
  perform portal_private.require_perm(v_ctx, 'member.revoke');
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'member.role_revoke', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  perform portal_private.lock_company(v_ctx.company_id);
  delete from portal.membership_roles
  where company_id = v_ctx.company_id and user_id = v_target and role = v_role;
  get diagnostics v_count = row_count;
  if v_count = 0 then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.assert_admin_remains(v_ctx.company_id);
  perform portal_private.bump_security_epoch(v_target, 'role_changed');
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'member.role_revoke', 'membership',
    v_target, 'success', jsonb_build_object('role', v_role));
  return portal_private.idem_finish(v_ctx, 'member.role_revoke', p_key, jsonb_build_object('userId', v_target, 'role', v_role, 'revoked', true));
end;
$$;

-- ---------------------------------------------------------------------------
-- Two-person control changes
-- ---------------------------------------------------------------------------
create or replace function portal_private.control_change_json(p_change portal.control_changes)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_change.id, 'kind', p_change.kind, 'state', p_change.state,
    'subjectUserId', p_change.subject_user_id,
    'subjectName', (select p.display_name from portal_private.profiles p where p.user_id = p_change.subject_user_id),
    'payload', p_change.payload, 'reference', p_change.reference,
    'proposedBy', (select p.display_name from portal_private.profiles p where p.user_id = p_change.proposed_by),
    'proposedByMe', p_change.proposed_by = portal_private.claim_uid(),
    'proposedAt', p_change.proposed_at, 'expiresAt', p_change.expires_at);
$$;

create or replace function api.control_changes_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  if v_ctx.context_kind <> 'control' then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return jsonb_build_object('changes', (
    select coalesce(jsonb_agg(portal_private.control_change_json(cc) order by cc.proposed_at desc), '[]'::jsonb)
    from portal.control_changes cc
    where cc.company_id = v_ctx.company_id and cc.state = 'proposed' and cc.expires_at > now()));
end;
$$;

create or replace function api.control_change_propose(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_kind text := p_payload ->> 'kind';
  v_subject uuid := portal_private.try_uuid(p_payload ->> 'userId');
  v_reference text := nullif(btrim(coalesce(p_payload ->> 'reference', '')), '');
  v_clean jsonb;
  v_roles text[];
  v_authority text;
  v_change portal.control_changes%rowtype;
begin
  if v_ctx.context_kind <> 'control' then
    perform portal_private.fail(403, 'forbidden');
  end if;
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'control_change.propose', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_reference is not null and v_reference !~ '^[A-Za-z0-9 _.:#/-]{0,80}$' then
    perform portal_private.fail(422, 'validation', 'reference');
  end if;

  if v_kind = 'role_grant' then
    perform portal_private.require_perm(v_ctx, 'member.grant.propose');
    select array_agg(distinct x order by x) into v_roles from jsonb_array_elements_text(p_payload -> 'roles') x;
    if v_roles is null or not (v_roles <@ array['requester', 'approver', 'technician', 'company_admin', 'auditor']) then
      perform portal_private.fail(422, 'validation', 'roles');
    end if;
    if not exists (select 1 from portal.memberships m
                   where m.company_id = v_ctx.company_id and m.user_id = v_subject and m.state = 'active') then
      perform portal_private.fail(404, 'not_found');
    end if;
    v_clean := jsonb_build_object('roles', to_jsonb(v_roles));
  elsif v_kind = 'authority_grant' then
    perform portal_private.require_perm(v_ctx, 'member.grant.propose');
    v_authority := p_payload ->> 'authority';
    if v_authority not in ('approve.purchase', 'approve.forwarding', 'export.bulk', 'stock.reconcile',
                           'employee.directory.read', 'audit.export') then
      perform portal_private.fail(422, 'validation', 'authority');
    end if;
    if not exists (select 1 from portal.memberships m
                   where m.company_id = v_ctx.company_id and m.user_id = v_subject and m.state = 'active') then
      perform portal_private.fail(404, 'not_found');
    end if;
    v_clean := jsonb_build_object('authority', v_authority);
  elsif v_kind = 'company_reactivate' then
    perform portal_private.require_perm(v_ctx, 'company.suspend');
    v_subject := null;
    v_clean := '{}'::jsonb;
  elsif v_kind = 'forwarding_policy' then
    perform portal_private.require_perm(v_ctx, 'company.settings.manage');
    v_subject := null;
    v_clean := jsonb_build_object('allowed', coalesce((p_payload ->> 'allowed')::boolean, false));
  else
    perform portal_private.fail(422, 'validation', 'kind');
  end if;
  if v_subject = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'self_grant');
  end if;

  insert into portal.control_changes (company_id, kind, subject_user_id, payload, reference, proposed_by)
  values (v_ctx.company_id, v_kind, v_subject, v_clean, v_reference, v_ctx.user_id)
  returning * into v_change;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'control_change.propose',
    'control_change', v_change.id, 'success', jsonb_build_object('kind', v_kind));
  return portal_private.idem_finish(v_ctx, 'control_change.propose', p_key, portal_private.control_change_json(v_change));
end;
$$;

create or replace function api.control_change_review(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'changeId');
  v_decision text := p_payload ->> 'decision';
  v_change portal.control_changes%rowtype;
  v_role text;
begin
  if v_ctx.context_kind <> 'control' then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_existing := portal_private.idem_begin(v_ctx, 'control_change.review', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_decision not in ('approve', 'reject') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  perform portal_private.lock_company(v_ctx.company_id);
  select * into v_change from portal.control_changes
  where id = v_id and company_id = v_ctx.company_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_change.state <> 'proposed' or v_change.expires_at <= now() then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_change.kind in ('role_grant', 'authority_grant') then
    perform portal_private.require_perm(v_ctx, 'member.grant.review');
  else
    perform portal_private.require_perm(v_ctx, 'company.review');
  end if;
  if v_change.proposed_by = v_ctx.user_id or v_change.subject_user_id = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  -- A client cannot go live with setup items outstanding.
  if v_decision = 'approve' and v_change.kind = 'company_reactivate'
     and exists (select 1 from portal.companies c where c.id = v_ctx.company_id and c.state = 'setup')
     and cardinality(portal_private.setup_blockers(v_ctx.company_id)) > 0 then
    perform portal_private.fail(409, 'setup_dependency', 'setup_incomplete');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'control_change.review', v_id, null,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));

  update portal.control_changes set
    state = case when v_decision = 'approve' then 'approved' else 'rejected' end,
    reviewed_by = v_ctx.user_id, reviewed_at = now()
  where id = v_id
  returning * into v_change;

  if v_decision = 'approve' then
    if v_change.kind = 'role_grant' then
      for v_role in select jsonb_array_elements_text(v_change.payload -> 'roles') loop
        insert into portal.membership_roles (company_id, user_id, role, granted_by, reviewed_by)
        values (v_ctx.company_id, v_change.subject_user_id, v_role, v_change.proposed_by, v_ctx.user_id)
        on conflict do nothing;
      end loop;
      perform portal_private.bump_security_epoch(v_change.subject_user_id, 'role_changed');
    elsif v_change.kind = 'authority_grant' then
      -- Replace rather than upsert: the definer role may insert and delete authorities but
      -- not update them, so an ON CONFLICT DO UPDATE here is refused for want of privilege.
      delete from portal.membership_authorities
      where company_id = v_ctx.company_id and user_id = v_change.subject_user_id
        and authority = v_change.payload ->> 'authority';
      insert into portal.membership_authorities (company_id, user_id, authority, granted_by, reviewed_by)
      values (v_ctx.company_id, v_change.subject_user_id, v_change.payload ->> 'authority',
              v_change.proposed_by, v_ctx.user_id);
      perform portal_private.bump_security_epoch(v_change.subject_user_id, 'role_changed');
    elsif v_change.kind = 'company_reactivate' then
      update portal.companies set state = 'active', suspended_at = null, suspended_by = null, suspended_reason = null
      where id = v_ctx.company_id and state in ('setup', 'suspended');
    elsif v_change.kind = 'forwarding_policy' then
      update portal.companies set external_forwarding_allowed = (v_change.payload ->> 'allowed')::boolean
      where id = v_ctx.company_id;
    end if;
  end if;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'control_change.review',
    'control_change', v_id, 'success', jsonb_build_object('kind', v_change.kind, 'decision', v_decision));
  return portal_private.idem_finish(v_ctx, 'control_change.review', p_key, portal_private.control_change_json(v_change));
end;
$$;

-- ---------------------------------------------------------------------------
-- Identity review: independent confirmation of an authenticator binding
-- ---------------------------------------------------------------------------
create or replace function api.identity_reviews_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_any boolean;
begin
  v_any := portal_private.has_perm(v_ctx, 'identity.review.any');
  if not (v_any or portal_private.has_perm(v_ctx, 'identity.review.requester')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return jsonb_build_object('reviews', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'bindingId', fb.id, 'userId', fb.user_id, 'displayName', p.display_name, 'email', p.email_norm,
      'requestedAt', fb.requested_at, 'recovery', fb.recovery_case_id is not null,
      'roles', (select coalesce(jsonb_agg(r.role order by r.role), '[]'::jsonb)
                from portal.membership_roles r
                where r.company_id = m.company_id and r.user_id = m.user_id)) order by fb.requested_at), '[]'::jsonb)
    from portal_private.factor_bindings fb
    join portal_private.profiles p on p.user_id = fb.user_id
    join portal.memberships m on m.company_id = v_ctx.company_id and m.user_id = fb.user_id
    where fb.state = 'pending_review'
      and fb.user_id <> v_ctx.user_id
      and (v_any or not exists (
        select 1 from portal.membership_roles r
        where r.company_id = m.company_id and r.user_id = m.user_id and r.role <> 'requester'))));
end;
$$;

create or replace function portal_private.identity_review_apply(
  p_ctx portal_private.ctx_t,
  p_binding portal_private.factor_bindings,
  p_decision text,
  p_channel text,
  p_reference text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_case portal_private.recovery_cases%rowtype;
begin
  if p_binding.state <> 'pending_review' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if p_binding.user_id = p_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  if p_decision not in ('approve', 'reject') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  if p_decision = 'approve' and (p_channel is null or p_channel not in ('phone_on_file', 'in_person', 'video_verified')) then
    perform portal_private.fail(422, 'validation', 'channel');
  end if;
  if p_reference is not null and p_reference !~ '^[A-Za-z0-9 _.:#/-]{0,80}$' then
    perform portal_private.fail(422, 'validation', 'reference');
  end if;

  if p_binding.recovery_case_id is not null then
    select * into v_case from portal_private.recovery_cases where id = p_binding.recovery_case_id for update;
    if v_case.state <> 'verified'
       or v_case.opened_by = p_ctx.user_id or v_case.verified_by = p_ctx.user_id then
      perform portal_private.fail(403, 'forbidden', 'independent_review_required');
    end if;
  end if;

  if p_decision = 'reject' then
    update portal_private.factor_bindings set
      state = 'rejected', reviewed_by = p_ctx.user_id, reviewed_at = now()
    where id = p_binding.id;
    return jsonb_build_object('bindingId', p_binding.id, 'state', 'rejected',
      'factorIdToRemove', p_binding.factor_id, 'userId', p_binding.user_id);
  end if;

  update portal_private.factor_bindings set
    state = 'approved', reviewed_by = p_ctx.user_id, reviewed_at = now(),
    review_channel = case when p_binding.recovery_case_id is not null then 'recovery_review' else p_channel end,
    review_reference = p_reference
  where id = p_binding.id;

  if p_binding.recovery_case_id is not null then
    update portal_private.recovery_cases set state = 'completed', reviewer = p_ctx.user_id, completed_at = now()
    where id = p_binding.recovery_case_id;
    update portal_private.user_security set
      frozen_at = null, frozen_reason = null, frozen_by = null,
      security_epoch = security_epoch + 1, updated_at = now()
    where user_id = p_binding.user_id;
  end if;
  return jsonb_build_object('bindingId', p_binding.id, 'state', 'approved');
end;
$$;

create or replace function api.identity_review_decide(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'bindingId');
  v_decision text := p_payload ->> 'decision';
  v_binding portal_private.factor_bindings%rowtype;
  v_member portal.memberships%rowtype;
  v_privileged boolean;
  v_result jsonb;
begin
  if not (portal_private.has_perm(v_ctx, 'identity.review.any')
          or portal_private.has_perm(v_ctx, 'identity.review.requester')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_existing := portal_private.idem_begin(v_ctx, 'identity.review', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;

  select * into v_binding from portal_private.factor_bindings where id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_member from portal.memberships
  where company_id = v_ctx.company_id and user_id = v_binding.user_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  v_privileged := exists (
    select 1 from portal.membership_roles r
    where r.company_id = v_ctx.company_id and r.user_id = v_binding.user_id and r.role <> 'requester');
  if v_privileged and not portal_private.has_perm(v_ctx, 'identity.review.any') then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if v_binding.recovery_case_id is not null and not portal_private.has_perm(v_ctx, 'identity.review.any') then
    perform portal_private.fail(403, 'forbidden');
  end if;

  perform portal_private.consume_proof(v_ctx, p_proof, 'identity.review', v_id, null,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));
  v_result := portal_private.identity_review_apply(v_ctx, v_binding, v_decision,
    p_payload ->> 'channel', nullif(btrim(coalesce(p_payload ->> 'reference', '')), ''));

  if v_decision = 'approve' then
    update portal.memberships set state = 'active', activated_at = now(), activated_by = v_ctx.user_id
    where company_id = v_ctx.company_id and user_id = v_binding.user_id and state = 'pending_review';
  end if;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'identity.review', 'factor_binding', v_id, 'success',
    jsonb_build_object('decision', v_decision, 'channel', coalesce(p_payload ->> 'channel', 'none')));
  if v_binding.recovery_case_id is not null and v_decision = 'approve' then
    perform portal_private.enqueue(v_ctx.company_id, 'notify:' || v_id::text, 'notify.security', 'recovery_completed',
      'recovery_completed:' || v_binding.recovery_case_id::text,
      jsonb_build_object('template', 'recovery_completed', 'user_id', v_binding.user_id), 2);
  end if;
  return portal_private.idem_finish(v_ctx, 'identity.review', p_key, v_result);
end;
$$;

-- Operator identities have no company; another operator confirms their binding.
create or replace function api.admin_identity_reviews()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.identity.review');
begin
  return jsonb_build_object('reviews', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'bindingId', fb.id, 'userId', fb.user_id, 'displayName', p.display_name, 'email', p.email_norm,
      'requestedAt', fb.requested_at, 'recovery', fb.recovery_case_id is not null) order by fb.requested_at), '[]'::jsonb)
    from portal_private.factor_bindings fb
    join portal_private.profiles p on p.user_id = fb.user_id
    join portal_private.operators o on o.user_id = fb.user_id
    where fb.state = 'pending_review' and fb.user_id <> v_ctx.user_id));
end;
$$;

create or replace function api.admin_identity_review_decide(p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.identity.review');
  v_id uuid := portal_private.try_uuid(p_payload ->> 'bindingId');
  v_decision text := p_payload ->> 'decision';
  v_binding portal_private.factor_bindings%rowtype;
  v_result jsonb;
begin
  select * into v_binding from portal_private.factor_bindings where id = v_id for update;
  if not found or not exists (select 1 from portal_private.operators o where o.user_id = v_binding.user_id) then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'identity.review', v_id, null,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));
  v_result := portal_private.identity_review_apply(v_ctx, v_binding, v_decision,
    p_payload ->> 'channel', nullif(btrim(coalesce(p_payload ->> 'reference', '')), ''));
  perform portal_private.audit_write(null, v_ctx.user_id, 'operator', 'identity.review', 'factor_binding', v_id,
    'success', jsonb_build_object('decision', v_decision, 'channel', coalesce(p_payload ->> 'channel', 'none')));
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reviewed recovery for a lost authenticator
-- ---------------------------------------------------------------------------
create or replace function api.recovery_open(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_target uuid := portal_private.try_uuid(p_payload ->> 'userId');
  v_old_factor uuid;
  v_case uuid;
  v_result jsonb;
begin
  perform portal_private.require_perm(v_ctx, 'identity.recover');
  v_existing := portal_private.idem_begin(v_ctx, 'recovery.open', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_target = v_ctx.user_id
     or not exists (select 1 from portal.memberships m
                    where m.company_id = v_ctx.company_id and m.user_id = v_target and m.state <> 'disabled') then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'recovery.open', v_target, null,
    portal_private.jsonb_digest(jsonb_build_object('userId', v_target)));

  -- Freeze first: access stops before anything else happens.
  update portal_private.user_security set
    frozen_at = now(), frozen_reason = 'recovery', frozen_by = v_ctx.user_id, updated_at = now()
  where user_id = v_target;
  perform portal_private.bump_security_epoch(v_target, 'recovery');

  select fb.factor_id into v_old_factor
  from portal_private.factor_bindings fb where fb.user_id = v_target and fb.state = 'approved';
  update portal_private.factor_bindings set state = 'revoked', revoked_at = now(), revoked_reason = 'recovery'
  where user_id = v_target and state in ('approved', 'pending_review');

  insert into portal_private.recovery_cases (user_id, company_id, opened_by, old_factor_id)
  values (v_target, v_ctx.company_id, v_ctx.user_id, v_old_factor)
  returning id into v_case;

  perform portal_private.enqueue(v_ctx.company_id, 'notify:' || v_case::text, 'notify.security', 'recovery_opened',
    'recovery_opened:' || v_case::text,
    jsonb_build_object('template', 'recovery_opened', 'user_id', v_target), 2);
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'recovery.open', 'recovery_case',
    v_case, 'success', '{}'::jsonb);
  v_result := jsonb_build_object('caseId', v_case, 'state', 'open', 'factorIdToRemove', v_old_factor);
  return portal_private.idem_finish(v_ctx, 'recovery.open', p_key, v_result);
end;
$$;

create or replace function api.recovery_verify(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'caseId');
  v_channel text := p_payload ->> 'channel';
  v_case portal_private.recovery_cases%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'identity.recover');
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'recovery.verify', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_channel not in ('phone_on_file', 'in_person', 'video_verified') then
    perform portal_private.fail(422, 'validation', 'channel');
  end if;
  select * into v_case from portal_private.recovery_cases
  where id = v_id and company_id = v_ctx.company_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_case.state <> 'open' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_case.user_id = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden');
  end if;
  update portal_private.recovery_cases set
    state = 'verified', verified_channel = v_channel, verified_by = v_ctx.user_id, verified_at = now()
  where id = v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, 'operator', 'recovery.verify', 'recovery_case',
    v_id, 'success', jsonb_build_object('channel', v_channel));
  return portal_private.idem_finish(v_ctx, 'recovery.verify', p_key, jsonb_build_object('caseId', v_id, 'state', 'verified'));
end;
$$;

create or replace function api.recovery_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  if not (portal_private.has_perm(v_ctx, 'identity.recover') or portal_private.has_perm(v_ctx, 'identity.review.any')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return jsonb_build_object('cases', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'caseId', rc.id, 'userId', rc.user_id, 'displayName', p.display_name, 'state', rc.state,
      'openedAt', rc.opened_at, 'openedByMe', rc.opened_by = v_ctx.user_id,
      'verifiedByMe', rc.verified_by = v_ctx.user_id) order by rc.opened_at desc), '[]'::jsonb)
    from portal_private.recovery_cases rc
    join portal_private.profiles p on p.user_id = rc.user_id
    where rc.company_id = v_ctx.company_id and rc.state in ('open', 'verified')));
end;
$$;

-- ---------------------------------------------------------------------------
-- Support grants: named, scoped, expiring, approved by a different operator
-- ---------------------------------------------------------------------------
create or replace function api.support_grant_request(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.grant.request');
  v_company uuid := portal_private.try_uuid(p_payload ->> 'companyId');
  v_perms text[];
  v_reason text := p_payload ->> 'reasonCode';
  v_reference text := nullif(btrim(coalesce(p_payload ->> 'reference', '')), '');
  v_hours integer;
  v_id uuid;
begin
  perform portal_private.require_fresh_step_up(v_ctx);
  if coalesce(p_payload ->> 'hours', '') !~ '^[0-9]{1,2}$' then
    perform portal_private.fail(422, 'validation', 'hours');
  end if;
  v_hours := (p_payload ->> 'hours')::integer;
  select array_agg(distinct x order by x) into v_perms from jsonb_array_elements_text(p_payload -> 'permissions') x;
  if v_perms is null or not (v_perms <@ portal_private.support_grantable_permissions()) then
    perform portal_private.fail(422, 'validation', 'permissions');
  end if;
  if v_hours not between 1 and 12 then
    perform portal_private.fail(422, 'validation', 'hours');
  end if;
  if v_reason not in ('stuck_request', 'reconcile_ticket', 'reconcile_stock', 'setup_assistance', 'incident_response') then
    perform portal_private.fail(422, 'validation', 'reasonCode');
  end if;
  if v_reference is not null and v_reference !~ '^[A-Za-z0-9 _.:#/-]{0,80}$' then
    perform portal_private.fail(422, 'validation', 'reference');
  end if;
  if not exists (select 1 from portal.companies c where c.id = v_company and c.state = 'active') then
    perform portal_private.fail(404, 'not_found');
  end if;
  insert into portal_private.support_grants
    (operator_user_id, company_id, permissions, reason_code, reference, requested_by, expires_at)
  values (v_ctx.user_id, v_company, v_perms, v_reason, v_reference, v_ctx.user_id,
          now() + make_interval(hours => v_hours))
  returning id into v_id;
  perform portal_private.audit_write(v_company, v_ctx.user_id, 'operator', 'support_grant.request', 'support_grant',
    v_id, 'success', jsonb_build_object('reason_code', v_reason, 'count', cardinality(v_perms)));
  return jsonb_build_object('grantId', v_id, 'state', 'requested');
end;
$$;

create or replace function api.support_grants_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.session_ctx();
begin
  if not (portal_private.rls_has_control('control.grant.request') or portal_private.rls_has_control('control.grant.review')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return jsonb_build_object('grants', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'grantId', g.id, 'companyId', g.company_id, 'companyName', c.display_name,
      'operator', p.display_name, 'mine', g.operator_user_id = v_ctx.user_id,
      'permissions', to_jsonb(g.permissions), 'reasonCode', g.reason_code, 'reference', g.reference,
      'state', case when g.state = 'approved' and g.expires_at <= now() then 'expired' else g.state end,
      'requestedAt', g.requested_at, 'expiresAt', g.expires_at) order by g.requested_at desc), '[]'::jsonb)
    from portal_private.support_grants g
    join portal.companies c on c.id = g.company_id
    join portal_private.profiles p on p.user_id = g.operator_user_id
    where g.requested_at > now() - interval '7 days'
      and (g.operator_user_id = v_ctx.user_id or portal_private.rls_has_control('control.grant.review'))));
end;
$$;

create or replace function api.support_grant_review(p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.grant.review');
  v_id uuid := portal_private.try_uuid(p_payload ->> 'grantId');
  v_decision text := p_payload ->> 'decision';
  v_grant portal_private.support_grants%rowtype;
begin
  if v_decision not in ('approve', 'reject', 'revoke') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  select * into v_grant from portal_private.support_grants where id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_decision = 'revoke' then
    if v_grant.state <> 'approved' then
      perform portal_private.fail(409, 'conflict', 'state_changed');
    end if;
    update portal_private.support_grants set state = 'revoked', revoked_by = v_ctx.user_id, revoked_at = now()
    where id = v_id;
    update portal_private.sessions set revoked_at = now(), revoke_reason = 'grant_revoked'
    where support_grant_id = v_id and revoked_at is null;
  else
    if v_grant.state <> 'requested' or v_grant.expires_at <= now() then
      perform portal_private.fail(409, 'conflict', 'state_changed');
    end if;
    if v_grant.operator_user_id = v_ctx.user_id or v_grant.requested_by = v_ctx.user_id then
      perform portal_private.fail(403, 'forbidden', 'independent_review_required');
    end if;
    perform portal_private.consume_proof(v_ctx, p_proof, 'support_grant.review', v_id, null,
      portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));
    update portal_private.support_grants set
      state = case when v_decision = 'approve' then 'approved' else 'rejected' end,
      approved_by = v_ctx.user_id, approved_at = now()
    where id = v_id;
  end if;
  perform portal_private.audit_write(v_grant.company_id, v_ctx.user_id, 'operator', 'support_grant.review',
    'support_grant', v_id, 'success', jsonb_build_object('decision', v_decision));
  return jsonb_build_object('grantId', v_id, 'decision', v_decision);
end;
$$;

-- ---------------------------------------------------------------------------
-- IC workspace: companies
-- ---------------------------------------------------------------------------
create or replace function api.admin_companies(p_search text, p_limit integer, p_offset integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.company.read');
  v_limit integer := portal_private.page_limit(p_limit);
  v_offset integer := least(greatest(coalesce(p_offset, 0), 0), 100000);
  v_search text := nullif(left(btrim(coalesce(p_search, '')), 80), '');
  v_rows jsonb;
  v_total integer;
begin
  select count(*) into v_total
  from portal.companies c
  where v_search is null or c.display_name ilike '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  select coalesce(jsonb_agg(x.j), '[]'::jsonb) into v_rows
  from (
    select jsonb_build_object(
      'id', c.id, 'name', c.display_name, 'state', c.state, 'timeZone', c.timezone,
      'deliveryPaused', c.delivery_paused, 'ticketMode', c.ticket_mode, 'createdAt', c.created_at) as j
    from portal.companies c
    where v_search is null or c.display_name ilike '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%'
    order by c.display_name
    limit v_limit offset v_offset) x;
  return jsonb_build_object('companies', v_rows, 'total', v_total, 'limit', v_limit, 'offset', v_offset);
end;
$$;

-- Adding company 101 is this one insert plus configuration: no schema change.
create or replace function api.admin_company_create(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.company.register');
  v_name text := btrim(coalesce(p_payload ->> 'displayName', ''));
  v_tz text := coalesce(nullif(p_payload ->> 'timeZone', ''), 'Australia/Sydney');
  v_prefix text := upper(coalesce(nullif(p_payload ->> 'referencePrefix', ''), 'ICT'));
  v_id uuid;
begin
  perform portal_private.require_fresh_step_up(v_ctx);
  if length(v_name) not between 2 and 120 then
    perform portal_private.fail(422, 'validation', 'displayName');
  end if;
  if not portal_private.is_valid_timezone(v_tz) then
    perform portal_private.fail(422, 'validation', 'timeZone');
  end if;
  if v_prefix !~ '^[A-Z]{2,6}$' then
    perform portal_private.fail(422, 'validation', 'referencePrefix');
  end if;
  if exists (select 1 from portal.companies c where lower(c.display_name) = lower(v_name) and c.state <> 'exited') then
    perform portal_private.fail(409, 'conflict', 'company_exists');
  end if;
  insert into portal.companies (display_name, timezone, reference_prefix, created_by)
  values (v_name, v_tz, v_prefix, v_ctx.user_id)
  returning id into v_id;
  insert into portal.company_counters (company_id) values (v_id);
  perform portal_private.audit_write(v_id, v_ctx.user_id, 'operator', 'company.register', 'company', v_id,
    'success', '{}'::jsonb);
  return jsonb_build_object('id', v_id, 'name', v_name, 'state', 'setup');
end;
$$;

call portal_private.apply_function_security();
