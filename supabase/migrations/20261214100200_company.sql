-- =============================================================================
-- 20261214100200_company.sql
-- Companies, verified domains, authorised contacts, memberships, explicit permissions,
-- invitations and two-person control changes.
--
-- Every tenant-owned row carries a non-null company_id and child rows reference their
-- parent with a composite key, so a mixed-company row cannot be stored even by a service
-- action. A company is added by inserting rows: there is no per-company schema.
-- =============================================================================

create table portal.companies (
  id uuid primary key default gen_random_uuid(),
  display_name text not null check (length(btrim(display_name)) between 2 and 120),
  state text not null default 'setup' check (state in ('setup', 'active', 'suspended', 'exited')),
  timezone text not null default 'Australia/Sydney' check (portal_private.is_valid_timezone(timezone)),
  reference_prefix text not null default 'ICT' check (reference_prefix ~ '^[A-Z]{2,6}$'),
  ticket_mode text not null default 'on_approval' check (ticket_mode in ('on_approval', 'on_submission')),
  delivery_paused boolean not null default false,
  attachments_enabled boolean not null default false,
  external_forwarding_allowed boolean not null default false,
  urgent_ack_minutes integer not null default 30 check (urgent_ack_minutes between 5 and 240),
  stock_freshness_days integer not null default 35 check (stock_freshness_days between 1 and 366),
  brand_primary text not null default '#0b3d91' check (brand_primary ~ '^#[0-9a-fA-F]{6}$'),
  brand_logo_text text check (brand_logo_text is null or length(brand_logo_text) <= 40),
  emergency_procedure text check (emergency_procedure is null or length(emergency_procedure) <= 600),
  created_at timestamptz not null default now(),
  created_by uuid,
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  suspended_at timestamptz,
  suspended_by uuid,
  suspended_reason text check (suspended_reason is null or suspended_reason ~ '^[a-z_]{2,40}$')
);
create index companies_state on portal.companies (state);
create index companies_name on portal.companies (lower(display_name));
create trigger companies_touch before update on portal.companies
  for each row execute function portal_private.touch_row();

-- Request reference counter, separate from the company row so that submissions do not
-- contend with settings changes.
create table portal.company_counters (
  company_id uuid primary key references portal.companies (id) on delete restrict,
  next_reference integer not null default 1 check (next_reference >= 1)
);

-- Verified email domains. A domain may be shared by several companies; it is only ever
-- used to suggest a destination inside the set a person is already permitted to enter.
create table portal.company_domains (
  company_id uuid not null references portal.companies (id) on delete restrict,
  domain text not null check (
    domain = lower(domain)
    and length(domain) <= 253
    and domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  state text not null default 'pending' check (state in ('pending', 'verified', 'removed')),
  added_by uuid not null,
  added_at timestamptz not null default now(),
  verified_by uuid,
  verified_at timestamptz,
  verification_method text check (verification_method in ('dns_txt', 'contract_record', 'existing_psa_record')),
  primary key (company_id, domain),
  constraint domain_verified_complete check (
    state <> 'verified' or (verified_by is not null and verified_at is not null and verification_method is not null))
);
create index company_domains_domain on portal.company_domains (domain) where state = 'verified';

create table portal.company_contacts (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('authorised', 'escalation', 'fallback', 'emergency')),
  contact_name text not null check (length(btrim(contact_name)) between 1 and 120),
  email text check (email is null or portal_private.is_valid_email(email)),
  phone text check (phone is null or phone ~ '^\+?[0-9 ()-]{6,24}$'),
  active boolean not null default true,
  added_by uuid not null,
  added_at timestamptz not null default now(),
  verified_by uuid,
  verified_at timestamptz,
  primary key (company_id, id),
  constraint contact_has_channel check (email is not null or phone is not null),
  constraint contact_independent_verification check (verified_by is null or verified_by <> added_by)
);

-- ---------------------------------------------------------------------------
-- Memberships and explicit permissions
-- ---------------------------------------------------------------------------
create table portal.memberships (
  company_id uuid not null references portal.companies (id) on delete restrict,
  user_id uuid not null references portal_private.profiles (user_id) on delete restrict,
  state text not null default 'pending_review' check (state in ('pending_review', 'active', 'disabled')),
  created_at timestamptz not null default now(),
  created_by uuid not null,
  activated_at timestamptz,
  activated_by uuid,
  disabled_at timestamptz,
  disabled_by uuid,
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  primary key (company_id, user_id),
  constraint membership_not_self_created check (created_by <> user_id),
  constraint membership_not_self_activated check (activated_by is null or activated_by <> user_id)
);
create index memberships_user on portal.memberships (user_id) where state = 'active';
create trigger memberships_touch before update on portal.memberships
  for each row execute function portal_private.touch_row();

create table portal.membership_roles (
  company_id uuid not null,
  user_id uuid not null,
  role text not null check (role in ('requester', 'approver', 'technician', 'company_admin', 'auditor')),
  granted_by uuid not null,
  reviewed_by uuid,
  granted_at timestamptz not null default now(),
  primary key (company_id, user_id, role),
  foreign key (company_id, user_id) references portal.memberships (company_id, user_id) on delete cascade,
  constraint role_no_self_grant check (granted_by <> user_id),
  constraint role_independent_review check (reviewed_by is null or (reviewed_by <> user_id and reviewed_by <> granted_by)),
  -- Every role except requester is privileged and needs an independent reviewer.
  constraint role_privileged_reviewed check (role = 'requester' or reviewed_by is not null)
);
create index membership_roles_role on portal.membership_roles (company_id, role);

-- Specific authority that a role alone never implies.
create table portal.membership_authorities (
  company_id uuid not null,
  user_id uuid not null,
  authority text not null check (authority in (
    'approve.purchase', 'approve.forwarding', 'export.bulk', 'stock.reconcile',
    'employee.directory.read', 'audit.export')),
  granted_by uuid not null,
  reviewed_by uuid not null,
  granted_at timestamptz not null default now(),
  expires_at timestamptz,
  primary key (company_id, user_id, authority),
  foreign key (company_id, user_id) references portal.memberships (company_id, user_id) on delete cascade,
  constraint authority_no_self_grant check (granted_by <> user_id and reviewed_by <> user_id),
  constraint authority_independent_review check (reviewed_by <> granted_by)
);

-- Role to permission map. Explicit, versioned with the schema, identical for every company.
create or replace function portal_private.role_permissions(p_role text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case p_role
    when 'requester' then array[
      'request.create', 'request.read.own', 'draft.manage', 'catalogue.read',
      'stock.read.aggregate', 'file.upload']
    when 'approver' then array[
      'request.read.queue', 'request.decide', 'request.cancel.review', 'catalogue.read',
      'stock.read.aggregate', 'employee.read.minimum']
    when 'technician' then array[
      'request.read.work', 'request.fulfil', 'ticket.reconcile', 'catalogue.read',
      'stock.read.aggregate', 'stock.read.detail', 'employee.read.work', 'employee.manage',
      'file.read.work']
    when 'company_admin' then array[
      'company.settings.read', 'company.settings.manage', 'form.manage', 'catalogue.read',
      'catalogue.manage', 'member.read', 'member.invite.requester', 'member.disable.requester',
      'identity.review.requester', 'contact.read', 'stock.read.aggregate']
    when 'auditor' then array['audit.read', 'stats.read']
    else array[]::text[]
  end;
$$;

-- What an operator's control permission lets them do inside a client's control context.
-- Deliberately contains no request, employee, answer or attachment permission.
create or replace function portal_private.control_context_permissions(p_control text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case p_control
    when 'control.company.configure' then array[
      'company.settings.read', 'company.settings.manage', 'form.manage', 'catalogue.read',
      'catalogue.manage', 'contact.read', 'contact.manage', 'stock.read.aggregate',
      'stock.source.manage', 'retention.manage']
    when 'control.domain.verify' then array['domain.manage', 'contact.verify', 'contact.read', 'company.settings.read']
    when 'control.mapping.propose' then array['mapping.read', 'mapping.propose', 'company.settings.read']
    when 'control.company.review' then array['mapping.read', 'mapping.review', 'company.review', 'company.settings.read']
    when 'control.company.suspend' then array['company.suspend', 'company.settings.read']
    when 'control.role.grant' then array['member.read', 'member.grant.propose', 'member.revoke']
    when 'control.role.review' then array['member.read', 'member.grant.review']
    when 'control.identity.review' then array['member.read', 'identity.review.any']
    when 'control.identity.recover' then array['member.read', 'identity.recover']
    when 'control.jobs.manage' then array['jobs.read', 'jobs.manage']
    when 'control.audit.read' then array['audit.read']
    else array[]::text[]
  end;
$$;

-- Permissions a support grant may carry. Anything else in a grant is ignored.
create or replace function portal_private.support_grantable_permissions()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array[
    'request.read.work', 'request.fulfil', 'ticket.reconcile', 'stock.read.aggregate',
    'stock.read.detail', 'stock.reconcile', 'file.read.work', 'employee.read.work',
    'jobs.read', 'jobs.manage', 'catalogue.read'];
$$;

-- ---------------------------------------------------------------------------
-- Invitations. Exact work address, single-use token digest, 24 hour default expiry.
-- ---------------------------------------------------------------------------
create table portal.invitations (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  email_norm text not null check (portal_private.is_valid_email(email_norm)),
  display_name text not null check (length(btrim(display_name)) between 1 and 120),
  roles text[] not null check (
    cardinality(roles) between 1 and 5
    and roles <@ array['requester', 'approver', 'technician', 'company_admin', 'auditor']),
  state text not null check (state in (
    'pending_review', 'pending_identity', 'pending', 'sent', 'accepted',
    'revoked', 'expired', 'superseded', 'rejected')),
  invited_by uuid not null,
  invited_at timestamptz not null default now(),
  inviter_context text not null check (inviter_context in ('member', 'control')),
  domain_exception boolean not null default false,
  grant_reviewed_by uuid,
  grant_reviewed_at timestamptz,
  token_digest bytea unique check (token_digest is null or octet_length(token_digest) = 32),
  token_set_at timestamptz,
  expires_at timestamptz,
  accepted_by uuid,
  accepted_at timestamptz,
  superseded_by uuid,
  revoked_by uuid,
  revoked_at timestamptz,
  primary key (company_id, id),
  constraint invitation_independent_review check (
    grant_reviewed_by is null or grant_reviewed_by <> invited_by),
  constraint invitation_privileged_reviewed check (
    roles = array['requester'] or state in ('pending_review', 'rejected', 'revoked', 'superseded')
    or grant_reviewed_by is not null),
  constraint invitation_exception_reviewed check (
    not domain_exception or state in ('pending_review', 'rejected', 'revoked', 'superseded')
    or grant_reviewed_by is not null),
  constraint invitation_accept_complete check (
    state <> 'accepted' or (accepted_by is not null and accepted_at is not null and accepted_by <> invited_by))
);
create unique index invitations_one_open on portal.invitations (company_id, email_norm)
  where state in ('pending_review', 'pending_identity', 'pending', 'sent');
create index invitations_email_open on portal.invitations (email_norm)
  where state in ('pending', 'sent');

-- ---------------------------------------------------------------------------
-- Two-person control changes: a proposal and an independent review, applied atomically.
-- Used for privileged role grants, reactivation, integration mappings, authority grants
-- and operator permission changes.
-- ---------------------------------------------------------------------------
create table portal.control_changes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid references portal.companies (id) on delete restrict,
  kind text not null check (kind in (
    'role_grant', 'authority_grant', 'company_reactivate', 'operator_grant', 'forwarding_policy')),
  subject_user_id uuid,
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object' and length(payload::text) <= 4000),
  reference text check (reference is null or reference ~ '^[A-Za-z0-9 _.:#/-]{0,80}$'),
  state text not null default 'proposed' check (state in ('proposed', 'approved', 'rejected', 'withdrawn')),
  proposed_by uuid not null,
  proposed_at timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  expires_at timestamptz not null default (now() + interval '7 days'),
  constraint control_change_independent check (reviewed_by is null or reviewed_by <> proposed_by),
  constraint control_change_not_own_benefit check (
    subject_user_id is null
    or (subject_user_id <> proposed_by and (reviewed_by is null or reviewed_by <> subject_user_id))),
  constraint control_change_review_complete check (
    state not in ('approved', 'rejected') or (reviewed_by is not null and reviewed_at is not null))
);
create index control_changes_open on portal.control_changes (company_id, state) where state = 'proposed';

-- Session rows point at a real company.
alter table portal_private.sessions
  add constraint sessions_company_fk foreign key (active_company_id) references portal.companies (id);
alter table portal_private.support_grants
  add constraint support_grants_company_fk foreign key (company_id) references portal.companies (id);
alter table portal_private.factor_bindings
  add constraint factor_bindings_company_fk foreign key (company_id) references portal.companies (id);
alter table portal_private.recovery_cases
  add constraint recovery_cases_company_fk foreign key (company_id) references portal.companies (id);
