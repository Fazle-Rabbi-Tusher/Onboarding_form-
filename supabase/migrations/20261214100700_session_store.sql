-- =============================================================================
-- 20261214100700_session_store.sql
-- Session-store operations for the web API's dedicated login role (portal_gateway).
--
-- The role can do nothing but execute these functions. None of them accepts an actor id,
-- a role or an approval result as authority: every session is located by the SHA-256
-- digest of the opaque cookie handle, and a private session record is created or extended
-- only when the provider's own session table shows a matching live session at the
-- required assurance level for the approved factor.
-- =============================================================================

-- Function ownership and execution rights are applied in one audited place.
create or replace procedure portal_private.apply_function_security()
language plpgsql
set search_path = ''
as $proc$
declare
  r record;
begin
  execute 'grant create on schema api to portal_definer';
  execute 'grant create on schema gateway_api to portal_session_definer';
  execute 'grant create on schema worker_api to portal_job_definer';

  for r in
    select p.oid::regprocedure as sig, n.nspname as schema_name, p.prosecdef as secdef,
           coalesce(array_to_string(p.proconfig, ','), '') as config, p.prokind as kind
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('api', 'gateway_api', 'worker_api')
  loop
    if r.kind <> 'f' then
      raise exception 'only plain functions are allowed in %: %', r.schema_name, r.sig;
    end if;
    if not r.secdef or r.config not like '%search_path=""%' then
      raise exception 'entry point % must be SECURITY DEFINER with an empty search_path', r.sig;
    end if;
    execute format('revoke all on function %s from public, anon, authenticated, service_role', r.sig);
    if r.schema_name = 'api' then
      execute format('alter function %s owner to portal_definer', r.sig);
      execute format('grant execute on function %s to authenticated', r.sig);
    elsif r.schema_name = 'gateway_api' then
      execute format('alter function %s owner to portal_session_definer', r.sig);
      execute format('grant execute on function %s to portal_gateway', r.sig);
    else
      execute format('alter function %s owner to portal_job_definer', r.sig);
      execute format('grant execute on function %s to portal_worker', r.sig);
    end if;
  end loop;

  -- Internal helpers stay invoker functions and are executable only by the definer roles.
  -- The provider lookups keep their own narrower grants.
  for r in
    select p.oid::regprocedure as sig, p.proname as name, p.prokind as kind
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'portal_private'
  loop
    execute format('revoke all on %s %s from public, anon, authenticated, service_role',
      case when r.kind = 'p' then 'procedure' else 'function' end, r.sig);
    if r.kind = 'f' and r.name !~ '^provider_' and r.name !~ '^bootstrap_' then
      execute format('grant execute on function %s to portal_definer, portal_session_definer, portal_job_definer', r.sig);
    end if;
  end loop;

  execute 'revoke create on schema api from portal_definer';
  execute 'revoke create on schema gateway_api from portal_session_definer';
  execute 'revoke create on schema worker_api from portal_job_definer';
end;
$proc$;

-- ---------------------------------------------------------------------------
-- Policy constants
-- ---------------------------------------------------------------------------
create or replace function portal_private.session_idle_interval()
returns interval language sql immutable set search_path = '' as $$ select interval '15 minutes'; $$;

create or replace function portal_private.session_absolute_interval()
returns interval language sql immutable set search_path = '' as $$ select interval '8 hours'; $$;

create or replace function portal_private.preauth_interval()
returns interval language sql immutable set search_path = '' as $$ select interval '30 minutes'; $$;

create or replace function portal_private.challenge_interval()
returns interval language sql immutable set search_path = '' as $$ select interval '15 minutes'; $$;

-- ---------------------------------------------------------------------------
-- What a verified-email identity may do next. Decided only from stored state.
-- ---------------------------------------------------------------------------
create or replace function portal_private.identity_next(p_user_id uuid)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_profile portal_private.profiles%rowtype;
  v_frozen boolean;
  v_has_approved boolean;
  v_has_pending boolean;
  v_recovery_ready boolean;
begin
  select * into v_profile from portal_private.profiles where user_id = p_user_id;
  if not found or v_profile.disabled_at is not null then
    return 'no_access';
  end if;
  select (us.frozen_at is not null) into v_frozen
  from portal_private.user_security us where us.user_id = p_user_id;
  select exists (select 1 from portal_private.factor_bindings where user_id = p_user_id and state = 'approved'),
         exists (select 1 from portal_private.factor_bindings where user_id = p_user_id and state = 'pending_review')
    into v_has_approved, v_has_pending;
  select exists (select 1 from portal_private.recovery_cases where user_id = p_user_id and state = 'verified')
    into v_recovery_ready;

  if coalesce(v_frozen, false) then
    if v_has_pending then return 'pending_review'; end if;
    if v_recovery_ready and not v_has_approved then return 'enrol'; end if;
    return 'frozen';
  end if;
  if v_has_approved then return 'challenge'; end if;
  if v_has_pending then return 'pending_review'; end if;
  if exists (select 1 from portal.memberships m where m.user_id = p_user_id and m.state in ('pending_review', 'active'))
     or exists (select 1 from portal_private.operators o where o.user_id = p_user_id and o.state = 'active') then
    return 'enrol';
  end if;
  if exists (
    select 1 from portal.invitations i
    where i.email_norm = v_profile.email_norm and i.state = 'sent' and i.expires_at > now()) then
    return 'invite_required';
  end if;
  return 'no_access';
end;
$$;

-- ---------------------------------------------------------------------------
-- Persistent throttling. Keys are keyed hashes; nothing identifying is stored.
-- ---------------------------------------------------------------------------
create or replace function gateway_api.throttle_hit(
  p_scope text, p_key_hash bytea, p_window_seconds integer, p_limit integer, p_block_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_row portal_private.throttle_counters%rowtype;
begin
  if p_window_seconds not between 1 and 86400 or p_limit not between 1 and 100000
     or p_block_seconds not between 1 and 86400 or octet_length(p_key_hash) <> 32 then
    perform portal_private.fail(400, 'bad_request');
  end if;
  insert into portal_private.throttle_counters as t (scope, key_hash, window_start, hits)
  values (p_scope, p_key_hash, v_now, 1)
  on conflict (scope, key_hash) do update set
    hits = case when t.window_start <= v_now - make_interval(secs => p_window_seconds) then 1 else t.hits + 1 end,
    window_start = case when t.window_start <= v_now - make_interval(secs => p_window_seconds) then v_now else t.window_start end
  returning * into v_row;

  if v_row.blocked_until is not null and v_row.blocked_until > v_now then
    return jsonb_build_object('allowed', false,
      'retry_after', greatest(1, ceil(extract(epoch from v_row.blocked_until - v_now))::integer));
  end if;
  if v_row.hits > p_limit then
    update portal_private.throttle_counters
      set blocked_until = v_now + make_interval(secs => p_block_seconds)
      where scope = p_scope and key_hash = p_key_hash;
    return jsonb_build_object('allowed', false, 'retry_after', p_block_seconds);
  end if;
  return jsonb_build_object('allowed', true, 'retry_after', 0);
end;
$$;

create or replace function gateway_api.throttle_peek(p_scope text, p_key_hash bytea)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select jsonb_build_object(
      'allowed', t.blocked_until is null or t.blocked_until <= now(),
      'retry_after', case when t.blocked_until > now()
        then greatest(1, ceil(extract(epoch from t.blocked_until - now()))::integer) else 0 end)
    from portal_private.throttle_counters t
    where t.scope = p_scope and t.key_hash = p_key_hash),
    jsonb_build_object('allowed', true, 'retry_after', 0));
$$;

-- ---------------------------------------------------------------------------
-- Audit entry from the web API. Committed on its own connection, so denials survive the
-- rollback of the user transaction that produced them.
-- ---------------------------------------------------------------------------
create or replace function gateway_api.audit_event(
  p_handle_digest bytea,
  p_action text,
  p_result text,
  p_detail jsonb,
  p_correlation_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
begin
  if p_handle_digest is not null then
    select * into v_session from portal_private.sessions where handle_digest = p_handle_digest;
  end if;
  perform portal_private.audit_write(
    v_session.active_company_id,
    v_session.user_id,
    case when v_session.user_id is null then 'anonymous' else 'user' end,
    p_action, 'session', v_session.id, p_result, p_detail, p_correlation_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Email code challenge
-- ---------------------------------------------------------------------------
-- Creates (or re-uses, for a resend) the pre-authentication challenge. The response is the
-- same shape whether or not the address is known; `send` only tells the web API whether to
-- ask the provider for a code. Resending never clears accumulated failures.
create or replace function gateway_api.challenge_begin(
  p_handle_digest bytea, p_email text, p_client_label text, p_source_hash bytea)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := portal_private.normalise_email(p_email);
  v_valid boolean;
  v_existing portal_private.sessions%rowtype;
  v_session_id uuid;
  v_send boolean := true;
  v_provider_user uuid;
  v_eligible boolean := false;
begin
  if octet_length(p_handle_digest) <> 32 then
    perform portal_private.fail(400, 'bad_request');
  end if;
  v_valid := portal_private.is_valid_email(v_email);
  if not v_valid then
    v_email := null;
  end if;

  select * into v_existing from portal_private.sessions where handle_digest = p_handle_digest for update;
  if found then
    if v_existing.stage <> 'challenge' or v_existing.revoked_at is not null
       or v_existing.absolute_expires_at <= now()
       or v_existing.email_norm is distinct from v_email then
      perform portal_private.fail(409, 'conflict');
    end if;
    v_session_id := v_existing.id;
    if v_existing.otp_sent_at > now() - interval '60 seconds' or v_existing.otp_send_count >= 5 then
      v_send := false;
    else
      update portal_private.sessions
        set otp_sent_at = now(), otp_send_count = otp_send_count + 1, last_seen_at = now()
        where id = v_existing.id;
    end if;
  else
    insert into portal_private.sessions
      (handle_digest, stage, email_norm, idle_expires_at, absolute_expires_at, otp_sent_at,
       otp_send_count, client_label, source_hash)
    values
      (p_handle_digest, 'challenge', v_email, now() + portal_private.challenge_interval(),
       now() + portal_private.challenge_interval(), now(), 1, p_client_label, p_source_hash)
    returning id into v_session_id;
  end if;

  if v_valid then
    v_provider_user := portal_private.provider_user_id_by_email(v_email);
    if v_provider_user is not null then
      v_eligible := exists (
        select 1 from portal_private.profiles p
        where p.user_id = v_provider_user and p.email_norm = v_email and p.disabled_at is null);
    end if;
  end if;

  return jsonb_build_object('session_id', v_session_id, 'send', v_send and v_eligible);
end;
$$;

create or replace function gateway_api.challenge_state(p_handle_digest bytea)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'session_id', s.id,
    'email', s.email_norm,
    'locked', s.otp_failures >= 5)
  from portal_private.sessions s
  where s.handle_digest = p_handle_digest
    and s.stage = 'challenge'
    and s.revoked_at is null
    and s.absolute_expires_at > now();
$$;

create or replace function gateway_api.challenge_failed(p_handle_digest bytea, p_correlation_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  update portal_private.sessions
    set otp_failures = otp_failures + 1
    where handle_digest = p_handle_digest and stage = 'challenge' and revoked_at is null
    returning id into v_id;
  perform portal_private.audit_write(null, null, 'anonymous', 'auth.email_code', 'session', v_id, 'failed',
    '{}'::jsonb, p_correlation_id);
end;
$$;

-- Email code verified by the provider. Binds the challenge to the verified provider user
-- and session, rotates the handle and reports the next permitted step.
create or replace function gateway_api.session_promote(
  p_old_digest bytea,
  p_new_digest bytea,
  p_provider_user_id uuid,
  p_provider_session_id uuid,
  p_token_ciphertext bytea,
  p_token_key_version text,
  p_access_expires_at timestamptz,
  p_correlation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_ps record;
  v_pu record;
  v_next text;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_old_digest for update;
  if not found or v_session.stage <> 'challenge' or v_session.revoked_at is not null
     or v_session.absolute_expires_at <= now() or v_session.otp_failures >= 5 then
    perform portal_private.fail(401, 'unauthenticated');
  end if;

  select * into v_ps from portal_private.provider_session(p_provider_session_id);
  select * into v_pu from portal_private.provider_user(p_provider_user_id);
  if v_ps.user_id is null or v_ps.user_id <> p_provider_user_id or not v_ps.live
     or v_pu.email is null or not v_pu.usable or v_pu.email <> v_session.email_norm then
    update portal_private.sessions set revoked_at = now(), revoke_reason = 'provider_mismatch' where id = v_session.id;
    return jsonb_build_object('next', 'no_access');
  end if;

  v_next := portal_private.identity_next(p_provider_user_id);
  if v_next = 'no_access' then
    update portal_private.sessions set revoked_at = now(), revoke_reason = 'no_access' where id = v_session.id;
    perform portal_private.audit_write(null, null, 'anonymous', 'auth.email_code', 'session', v_session.id,
      'denied', jsonb_build_object('code', 'no_access'), p_correlation_id);
    return jsonb_build_object('next', 'no_access');
  end if;

  update portal_private.sessions set
    handle_digest = p_new_digest,
    stage = 'email_verified',
    user_id = p_provider_user_id,
    provider_user_id = p_provider_user_id,
    provider_session_id = p_provider_session_id,
    token_ciphertext = p_token_ciphertext,
    token_key_version = p_token_key_version,
    access_expires_at = p_access_expires_at,
    otp_failures = 0,
    last_seen_at = now(),
    idle_expires_at = now() + portal_private.session_idle_interval(),
    absolute_expires_at = now() + portal_private.preauth_interval()
  where id = v_session.id;

  perform portal_private.audit_write(null, p_provider_user_id, 'user', 'auth.email_code', 'session', v_session.id,
    'success', jsonb_build_object('stage', 'email_verified'), p_correlation_id);
  return jsonb_build_object('next', v_next, 'session_id', v_session.id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Session load on every request
-- ---------------------------------------------------------------------------
create or replace function gateway_api.session_load(p_handle_digest bytea, p_touch boolean)
returns table (
  session_id uuid,
  stage text,
  user_id uuid,
  email text,
  provider_session_id uuid,
  token_ciphertext bytea,
  token_key_version text,
  access_expires_at timestamptz,
  refresh_fence bigint,
  refresh_lease_until timestamptz,
  active_company_id uuid,
  context_kind text,
  context_version integer,
  step_up_at timestamptz,
  pending_factor_id uuid,
  approved_factor_id uuid,
  idle_expires_at timestamptz,
  absolute_expires_at timestamptz,
  next_step text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_reason text;
  v_epoch integer;
  v_frozen boolean;
  v_approved uuid;
begin
  if octet_length(p_handle_digest) <> 32 then
    return;
  end if;
  select * into v_session from portal_private.sessions s where s.handle_digest = p_handle_digest for update;
  if not found or v_session.revoked_at is not null then
    return;
  end if;

  if v_session.idle_expires_at <= now() then
    v_reason := 'idle_timeout';
  elsif v_session.absolute_expires_at <= now() then
    v_reason := 'absolute_timeout';
  end if;

  if v_reason is null and v_session.user_id is not null then
    select us.security_epoch, us.frozen_at is not null into v_epoch, v_frozen
    from portal_private.user_security us where us.user_id = v_session.user_id;
    select fb.factor_id into v_approved
    from portal_private.factor_bindings fb
    where fb.user_id = v_session.user_id and fb.state = 'approved';
    if exists (select 1 from portal_private.profiles p where p.user_id = v_session.user_id and p.disabled_at is not null) then
      v_reason := 'profile_disabled';
    elsif v_session.stage = 'active' then
      if v_epoch is distinct from v_session.security_epoch then
        v_reason := 'security_change';
      elsif coalesce(v_frozen, false) then
        v_reason := 'access_frozen';
      elsif v_approved is distinct from v_session.factor_id then
        v_reason := 'binding_invalid';
      end if;
    end if;
  end if;

  if v_reason is not null then
    update portal_private.sessions s set revoked_at = now(), revoke_reason = v_reason where s.id = v_session.id;
    return;
  end if;

  if p_touch then
    update portal_private.sessions s set
      last_seen_at = now(),
      idle_expires_at = least(now() + portal_private.session_idle_interval(), s.absolute_expires_at)
    where s.id = v_session.id
    returning s.idle_expires_at into v_session.idle_expires_at;
  end if;

  return query select
    v_session.id, v_session.stage, v_session.user_id, v_session.email_norm,
    v_session.provider_session_id, v_session.token_ciphertext, v_session.token_key_version,
    v_session.access_expires_at, v_session.refresh_fence, v_session.refresh_lease_until,
    v_session.active_company_id, v_session.context_kind, v_session.context_version,
    v_session.step_up_at, v_session.pending_factor_id, v_approved,
    v_session.idle_expires_at, v_session.absolute_expires_at,
    case
      when v_session.stage = 'active' then 'active'
      when v_session.stage = 'email_verified' then portal_private.identity_next(v_session.user_id)
      else 'code'
    end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Provider token refresh under a per-session lease with a fencing counter
-- ---------------------------------------------------------------------------
create or replace function gateway_api.session_refresh_begin(p_handle_digest bytea, p_lease_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fence bigint;
begin
  update portal_private.sessions s set
    refresh_lease_until = now() + make_interval(secs => least(greatest(p_lease_seconds, 2), 30)),
    refresh_fence = s.refresh_fence + 1
  where s.handle_digest = p_handle_digest
    and s.revoked_at is null
    and s.stage in ('email_verified', 'active')
    and (s.refresh_lease_until is null or s.refresh_lease_until <= now())
  returning s.refresh_fence into v_fence;
  return jsonb_build_object('granted', v_fence is not null, 'fence', v_fence);
end;
$$;

create or replace function gateway_api.session_refresh_commit(
  p_handle_digest bytea,
  p_fence bigint,
  p_provider_session_id uuid,
  p_token_ciphertext bytea,
  p_token_key_version text,
  p_access_expires_at timestamptz)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_ps record;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_handle_digest for update;
  if not found or v_session.revoked_at is not null or v_session.refresh_fence <> p_fence
     or v_session.provider_session_id is distinct from p_provider_session_id then
    return false;
  end if;
  select * into v_ps from portal_private.provider_session(p_provider_session_id);
  if v_ps.user_id is null or v_ps.user_id <> v_session.user_id or not v_ps.live
     or (v_session.stage = 'active' and (v_ps.aal <> 'aal2' or v_ps.factor_id is distinct from v_session.factor_id)) then
    update portal_private.sessions set revoked_at = now(), revoke_reason = 'provider_mismatch' where id = v_session.id;
    return false;
  end if;
  update portal_private.sessions set
    token_ciphertext = p_token_ciphertext,
    token_key_version = p_token_key_version,
    access_expires_at = p_access_expires_at,
    refresh_lease_until = null
  where id = v_session.id;
  return true;
end;
$$;

create or replace function gateway_api.session_refresh_abort(p_handle_digest bytea, p_fence bigint, p_revoke boolean)
returns void
language sql
security definer
set search_path = ''
as $$
  update portal_private.sessions s set
    refresh_lease_until = null,
    revoked_at = case when p_revoke then now() else s.revoked_at end,
    revoke_reason = case when p_revoke then 'provider_session_ended' else s.revoke_reason end
  where s.handle_digest = p_handle_digest and s.refresh_fence = p_fence;
$$;

-- ---------------------------------------------------------------------------
-- Authenticator enrolment (first factor or reviewed recovery only)
-- ---------------------------------------------------------------------------
create or replace function gateway_api.enrol_begin(p_handle_digest bytea)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_handle_digest for update;
  if not found or v_session.stage <> 'email_verified' or v_session.revoked_at is not null
     or v_session.absolute_expires_at <= now() or v_session.idle_expires_at <= now()
     or portal_private.identity_next(v_session.user_id) <> 'enrol' then
    return jsonb_build_object('allowed', false);
  end if;
  return jsonb_build_object('allowed', true, 'stale_factor_id', v_session.pending_factor_id);
end;
$$;

create or replace function gateway_api.enrol_set_pending(p_handle_digest bytea, p_factor_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_factor record;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_handle_digest for update;
  if not found or v_session.stage <> 'email_verified' or v_session.revoked_at is not null
     or portal_private.identity_next(v_session.user_id) <> 'enrol' then
    return false;
  end if;
  select * into v_factor from portal_private.provider_factor(p_factor_id);
  if v_factor.user_id is null or v_factor.user_id <> v_session.user_id or v_factor.factor_type <> 'totp' then
    return false;
  end if;
  update portal_private.sessions set pending_factor_id = p_factor_id, last_seen_at = now() where id = v_session.id;
  return true;
end;
$$;

-- The new factor has been verified with the provider. It is recorded as pending: it
-- activates nothing until an independent reviewer approves the binding.
create or replace function gateway_api.binding_register(
  p_handle_digest bytea,
  p_token_ciphertext bytea,
  p_token_key_version text,
  p_access_expires_at timestamptz,
  p_correlation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_factor record;
  v_ps record;
  v_company uuid;
  v_recovery uuid;
  v_recovery_company uuid;
  v_binding uuid;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_handle_digest for update;
  if not found or v_session.stage <> 'email_verified' or v_session.revoked_at is not null
     or v_session.pending_factor_id is null
     or portal_private.identity_next(v_session.user_id) <> 'enrol' then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_factor from portal_private.provider_factor(v_session.pending_factor_id);
  select * into v_ps from portal_private.provider_session(v_session.provider_session_id);
  if v_factor.user_id is distinct from v_session.user_id or v_factor.status <> 'verified'
     or v_factor.factor_type <> 'totp'
     or v_ps.user_id is distinct from v_session.user_id or not v_ps.live
     or v_ps.aal <> 'aal2' or v_ps.factor_id is distinct from v_session.pending_factor_id then
    perform portal_private.fail(403, 'forbidden');
  end if;

  select m.company_id into v_company
  from portal.memberships m
  where m.user_id = v_session.user_id and m.state = 'pending_review'
  order by m.created_at
  limit 1;
  -- Kept in its own variables: a SELECT INTO that finds no recovery case sets its targets to
  -- null, which must not discard the company found from the pending membership above.
  select rc.id, rc.company_id into v_recovery, v_recovery_company
  from portal_private.recovery_cases rc
  where rc.user_id = v_session.user_id and rc.state = 'verified';
  v_company := coalesce(v_company, v_recovery_company);

  insert into portal_private.factor_bindings (user_id, factor_id, state, company_id, recovery_case_id)
  values (v_session.user_id, v_session.pending_factor_id, 'pending_review', v_company, v_recovery)
  returning id into v_binding;

  update portal_private.sessions set
    pending_factor_id = null,
    token_ciphertext = p_token_ciphertext,
    token_key_version = p_token_key_version,
    access_expires_at = p_access_expires_at,
    last_seen_at = now()
  where id = v_session.id;

  perform portal_private.audit_write(v_company, v_session.user_id, 'user', 'auth.factor_enrol', 'factor_binding',
    v_binding, 'success', jsonb_build_object('state', 'pending_review'), p_correlation_id);

  if v_company is not null then
    -- A plain insert: the session-store role is insert-only on the outbox, and an ON CONFLICT
    -- arbiter would need SELECT on it. The key carries the binding id created just above, so
    -- it cannot collide.
    insert into portal.outbox_events (company_id, stream, kind, action, dedupe_key, payload)
    values (v_company, 'notify:' || v_binding::text, 'notify.email', 'identity_review_pending',
            'identity_review:' || v_binding::text,
            jsonb_build_object('template', 'identity_review_pending', 'audience', 'identity_reviewers',
                               'binding_id', v_binding));
  end if;
  return jsonb_build_object('next', 'pending_review', 'binding_id', v_binding);
end;
$$;

-- The factor a later sign-in or step-up must verify. Never a browser-supplied id.
create or replace function gateway_api.approved_factor(p_handle_digest bytea)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select fb.factor_id
  from portal_private.sessions s
  join portal_private.factor_bindings fb on fb.user_id = s.user_id and fb.state = 'approved'
  join portal_private.user_security us on us.user_id = s.user_id
  where s.handle_digest = p_handle_digest
    and s.revoked_at is null
    and s.stage in ('email_verified', 'active')
    and s.idle_expires_at > now()
    and s.absolute_expires_at > now()
    and us.frozen_at is null;
$$;

-- ---------------------------------------------------------------------------
-- Activation: only for the approved factor, proven by the provider's own session row.
-- ---------------------------------------------------------------------------
create or replace function gateway_api.session_activate(
  p_old_digest bytea,
  p_new_digest bytea,
  p_token_ciphertext bytea,
  p_token_key_version text,
  p_access_expires_at timestamptz,
  p_correlation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_factor uuid;
  v_ps record;
  v_epoch integer;
  v_frozen boolean;
  v_company uuid;
  v_member_count integer;
  v_is_operator boolean;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_old_digest for update;
  if not found or v_session.stage <> 'email_verified' or v_session.revoked_at is not null
     or v_session.idle_expires_at <= now() or v_session.absolute_expires_at <= now() then
    perform portal_private.fail(401, 'unauthenticated');
  end if;

  select fb.factor_id into v_factor
  from portal_private.factor_bindings fb
  where fb.user_id = v_session.user_id and fb.state = 'approved';
  select us.security_epoch, us.frozen_at is not null into v_epoch, v_frozen
  from portal_private.user_security us where us.user_id = v_session.user_id;
  select * into v_ps from portal_private.provider_session(v_session.provider_session_id);

  if v_factor is null or v_epoch is null or coalesce(v_frozen, true)
     or exists (select 1 from portal_private.profiles p where p.user_id = v_session.user_id and p.disabled_at is not null)
     or v_ps.user_id is distinct from v_session.user_id or not v_ps.live
     or v_ps.aal <> 'aal2' or v_ps.factor_id is distinct from v_factor then
    perform portal_private.audit_write(null, v_session.user_id, 'user', 'auth.sign_in', 'session', v_session.id,
      'denied', jsonb_build_object('code', 'factor_not_approved'), p_correlation_id);
    perform portal_private.fail(403, 'forbidden');
  end if;

  -- With exactly one permitted company and no operator role, open it directly.
  select count(*), min(m.company_id::text)::uuid into v_member_count, v_company
  from portal.memberships m
  join portal.companies c on c.id = m.company_id and c.state = 'active'
  where m.user_id = v_session.user_id and m.state = 'active';
  v_is_operator := exists (
    select 1 from portal_private.operators o where o.user_id = v_session.user_id and o.state = 'active');
  if v_member_count <> 1 or v_is_operator then
    v_company := null;
  end if;

  update portal_private.sessions set
    handle_digest = p_new_digest,
    stage = 'active',
    factor_id = v_factor,
    pending_factor_id = null,
    security_epoch = v_epoch,
    signed_in_at = now(),
    step_up_at = now(),
    token_ciphertext = p_token_ciphertext,
    token_key_version = p_token_key_version,
    access_expires_at = p_access_expires_at,
    active_company_id = v_company,
    context_kind = case when v_company is null then null else 'member' end,
    context_version = 1,
    last_seen_at = now(),
    idle_expires_at = now() + portal_private.session_idle_interval(),
    absolute_expires_at = now() + portal_private.session_absolute_interval()
  where id = v_session.id;

  perform portal_private.audit_write(v_company, v_session.user_id, 'user', 'auth.sign_in', 'session', v_session.id,
    'success', jsonb_build_object('stage', 'active'), p_correlation_id);
  return jsonb_build_object('company_id', v_company, 'context_version', 1, 'session_id', v_session.id);
end;
$$;

-- Fresh authenticator check on a live session. Rotates the handle.
create or replace function gateway_api.session_step_up(
  p_old_digest bytea,
  p_new_digest bytea,
  p_token_ciphertext bytea,
  p_token_key_version text,
  p_access_expires_at timestamptz,
  p_correlation_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_ps record;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_old_digest for update;
  if not found or v_session.stage <> 'active' or v_session.revoked_at is not null
     or v_session.idle_expires_at <= now() or v_session.absolute_expires_at <= now() then
    return false;
  end if;
  select * into v_ps from portal_private.provider_session(v_session.provider_session_id);
  if v_ps.user_id is distinct from v_session.user_id or not v_ps.live
     or v_ps.aal <> 'aal2' or v_ps.factor_id is distinct from v_session.factor_id
     or not exists (
       select 1 from portal_private.factor_bindings fb
       where fb.user_id = v_session.user_id and fb.factor_id = v_session.factor_id and fb.state = 'approved') then
    return false;
  end if;
  update portal_private.sessions set
    handle_digest = p_new_digest,
    step_up_at = now(),
    token_ciphertext = p_token_ciphertext,
    token_key_version = p_token_key_version,
    access_expires_at = p_access_expires_at,
    last_seen_at = now(),
    idle_expires_at = least(now() + portal_private.session_idle_interval(), absolute_expires_at)
  where id = v_session.id;
  perform portal_private.audit_write(v_session.active_company_id, v_session.user_id, 'user', 'auth.step_up',
    'session', v_session.id, 'success', '{}'::jsonb, p_correlation_id);
  return true;
end;
$$;

create or replace function gateway_api.totp_failed(p_handle_digest bytea, p_correlation_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_handle_digest;
  perform portal_private.audit_write(v_session.active_company_id, v_session.user_id,
    case when v_session.user_id is null then 'anonymous' else 'user' end,
    'auth.totp', 'session', v_session.id, 'failed', '{}'::jsonb, p_correlation_id);
end;
$$;

-- Short-lived, single-use proof for one exact critical write.
create or replace function gateway_api.proof_issue(
  p_handle_digest bytea,
  p_proof_digest bytea,
  p_action text,
  p_object_id uuid,
  p_revision integer,
  p_content jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_expires timestamptz := now() + interval '2 minutes';
begin
  select * into v_session from portal_private.sessions where handle_digest = p_handle_digest for update;
  if not found or v_session.stage <> 'active' or v_session.revoked_at is not null
     or v_session.idle_expires_at <= now() or v_session.absolute_expires_at <= now()
     or v_session.step_up_at is null or v_session.step_up_at < now() - interval '5 minutes' then
    perform portal_private.fail(403, 'step_up_required');
  end if;
  insert into portal_private.action_proofs
    (token_digest, session_id, user_id, company_id, action, object_id, object_revision, content_digest, expires_at)
  values
    (p_proof_digest, v_session.id, v_session.user_id, v_session.active_company_id, p_action,
     p_object_id, p_revision, portal_private.jsonb_digest(coalesce(p_content, '{}'::jsonb)), v_expires);
  return jsonb_build_object('expires_at', v_expires);
end;
$$;

-- ---------------------------------------------------------------------------
-- Atomic context switch: authorise, set the company, bump the version, rotate the handle.
-- ---------------------------------------------------------------------------
create or replace function gateway_api.context_select(
  p_old_digest bytea,
  p_new_digest bytea,
  p_company_id uuid,
  p_kind text,
  p_correlation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_company portal.companies%rowtype;
  v_grant uuid;
  v_ok boolean := false;
  v_version integer;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_old_digest for update;
  if not found or v_session.stage <> 'active' or v_session.revoked_at is not null
     or v_session.idle_expires_at <= now() or v_session.absolute_expires_at <= now() then
    perform portal_private.fail(401, 'unauthenticated');
  end if;

  if p_company_id is null then
    v_ok := true;
  else
    select * into v_company from portal.companies where id = p_company_id;
    if found then
      if p_kind = 'member' then
        v_ok := v_company.state = 'active' and exists (
          select 1 from portal.memberships m
          where m.company_id = p_company_id and m.user_id = v_session.user_id and m.state = 'active');
      elsif p_kind = 'control' then
        v_ok := v_company.state in ('setup', 'active', 'suspended') and exists (
          select 1 from portal_private.operators o
          join portal_private.operator_permissions op on op.user_id = o.user_id
          where o.user_id = v_session.user_id and o.state = 'active'
            and op.permission = 'control.company.read');
      elsif p_kind = 'support' then
        select g.id into v_grant
        from portal_private.support_grants g
        join portal_private.operators o on o.user_id = g.operator_user_id and o.state = 'active'
        where g.operator_user_id = v_session.user_id and g.company_id = p_company_id
          and g.state = 'approved' and g.revoked_at is null and g.expires_at > now()
        order by g.expires_at desc
        limit 1;
        v_ok := v_company.state = 'active' and v_grant is not null;
      end if;
    end if;
  end if;

  if not v_ok then
    perform portal_private.audit_write(null, v_session.user_id, 'user', 'context.select', 'company', p_company_id,
      'denied', jsonb_build_object('context', coalesce(p_kind, 'none')), p_correlation_id);
    -- Unknown, suspended and unauthorised companies are indistinguishable.
    perform portal_private.fail(404, 'not_found');
  end if;

  update portal_private.sessions set
    handle_digest = p_new_digest,
    active_company_id = p_company_id,
    context_kind = case when p_company_id is null then null else p_kind end,
    support_grant_id = case when p_company_id is not null and p_kind = 'support' then v_grant else null end,
    context_version = context_version + 1,
    last_seen_at = now(),
    idle_expires_at = least(now() + portal_private.session_idle_interval(), absolute_expires_at)
  where id = v_session.id
  returning context_version into v_version;

  perform portal_private.audit_write(p_company_id, v_session.user_id,
    case when p_kind in ('control', 'support') then 'operator' else 'user' end,
    'context.select', 'company', p_company_id, 'success',
    jsonb_build_object('context', coalesce(p_kind, 'none')), p_correlation_id);
  return jsonb_build_object('company_id', p_company_id, 'context_kind',
    case when p_company_id is null then null else p_kind end, 'context_version', v_version);
end;
$$;

-- Local revocation always succeeds, whether or not the provider can be reached afterwards.
create or replace function gateway_api.session_revoke(p_handle_digest bytea, p_reason text, p_correlation_id uuid)
returns table (session_id uuid, token_ciphertext bytea, token_key_version text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
begin
  update portal_private.sessions s set revoked_at = now(), revoke_reason = p_reason
  where s.handle_digest = p_handle_digest and s.revoked_at is null
  returning s.* into v_session;
  if v_session.id is null then
    return;
  end if;
  perform portal_private.audit_write(v_session.active_company_id, v_session.user_id,
    case when v_session.user_id is null then 'anonymous' else 'user' end,
    'auth.sign_out', 'session', v_session.id, 'success',
    jsonb_build_object('reason_code', p_reason), p_correlation_id);
  return query select v_session.id, v_session.token_ciphertext, v_session.token_key_version;
end;
$$;

-- ---------------------------------------------------------------------------
-- Invitation redemption. Explicit POST only; binds to the verified provider identity and
-- the exact invited address, and rechecks the inviter's authority at redemption.
-- ---------------------------------------------------------------------------
create or replace function portal_private.inviter_still_authorised(p_invitation portal.invitations)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_invitation.inviter_context = 'member' then
    if p_invitation.roles <> array['requester'] then
      return false;
    end if;
    return exists (
      select 1
      from portal.memberships m
      join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
      where m.company_id = p_invitation.company_id and m.user_id = p_invitation.invited_by
        and m.state = 'active' and r.role = 'company_admin');
  end if;
  if not exists (
    select 1 from portal_private.operators o
    join portal_private.operator_permissions op on op.user_id = o.user_id
    where o.user_id = p_invitation.invited_by and o.state = 'active' and op.permission = 'control.role.grant') then
    return false;
  end if;
  if p_invitation.grant_reviewed_by is not null and not exists (
    select 1 from portal_private.operators o
    where o.user_id = p_invitation.grant_reviewed_by and o.state = 'active') then
    return false;
  end if;
  return true;
end;
$$;

create or replace function gateway_api.invitation_accept(
  p_old_digest bytea,
  p_new_digest bytea,
  p_token_digest bytea,
  p_correlation_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session portal_private.sessions%rowtype;
  v_profile portal_private.profiles%rowtype;
  v_inv portal.invitations%rowtype;
  v_has_binding boolean;
  v_role text;
  v_state text;
begin
  select * into v_session from portal_private.sessions where handle_digest = p_old_digest for update;
  if not found or v_session.stage not in ('email_verified', 'active') or v_session.revoked_at is not null
     or v_session.idle_expires_at <= now() or v_session.absolute_expires_at <= now() then
    perform portal_private.fail(401, 'unauthenticated');
  end if;
  select * into v_profile from portal_private.profiles where user_id = v_session.user_id;

  select * into v_inv from portal.invitations where token_digest = p_token_digest for update;
  if not found
     or v_inv.state <> 'sent'
     or v_inv.expires_at is null or v_inv.expires_at <= now()
     or v_profile.user_id is null
     or v_profile.disabled_at is not null
     or v_inv.email_norm <> v_profile.email_norm
     or v_inv.invited_by = v_session.user_id
     or not portal_private.inviter_still_authorised(v_inv)
     or not exists (select 1 from portal.companies c where c.id = v_inv.company_id and c.state in ('setup', 'active')) then
    perform portal_private.audit_write(null, v_session.user_id, 'user', 'invitation.accept', 'invitation', null,
      'denied', '{}'::jsonb, p_correlation_id);
    return jsonb_build_object('accepted', false, 'next', portal_private.identity_next(v_session.user_id));
  end if;

  v_has_binding := exists (
    select 1 from portal_private.factor_bindings fb where fb.user_id = v_session.user_id and fb.state = 'approved');
  -- An already-bound, fully signed-in identity joins at once; a new identity waits for the
  -- independent confirmation of its first authenticator binding.
  v_state := case when v_has_binding and v_session.stage = 'active' then 'active' else 'pending_review' end;

  update portal.invitations set
    state = 'accepted', accepted_by = v_session.user_id, accepted_at = now()
  where company_id = v_inv.company_id and id = v_inv.id;

  insert into portal.memberships (company_id, user_id, state, created_by, activated_at, activated_by)
  values (v_inv.company_id, v_session.user_id, v_state, v_inv.invited_by,
          case when v_state = 'active' then now() end,
          case when v_state = 'active' then coalesce(v_inv.grant_reviewed_by, v_inv.invited_by) end)
  on conflict (company_id, user_id) do update set
    state = case when portal.memberships.state = 'active' then 'active' else excluded.state end,
    disabled_at = null, disabled_by = null,
    activated_at = coalesce(portal.memberships.activated_at, excluded.activated_at),
    activated_by = coalesce(portal.memberships.activated_by, excluded.activated_by);

  foreach v_role in array v_inv.roles loop
    insert into portal.membership_roles (company_id, user_id, role, granted_by, reviewed_by)
    values (v_inv.company_id, v_session.user_id, v_role, v_inv.invited_by, v_inv.grant_reviewed_by)
    on conflict do nothing;
  end loop;

  update portal_private.sessions set handle_digest = p_new_digest, last_seen_at = now() where id = v_session.id;

  perform portal_private.audit_write(v_inv.company_id, v_session.user_id, 'user', 'invitation.accept', 'invitation',
    v_inv.id, 'success', jsonb_build_object('roles', to_jsonb(v_inv.roles), 'state', v_state), p_correlation_id);
  return jsonb_build_object('accepted', true, 'next', portal_private.identity_next(v_session.user_id),
    'rotated', true);
end;
$$;

call portal_private.apply_function_security();
