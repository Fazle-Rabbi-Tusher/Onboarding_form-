-- =============================================================================
-- 20261214100100_identity.sql
-- Private identity, session and control state. Nothing here is tenant data and nothing
-- here is reachable from the Data API: only the definer roles hold privileges.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Provider lookups. Column-level SELECT only; the TOTP secret column is never granted.
-- ---------------------------------------------------------------------------
grant select (id, user_id, aal, factor_id, not_after) on auth.sessions to portal_auth_reader;
grant select (id, user_id, status, factor_type) on auth.mfa_factors to portal_auth_reader;
grant select (id, email, banned_until, deleted_at, email_confirmed_at) on auth.users to portal_auth_reader;

create or replace function portal_private.provider_session(p_session_id uuid)
returns table (user_id uuid, aal text, factor_id uuid, live boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select s.user_id, s.aal::text, s.factor_id, (s.not_after is null or s.not_after > now())
  from auth.sessions s
  where s.id = p_session_id;
$$;

create or replace function portal_private.provider_factor(p_factor_id uuid)
returns table (user_id uuid, status text, factor_type text)
language sql
stable
security definer
set search_path = ''
as $$
  select f.user_id, f.status::text, f.factor_type::text
  from auth.mfa_factors f
  where f.id = p_factor_id;
$$;

create or replace function portal_private.provider_user(p_user_id uuid)
returns table (email text, usable boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select lower(u.email)::text,
         (u.deleted_at is null
          and (u.banned_until is null or u.banned_until < now())
          and u.email_confirmed_at is not null)
  from auth.users u
  where u.id = p_user_id;
$$;

create or replace function portal_private.provider_user_id_by_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.id
  from auth.users u
  where lower(u.email) = lower(p_email)
    and u.deleted_at is null
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- Profiles: the portal's view of a provider identity. Created only from a redeemed
-- invitation or the one-time operator bootstrap, never from an email suffix.
-- ---------------------------------------------------------------------------
create table portal_private.profiles (
  user_id uuid primary key references auth.users (id) on delete restrict,
  email_norm text not null unique
    check (portal_private.is_valid_email(email_norm)),
  display_name text not null check (length(btrim(display_name)) between 1 and 120),
  created_at timestamptz not null default now(),
  disabled_at timestamptz,
  disabled_reason text check (disabled_reason is null or disabled_reason ~ '^[a-z_]{2,40}$')
);

create table portal_private.user_security (
  user_id uuid primary key references portal_private.profiles (user_id) on delete restrict,
  security_epoch integer not null default 1 check (security_epoch >= 1),
  frozen_at timestamptz,
  frozen_reason text check (frozen_reason is null or frozen_reason ~ '^[a-z_]{2,40}$'),
  frozen_by uuid,
  updated_at timestamptz not null default now()
);

-- The approved authenticator binding. A provider `aal2` claim alone never activates a
-- portal session: the verified factor must be the one an independent reviewer approved.
create table portal_private.factor_bindings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references portal_private.profiles (user_id) on delete restrict,
  factor_id uuid not null unique,
  state text not null check (state in ('pending_review', 'approved', 'rejected', 'revoked')),
  company_id uuid,
  recovery_case_id uuid,
  requested_at timestamptz not null default now(),
  reviewed_by uuid references portal_private.profiles (user_id),
  reviewed_at timestamptz,
  review_channel text check (review_channel in
    ('phone_on_file', 'in_person', 'video_verified', 'bootstrap', 'recovery_review')),
  review_reference text check (review_reference is null or review_reference ~ '^[A-Za-z0-9 _.:#/-]{0,80}$'),
  revoked_at timestamptz,
  revoked_reason text check (revoked_reason is null or revoked_reason ~ '^[a-z_]{2,40}$'),
  constraint factor_binding_independent_review check (
    state <> 'approved'
    or (review_channel = 'bootstrap' and reviewed_by is null and reviewed_at is not null)
    or (reviewed_by is not null and reviewed_at is not null and reviewed_by <> user_id
        and review_channel is not null and review_channel <> 'bootstrap')
  )
);
create unique index factor_bindings_one_approved on portal_private.factor_bindings (user_id) where state = 'approved';
create unique index factor_bindings_one_pending on portal_private.factor_bindings (user_id) where state = 'pending_review';

-- IC operators (control plane). Holding this role gives no access to employee records.
create table portal_private.operators (
  user_id uuid primary key references portal_private.profiles (user_id) on delete restrict,
  state text not null default 'active' check (state in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  created_by uuid,
  reviewed_by uuid,
  constraint operator_no_self_grant check (created_by is null or created_by <> user_id),
  constraint operator_independent_review check (reviewed_by is null or (reviewed_by <> user_id and reviewed_by <> created_by))
);

create table portal_private.control_permissions (
  permission text primary key check (permission ~ '^control\.[a-z_.]{3,60}$'),
  description text not null
);

insert into portal_private.control_permissions (permission, description) values
  ('control.company.read', 'List and open client companies in the IC workspace'),
  ('control.company.register', 'Register a new client company'),
  ('control.company.configure', 'Change a client company''s settings, forms, branding and catalogue'),
  ('control.company.suspend', 'Propose suspension or reactivation of a client company'),
  ('control.company.review', 'Independently review suspension, reactivation and mapping changes'),
  ('control.domain.verify', 'Verify company email domains and authorised contacts'),
  ('control.mapping.propose', 'Propose helpdesk and inventory integration mappings'),
  ('control.role.grant', 'Propose privileged role grants and technician assignments'),
  ('control.role.review', 'Independently review privileged role grants'),
  ('control.identity.review', 'Confirm a first authenticator binding after independent verification'),
  ('control.identity.recover', 'Open and verify account recovery cases'),
  ('control.grant.request', 'Request a scoped, expiring support grant'),
  ('control.grant.review', 'Independently approve or revoke support grants'),
  ('control.jobs.manage', 'Inspect, retry and reconcile delivery jobs'),
  ('control.audit.read', 'Read redacted audit events across authorised companies'),
  ('control.operator.manage', 'Propose operator accounts and control permissions');

create table portal_private.operator_permissions (
  user_id uuid not null references portal_private.operators (user_id) on delete cascade,
  permission text not null references portal_private.control_permissions (permission),
  granted_by uuid,
  reviewed_by uuid,
  granted_at timestamptz not null default now(),
  primary key (user_id, permission),
  constraint operator_permission_no_self_grant check (granted_by is null or granted_by <> user_id),
  constraint operator_permission_independent_review check (reviewed_by is null or reviewed_by <> user_id)
);

-- Named, scoped, expiring support elevation into one client. Approved by a different person.
create table portal_private.support_grants (
  id uuid primary key default gen_random_uuid(),
  operator_user_id uuid not null references portal_private.operators (user_id) on delete restrict,
  company_id uuid not null,
  permissions text[] not null check (cardinality(permissions) between 1 and 12),
  reason_code text not null check (reason_code in
    ('stuck_request', 'reconcile_ticket', 'reconcile_stock', 'setup_assistance', 'incident_response')),
  reference text check (reference is null or reference ~ '^[A-Za-z0-9 _.:#/-]{0,80}$'),
  state text not null default 'requested'
    check (state in ('requested', 'approved', 'rejected', 'revoked', 'expired')),
  requested_by uuid not null,
  requested_at timestamptz not null default now(),
  approved_by uuid,
  approved_at timestamptz,
  expires_at timestamptz not null,
  revoked_by uuid,
  revoked_at timestamptz,
  constraint support_grant_bounded check (expires_at > requested_at and expires_at <= requested_at + interval '12 hours'),
  constraint support_grant_independent check (approved_by is null or (approved_by <> operator_user_id and approved_by <> requested_by))
);
create index support_grants_lookup on portal_private.support_grants (operator_user_id, company_id, state);

-- Reviewed account recovery for a lost authenticator. Mailbox control alone never resets.
create table portal_private.recovery_cases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references portal_private.profiles (user_id) on delete restrict,
  company_id uuid,
  state text not null default 'open' check (state in ('open', 'verified', 'completed', 'rejected', 'cancelled')),
  opened_by uuid not null,
  opened_at timestamptz not null default now(),
  verified_channel text check (verified_channel in ('phone_on_file', 'in_person', 'video_verified')),
  verified_by uuid,
  verified_at timestamptz,
  reviewer uuid,
  completed_at timestamptz,
  old_factor_id uuid,
  constraint recovery_not_self_opened check (opened_by <> user_id),
  constraint recovery_not_self_verified check (verified_by is null or verified_by <> user_id),
  constraint recovery_independent_reviewer check (
    reviewer is null or (reviewer <> user_id and reviewer <> opened_by and reviewer <> coalesce(verified_by, opened_by)))
);
create unique index recovery_one_open on portal_private.recovery_cases (user_id) where state in ('open', 'verified');

alter table portal_private.factor_bindings
  add constraint factor_bindings_recovery_fk foreign key (recovery_case_id)
  references portal_private.recovery_cases (id);

-- ---------------------------------------------------------------------------
-- Server-side portal sessions. The browser holds only an opaque random handle; this table
-- stores its SHA-256 digest. Provider tokens are AES-256-GCM ciphertext under a versioned
-- key that exists only in the web API's environment.
-- ---------------------------------------------------------------------------
create table portal_private.sessions (
  id uuid primary key default gen_random_uuid(),
  handle_digest bytea not null unique check (octet_length(handle_digest) = 32),
  stage text not null check (stage in ('challenge', 'email_verified', 'active')),
  email_norm text check (email_norm is null or length(email_norm) <= 254),
  user_id uuid references portal_private.profiles (user_id) on delete restrict,
  provider_user_id uuid,
  provider_session_id uuid,
  factor_id uuid,
  pending_factor_id uuid,
  security_epoch integer,
  active_company_id uuid,
  context_kind text check (context_kind in ('member', 'control', 'support')),
  context_version integer not null default 0,
  support_grant_id uuid references portal_private.support_grants (id),
  token_ciphertext bytea check (token_ciphertext is null or octet_length(token_ciphertext) <= 16384),
  token_key_version text check (token_key_version is null or token_key_version ~ '^[a-z0-9]{1,16}$'),
  access_expires_at timestamptz,
  refresh_lease_until timestamptz,
  refresh_fence bigint not null default 0,
  otp_failures integer not null default 0,
  otp_sent_at timestamptz,
  otp_send_count integer not null default 0,
  step_up_at timestamptz,
  created_at timestamptz not null default now(),
  signed_in_at timestamptz,
  last_seen_at timestamptz not null default now(),
  idle_expires_at timestamptz not null,
  absolute_expires_at timestamptz not null,
  revoked_at timestamptz,
  revoke_reason text check (revoke_reason is null or revoke_reason ~ '^[a-z_]{2,40}$'),
  client_label text check (client_label is null or client_label ~ '^[A-Za-z0-9 ._()/-]{0,60}$'),
  source_hash bytea check (source_hash is null or octet_length(source_hash) = 32),
  constraint session_context_complete check (
    (active_company_id is null and context_kind is null)
    or (active_company_id is not null and context_kind is not null)),
  constraint session_active_bound check (
    stage <> 'active'
    or (user_id is not null and provider_session_id is not null and factor_id is not null
        and security_epoch is not null and signed_in_at is not null)),
  constraint session_preauth_has_no_context check (stage = 'active' or active_company_id is null),
  constraint session_support_needs_grant check (context_kind is distinct from 'support' or support_grant_id is not null)
);
create index sessions_user_live on portal_private.sessions (user_id) where revoked_at is null;
create unique index sessions_one_per_provider_session
  on portal_private.sessions (provider_session_id) where stage = 'active' and revoked_at is null;
create index sessions_expiry on portal_private.sessions (absolute_expires_at);

-- Single-use proof of a fresh authenticator check, bound to one exact write.
create table portal_private.action_proofs (
  id uuid primary key default gen_random_uuid(),
  token_digest bytea not null unique check (octet_length(token_digest) = 32),
  session_id uuid not null references portal_private.sessions (id) on delete cascade,
  user_id uuid not null,
  company_id uuid,
  action text not null check (action ~ '^[a-z_.]{3,60}$'),
  object_id uuid,
  object_revision integer,
  content_digest bytea check (content_digest is null or octet_length(content_digest) = 32),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz
);
create index action_proofs_session on portal_private.action_proofs (session_id);

-- Persistent abuse counters. Keys are keyed hashes computed by the web API.
create table portal_private.throttle_counters (
  scope text not null check (scope ~ '^[a-z_]{3,40}$'),
  key_hash bytea not null check (octet_length(key_hash) = 32),
  window_start timestamptz not null default now(),
  hits integer not null default 0,
  blocked_until timestamptz,
  primary key (scope, key_hash)
);
create index throttle_counters_window on portal_private.throttle_counters (window_start);

-- One-time bootstrap record for the first operator (docs/operations/bootstrap.md).
create table portal_private.bootstrap_log (
  id integer primary key generated always as identity,
  action text not null,
  user_id uuid,
  performed_at timestamptz not null default now(),
  performed_by text not null default session_user
);

-- ---------------------------------------------------------------------------
-- Row-level security. These tables are not tenant-partitioned; each definer role sees
-- only what its job needs. API roles have no privileges at all.
-- ---------------------------------------------------------------------------
alter table portal_private.profiles enable row level security;
alter table portal_private.user_security enable row level security;
alter table portal_private.factor_bindings enable row level security;
alter table portal_private.operators enable row level security;
alter table portal_private.control_permissions enable row level security;
alter table portal_private.operator_permissions enable row level security;
alter table portal_private.support_grants enable row level security;
alter table portal_private.recovery_cases enable row level security;
alter table portal_private.sessions enable row level security;
alter table portal_private.action_proofs enable row level security;
alter table portal_private.throttle_counters enable row level security;
alter table portal_private.bootstrap_log enable row level security;

alter table portal_private.profiles force row level security;
alter table portal_private.user_security force row level security;
alter table portal_private.factor_bindings force row level security;
alter table portal_private.operators force row level security;
alter table portal_private.control_permissions force row level security;
alter table portal_private.operator_permissions force row level security;
alter table portal_private.support_grants force row level security;
alter table portal_private.recovery_cases force row level security;
alter table portal_private.sessions force row level security;
alter table portal_private.action_proofs force row level security;
alter table portal_private.throttle_counters force row level security;
alter table portal_private.bootstrap_log force row level security;

-- Session store role (web API): full control of session rows, proofs and counters; read of
-- identity state; it may register a pending authenticator binding but never approve one.
grant select, insert, update on portal_private.sessions to portal_session_definer;
grant select, insert, update on portal_private.action_proofs to portal_session_definer;
grant select, insert, update, delete on portal_private.throttle_counters to portal_session_definer;
grant select on portal_private.profiles, portal_private.user_security to portal_session_definer;
grant select, insert, update on portal_private.factor_bindings to portal_session_definer;
grant select on portal_private.operators, portal_private.operator_permissions,
  portal_private.support_grants, portal_private.recovery_cases to portal_session_definer;

create policy sessions_gateway on portal_private.sessions for all to portal_session_definer using (true) with check (true);
create policy proofs_gateway on portal_private.action_proofs for all to portal_session_definer using (true) with check (true);
create policy throttle_gateway on portal_private.throttle_counters for all to portal_session_definer using (true) with check (true);
create policy profiles_gateway on portal_private.profiles for select to portal_session_definer using (true);
create policy user_security_gateway on portal_private.user_security for select to portal_session_definer using (true);
create policy bindings_gateway_read on portal_private.factor_bindings for select to portal_session_definer using (true);
create policy bindings_gateway_register on portal_private.factor_bindings for insert to portal_session_definer
  with check (state = 'pending_review' and reviewed_by is null);
create policy bindings_gateway_invalidate on portal_private.factor_bindings for update to portal_session_definer
  using (true) with check (state in ('pending_review', 'revoked', 'rejected'));
create policy operators_gateway on portal_private.operators for select to portal_session_definer using (true);
create policy operator_permissions_gateway on portal_private.operator_permissions for select to portal_session_definer using (true);
create policy support_grants_gateway on portal_private.support_grants for select to portal_session_definer using (true);
create policy recovery_gateway on portal_private.recovery_cases for select to portal_session_definer using (true);

-- User-path role. Column privileges keep the cookie digest, token ciphertext, refresh lease
-- and source hash unreadable from any `api` function; the only permitted session write is
-- revocation. Identity tables are readable so guarded functions can authorise; every write
-- is an explicit, audited function.
grant select (id, user_id, provider_session_id, stage, factor_id, security_epoch, active_company_id,
              context_kind, context_version, support_grant_id, step_up_at, created_at, signed_in_at,
              last_seen_at, idle_expires_at, absolute_expires_at, revoked_at, revoke_reason, client_label)
  on portal_private.sessions to portal_definer;
grant update (revoked_at, revoke_reason) on portal_private.sessions to portal_definer;
grant select, update (consumed_at) on portal_private.action_proofs to portal_definer;
grant select, insert, update on portal_private.profiles to portal_definer;
grant select, insert, update on portal_private.user_security to portal_definer;
grant select, update on portal_private.factor_bindings to portal_definer;
grant select, insert, update, delete on portal_private.operators to portal_definer;
grant select on portal_private.control_permissions to portal_definer;
grant select, insert, update, delete on portal_private.operator_permissions to portal_definer;
grant select, insert, update on portal_private.support_grants to portal_definer;
grant select, insert, update on portal_private.recovery_cases to portal_definer;

create policy sessions_definer_read on portal_private.sessions for select to portal_definer
  using (user_id is not null);
create policy sessions_definer_revoke on portal_private.sessions for update to portal_definer
  using (user_id is not null) with check (revoked_at is not null);
create policy proofs_own_user on portal_private.action_proofs for select to portal_definer
  using (user_id = portal_private.claim_uid());
create policy proofs_consume on portal_private.action_proofs for update to portal_definer
  using (user_id = portal_private.claim_uid()) with check (user_id = portal_private.claim_uid() and consumed_at is not null);
create policy profiles_definer on portal_private.profiles for all to portal_definer using (true) with check (true);
create policy user_security_definer on portal_private.user_security for all to portal_definer using (true) with check (true);
create policy bindings_definer_read on portal_private.factor_bindings for select to portal_definer using (true);
create policy bindings_definer_review on portal_private.factor_bindings for update to portal_definer
  using (true) with check (true);
create policy operators_definer on portal_private.operators for all to portal_definer using (true) with check (true);
create policy control_permissions_definer on portal_private.control_permissions for select to portal_definer using (true);
create policy operator_permissions_definer on portal_private.operator_permissions for all to portal_definer using (true) with check (true);
create policy support_grants_definer on portal_private.support_grants for all to portal_definer using (true) with check (true);
create policy recovery_definer on portal_private.recovery_cases for all to portal_definer using (true) with check (true);

-- Worker role: expiry clean-up of sessions, proofs and counters; profile read for
-- notification addressing; support grant expiry.
grant select, delete on portal_private.sessions to portal_job_definer;
grant select, delete on portal_private.action_proofs to portal_job_definer;
grant select, delete on portal_private.throttle_counters to portal_job_definer;
grant select on portal_private.profiles to portal_job_definer;
grant select, update on portal_private.support_grants to portal_job_definer;
create policy sessions_job on portal_private.sessions for all to portal_job_definer using (true) with check (true);
create policy proofs_job on portal_private.action_proofs for all to portal_job_definer using (true) with check (true);
create policy throttle_job on portal_private.throttle_counters for all to portal_job_definer using (true) with check (true);
create policy profiles_job on portal_private.profiles for select to portal_job_definer using (true);
create policy support_grants_job on portal_private.support_grants for all to portal_job_definer using (true) with check (true);

-- Provider lookup helpers run as the narrow reader and are callable only by definer roles.
do $own$
begin
  execute 'grant create on schema portal_private to portal_auth_reader';
  alter function portal_private.provider_session(uuid) owner to portal_auth_reader;
  alter function portal_private.provider_factor(uuid) owner to portal_auth_reader;
  alter function portal_private.provider_user(uuid) owner to portal_auth_reader;
  alter function portal_private.provider_user_id_by_email(text) owner to portal_auth_reader;
  execute 'revoke create on schema portal_private from portal_auth_reader';
end
$own$;

revoke all on function portal_private.provider_session(uuid) from public;
revoke all on function portal_private.provider_factor(uuid) from public;
revoke all on function portal_private.provider_user(uuid) from public;
revoke all on function portal_private.provider_user_id_by_email(text) from public;
grant execute on function portal_private.provider_session(uuid) to portal_session_definer, portal_definer;
grant execute on function portal_private.provider_factor(uuid) to portal_session_definer, portal_definer;
grant execute on function portal_private.provider_user(uuid) to portal_session_definer, portal_definer;
grant execute on function portal_private.provider_user_id_by_email(text) to portal_session_definer, portal_definer;
