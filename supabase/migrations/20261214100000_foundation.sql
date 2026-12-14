-- =============================================================================
-- 20261214100000_foundation.sql
-- Roles, schemas, default privileges and shared helpers.
--
-- Trust model (see docs/architecture.md):
--   * `api`            exposed through the Data API. Guarded functions only. EXECUTE for
--                      `authenticated`; nothing for `anon`.
--   * `portal`         tenant tables. Never exposed. No table privileges for API roles.
--   * `portal_private` identity, session and control state plus internal helpers.
--   * `gateway_api`    session-store operations for the web API's dedicated login role.
--   * `worker_api`     job operations for the background workers' dedicated login role.
--
-- Routine roles never own tables and never hold BYPASSRLS. Elevated work runs in
-- SECURITY DEFINER functions owned by narrowly permitted non-login roles with an empty
-- search_path, and row-level security binds those roles to the caller's live session.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
do $roles$
begin
  -- Owner of user-path functions in `api`. Subject to RLS on every tenant table.
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'portal_definer') then
    create role portal_definer nologin noinherit;
  end if;
  -- Owner of the gateway's session-store functions.
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'portal_session_definer') then
    create role portal_session_definer nologin noinherit;
  end if;
  -- Owner of the worker functions.
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'portal_job_definer') then
    create role portal_job_definer nologin noinherit;
  end if;
  -- The single, deliberately narrow exception to "no BYPASSRLS": Supabase Auth tables have
  -- RLS enabled with no policies and are owned by the Auth service, so no policy can be
  -- added for a reader. This role holds column-level SELECT on two Auth tables only, owns
  -- three tiny lookup functions, and has no privilege on any portal table.
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'portal_auth_reader') then
    create role portal_auth_reader nologin noinherit bypassrls;
  end if;
  -- Login roles. Created without a password: an operator sets one out of band
  -- (docs/operations/setup.md). They can only EXECUTE their own schema's functions.
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'portal_gateway') then
    create role portal_gateway login noinherit connection limit 30;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'portal_worker') then
    create role portal_worker login noinherit connection limit 10;
  end if;
end
$roles$;

-- The migration role must be able to hand function ownership to the definer roles and to
-- replace those functions in later migrations.
grant portal_definer, portal_session_definer, portal_job_definer, portal_auth_reader
  to postgres with set true, inherit true;

-- Bounded statement and lock times for every routine role.
alter role portal_gateway set statement_timeout = '5s';
alter role portal_gateway set lock_timeout = '3s';
alter role portal_gateway set idle_in_transaction_session_timeout = '10s';
alter role portal_worker set statement_timeout = '15s';
alter role portal_worker set lock_timeout = '5s';
alter role portal_worker set idle_in_transaction_session_timeout = '15s';
alter role authenticated set statement_timeout = '8s';
alter role authenticated set lock_timeout = '4s';
alter role anon set statement_timeout = '2s';

-- ---------------------------------------------------------------------------
-- Schemas
-- ---------------------------------------------------------------------------
create schema if not exists api;
create schema if not exists portal;
create schema if not exists portal_private;
create schema if not exists gateway_api;
create schema if not exists worker_api;

comment on schema api is 'Exposed allowlist of guarded functions. No tables.';
comment on schema portal is 'Tenant-owned tables. Never exposed. RLS forced.';
comment on schema portal_private is 'Identity, session and control state. Never exposed.';
comment on schema gateway_api is 'Session-store operations for role portal_gateway only.';
comment on schema worker_api is 'Job operations for role portal_worker only.';

revoke all on schema api, portal, portal_private, gateway_api, worker_api from public;
revoke all on schema api, portal, portal_private, gateway_api, worker_api from anon, authenticated, service_role;

grant usage on schema api to authenticated;
grant usage on schema gateway_api to portal_gateway;
grant usage on schema worker_api to portal_worker;
grant usage on schema api, portal, portal_private to portal_definer;
grant usage on schema gateway_api, portal, portal_private to portal_session_definer;
grant usage on schema worker_api, portal, portal_private to portal_job_definer;
grant usage on schema portal_private to portal_auth_reader;
grant usage on schema auth to portal_auth_reader;

-- Functions created by migrations are not executable by PUBLIC unless granted explicitly.
alter default privileges for role postgres revoke execute on functions from public;

-- The `public` schema is not exposed and holds nothing for the portal. Remove the platform's
-- blanket defaults so a table created there by mistake is not reachable.
revoke usage on schema public from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Errors. PostgREST turns SQLSTATE 'PTxxx' into HTTP status xxx; the gateway maps the
-- short machine code in MESSAGE to its own JSON error body. Codes never contain input.
-- ---------------------------------------------------------------------------
create or replace function portal_private.fail(p_status integer, p_code text, p_detail text default null)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_status not in (400, 401, 403, 404, 409, 422, 429, 503) then
    raise exception using errcode = 'PT500', message = 'internal';
  end if;
  raise exception using
    errcode = 'PT' || p_status::text,
    message = p_code,
    detail = coalesce(p_detail, '');
end;
$$;

-- ---------------------------------------------------------------------------
-- Verified request identity. The Data API verifies the end-user JWT and exposes its claims
-- in a transaction-local setting. Nothing here trusts a value supplied by the browser.
-- ---------------------------------------------------------------------------
create or replace function portal_private.claims()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;

create or replace function portal_private.try_uuid(p_text text)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_text is null or p_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return null;
  end if;
  return p_text::uuid;
end;
$$;

create or replace function portal_private.claim_uid()
returns uuid
language sql
stable
set search_path = ''
as $$
  select case
    when portal_private.claims() ->> 'role' = 'authenticated'
      then portal_private.try_uuid(portal_private.claims() ->> 'sub')
    else null
  end;
$$;

create or replace function portal_private.claim_session_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select portal_private.try_uuid(portal_private.claims() ->> 'session_id');
$$;

create or replace function portal_private.claim_aal()
returns text
language sql
stable
set search_path = ''
as $$
  select portal_private.claims() ->> 'aal';
$$;

-- ---------------------------------------------------------------------------
-- Small pure helpers
-- ---------------------------------------------------------------------------
create or replace function portal_private.normalise_email(p_email text)
returns text
language sql
immutable
set search_path = ''
as $$
  select lower(btrim(p_email));
$$;

create or replace function portal_private.is_valid_email(p_email text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_email is not null
     and length(p_email) between 6 and 254
     and p_email = lower(p_email)
     and p_email ~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
     and p_email !~ '[\r\n\t ]';
$$;

create or replace function portal_private.email_domain(p_email text)
returns text
language sql
immutable
set search_path = ''
as $$
  select split_part(p_email, '@', 2);
$$;

create or replace function portal_private.is_valid_timezone(p_tz text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from pg_catalog.pg_timezone_names where name = p_tz)
     and p_tz ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){1,2}$';
$$;

-- Canonical SHA-256 of a jsonb value. jsonb text output has normalised key order and spacing.
create or replace function portal_private.jsonb_digest(p_value jsonb)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select sha256(convert_to(coalesce(p_value, 'null'::jsonb)::text, 'UTF8'));
$$;

create or replace function portal_private.digest_text(p_value text)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select sha256(convert_to(coalesce(p_value, ''), 'UTF8'));
$$;

-- Bounded page size for every list endpoint.
create or replace function portal_private.page_limit(p_requested integer)
returns integer
language sql
immutable
set search_path = ''
as $$
  select least(greatest(coalesce(p_requested, 25), 1), 100);
$$;

-- updated_at / row_version maintenance for optimistic concurrency.
create or replace function portal_private.touch_row()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  new.row_version := old.row_version + 1;
  return new;
end;
$$;

-- Append-only guard for evidence tables.
create or replace function portal_private.deny_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception using errcode = 'PT409', message = 'immutable_record';
end;
$$;
