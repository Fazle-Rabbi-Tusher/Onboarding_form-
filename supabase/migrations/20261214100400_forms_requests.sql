-- =============================================================================
-- 20261214100400_forms_requests.sql
-- Employee references, form definitions with immutable published versions, server-side
-- drafts, requests with frozen revision snapshots, decisions, state events and tasks.
-- =============================================================================

create table portal.employees (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  employee_ref text not null check (length(btrim(employee_ref)) between 1 and 80 and employee_ref !~ '[\r\n\t]'),
  work_email text check (work_email is null or portal_private.is_valid_email(work_email)),
  given_name text not null check (length(btrim(given_name)) between 1 and 80),
  family_name text not null check (length(btrim(family_name)) between 1 and 80),
  job_title text check (job_title is null or length(job_title) <= 120),
  department text check (department is null or length(department) <= 120),
  state text not null default 'active' check (state in ('pending_start', 'active', 'leaving', 'left')),
  source_request_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  primary key (company_id, id),
  unique (company_id, employee_ref)
);
create unique index employees_email on portal.employees (company_id, lower(work_email)) where work_email is not null;
create trigger employees_touch before update on portal.employees
  for each row execute function portal_private.touch_row();

-- ---------------------------------------------------------------------------
-- Forms. One form per kind per company; every change is a new version. A published
-- version is immutable, so the schema a request was validated against is preserved.
-- ---------------------------------------------------------------------------
create table portal.forms (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('onboard', 'offboard', 'change', 'purchase')),
  name text not null check (length(btrim(name)) between 2 and 120),
  published_version integer,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  primary key (company_id, id),
  unique (company_id, kind)
);
create trigger forms_touch before update on portal.forms
  for each row execute function portal_private.touch_row();

create table portal.form_versions (
  company_id uuid not null,
  form_id uuid not null,
  version integer not null check (version >= 1),
  state text not null check (state in ('draft', 'published', 'retired')),
  schema jsonb not null check (jsonb_typeof(schema) = 'object' and length(schema::text) <= 200000),
  schema_hash bytea not null check (octet_length(schema_hash) = 32),
  note text check (note is null or length(note) <= 200),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  published_by uuid,
  published_at timestamptz,
  primary key (company_id, form_id, version),
  foreign key (company_id, form_id) references portal.forms (company_id, id) on delete restrict,
  constraint form_version_published_complete check (
    state = 'draft' or (published_by is not null and published_at is not null))
);
create unique index form_versions_one_draft on portal.form_versions (company_id, form_id) where state = 'draft';
create unique index form_versions_one_published on portal.form_versions (company_id, form_id) where state = 'published';

create or replace function portal_private.form_version_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if old.state = 'draft' then
      return old;
    end if;
    raise exception using errcode = 'PT409', message = 'immutable_record';
  end if;
  if old.state <> 'draft' then
    -- A published version may only be retired. Its schema never changes.
    if new.schema is distinct from old.schema
       or new.schema_hash is distinct from old.schema_hash
       or new.version is distinct from old.version
       or new.published_at is distinct from old.published_at
       or new.published_by is distinct from old.published_by then
      raise exception using errcode = 'PT409', message = 'immutable_record';
    end if;
    if not (
      (old.state = 'published' and new.state in ('published', 'retired'))
      or (old.state = 'retired' and new.state = 'retired')
    ) then
      raise exception using errcode = 'PT409', message = 'immutable_record';
    end if;
  end if;
  new.updated_at := now();
  new.row_version := old.row_version + 1;
  return new;
end;
$$;
create trigger form_versions_guard before update or delete on portal.form_versions
  for each row execute function portal_private.form_version_guard();

alter table portal.forms
  add constraint forms_published_version_fk
  foreign key (company_id, id, published_version)
  references portal.form_versions (company_id, form_id, version)
  deferrable initially deferred;

-- Starter templates that IC maintains once and installs into a company during setup.
-- Not tenant data: a blueprint is copied, never shared by reference.
create table portal_private.form_blueprints (
  kind text primary key check (kind in ('onboard', 'offboard', 'change', 'purchase')),
  name text not null,
  schema jsonb not null check (jsonb_typeof(schema) = 'object'),
  updated_at timestamptz not null default now()
);
alter table portal_private.form_blueprints enable row level security;
alter table portal_private.form_blueprints force row level security;
grant select on portal_private.form_blueprints to portal_definer;
create policy form_blueprints_read on portal_private.form_blueprints for select to portal_definer using (true);

-- ---------------------------------------------------------------------------
-- Server-side drafts. Owned by their author; nothing is kept in browser storage.
-- ---------------------------------------------------------------------------
create table portal.drafts (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  owner_id uuid not null,
  kind text not null check (kind in ('onboard', 'offboard', 'change', 'purchase')),
  form_id uuid not null,
  form_version integer not null,
  answers jsonb not null default '{}'::jsonb check (jsonb_typeof(answers) = 'object' and length(answers::text) <= 65536),
  timing jsonb not null default '{}'::jsonb check (jsonb_typeof(timing) = 'object' and length(timing::text) <= 600),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  expires_at timestamptz not null default (now() + interval '30 days'),
  primary key (company_id, id),
  foreign key (company_id, form_id, form_version)
    references portal.form_versions (company_id, form_id, version) on delete restrict
);
create index drafts_owner on portal.drafts (company_id, owner_id, updated_at desc);
create index drafts_expiry on portal.drafts (expires_at);
create trigger drafts_touch before update on portal.drafts
  for each row execute function portal_private.touch_row();

-- ---------------------------------------------------------------------------
-- Requests. The decision state is separate from delivery (ticket) and seat states.
-- ---------------------------------------------------------------------------
create table portal.requests (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  reference text not null check (reference ~ '^[A-Z]{2,6}-[0-9]{4,9}$'),
  kind text not null check (kind in ('onboard', 'offboard', 'change', 'purchase')),
  form_id uuid not null,
  created_by uuid not null,
  state text not null default 'submitted' check (state in (
    'submitted', 'approved', 'rejected', 'in_progress', 'completed', 'cancelled', 'cancellation_review')),
  revision integer not null default 1 check (revision >= 1),
  urgent boolean not null default false,
  immediate boolean not null default false,
  effective_at timestamptz not null,
  effective_local text not null check (effective_local ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$'),
  time_zone text not null check (portal_private.is_valid_timezone(time_zone)),
  utc_offset text not null check (utc_offset ~ '^[+-][0-9]{2}:[0-9]{2}$'),
  subject_employee_id uuid,
  subject_unresolved boolean not null default false,
  awaiting_identity boolean not null default false,
  awaiting_procurement boolean not null default false,
  delivery_problem boolean not null default false,
  sensitive_forwarding boolean not null default false,
  cancel_requested_at timestamptz,
  cancel_requested_by uuid,
  assignee_id uuid,
  submitted_at timestamptz not null default now(),
  decided_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  acknowledged_at timestamptz,
  acknowledged_by uuid,
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  primary key (company_id, id),
  unique (company_id, reference),
  foreign key (company_id, form_id) references portal.forms (company_id, id) on delete restrict,
  foreign key (company_id, subject_employee_id) references portal.employees (company_id, id) on delete restrict
);
create index requests_company_state on portal.requests (company_id, state, submitted_at desc);
create index requests_creator on portal.requests (company_id, created_by, submitted_at desc);
create index requests_effective on portal.requests (company_id, effective_at) where state in ('approved', 'in_progress');
create index requests_urgent_open on portal.requests (company_id, submitted_at) where urgent and acknowledged_at is null;
create trigger requests_touch before update on portal.requests
  for each row execute function portal_private.touch_row();

-- Frozen snapshot of the answers for each revision. Never updated.
create table portal.request_revisions (
  company_id uuid not null,
  request_id uuid not null,
  revision integer not null check (revision >= 1),
  form_version integer not null,
  schema_hash bytea not null check (octet_length(schema_hash) = 32),
  answers jsonb not null check (jsonb_typeof(answers) = 'object' and length(answers::text) <= 65536),
  answers_hash bytea not null check (octet_length(answers_hash) = 32),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  change_reason text check (change_reason is null or length(change_reason) <= 300),
  primary key (company_id, request_id, revision),
  foreign key (company_id, request_id) references portal.requests (company_id, id) on delete restrict
);
create trigger request_revisions_immutable before update on portal.request_revisions
  for each row execute function portal_private.deny_mutation();

create table portal.request_lines (
  company_id uuid not null,
  request_id uuid not null,
  revision integer not null,
  line_no integer not null check (line_no between 1 and 400),
  kind text not null check (kind in ('software', 'licence_return', 'access_add', 'access_remove', 'purchase')),
  product_id uuid,
  resource_type text check (resource_type is null or resource_type ~ '^[a-z_]{2,40}$'),
  resource_label text check (resource_label is null or length(resource_label) <= 200),
  quantity integer not null default 1 check (quantity between 1 and 500),
  stock_state text not null default 'none' check (stock_state in (
    'none', 'pending', 'reserved', 'short', 'unverified', 'not_tracked', 'converted',
    'released', 'pending_return', 'returned', 'unowned')),
  updated_at timestamptz not null default now(),
  primary key (company_id, request_id, revision, line_no),
  foreign key (company_id, request_id, revision)
    references portal.request_revisions (company_id, request_id, revision) on delete restrict
);
create index request_lines_product on portal.request_lines (company_id, product_id) where product_id is not null;

-- Which independent authorities this revision needs before it is finally approved.
create table portal.request_requirements (
  company_id uuid not null,
  request_id uuid not null,
  revision integer not null,
  authority text not null check (authority in ('approve.standard', 'approve.purchase', 'approve.forwarding')),
  satisfied_by uuid,
  satisfied_at timestamptz,
  primary key (company_id, request_id, revision, authority),
  foreign key (company_id, request_id, revision)
    references portal.request_revisions (company_id, request_id, revision) on delete restrict
);

create table portal.decisions (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  revision integer not null,
  actor_id uuid not null,
  decision text not null check (decision in ('approve', 'reject')),
  authorities text[] not null default '{}'::text[],
  reason text check (reason is null or length(reason) <= 500),
  proof_id uuid not null,
  decided_at timestamptz not null default now(),
  primary key (company_id, id),
  unique (company_id, request_id, revision, actor_id),
  foreign key (company_id, request_id, revision)
    references portal.request_revisions (company_id, request_id, revision) on delete restrict,
  constraint decision_reject_reason check (decision <> 'reject' or length(btrim(coalesce(reason, ''))) >= 3)
);
create trigger decisions_immutable before update or delete on portal.decisions
  for each row execute function portal_private.deny_mutation();

-- Participant and status history. Evidence is appended, never rewritten.
create table portal.request_events (
  company_id uuid not null,
  id bigint generated always as identity,
  request_id uuid not null,
  occurred_at timestamptz not null default clock_timestamp(),
  actor_id uuid,
  actor_kind text not null check (actor_kind in ('user', 'operator', 'worker', 'system')),
  action text not null check (action ~ '^[a-z_.]{2,60}$'),
  from_state text,
  to_state text,
  revision integer,
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object' and length(detail::text) <= 1200),
  primary key (company_id, id),
  foreign key (company_id, request_id) references portal.requests (company_id, id) on delete restrict
);
create index request_events_request on portal.request_events (company_id, request_id, id);
create trigger request_events_immutable before update or delete on portal.request_events
  for each row execute function portal_private.deny_mutation();

-- Human fulfilment checklist. Version one records and routes work; it changes no client system.
create table portal.tasks (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  revision integer not null,
  code text not null check (code ~ '^[a-z_.]{2,60}$'),
  label text not null check (length(label) between 2 and 200),
  kind text not null check (kind in (
    'checklist', 'licence_assign', 'licence_release', 'handover', 'triage', 'procurement', 'corrective')),
  timing text not null default 'any' check (timing in ('any', 'at_effective')),
  line_no integer,
  product_id uuid,
  quantity integer check (quantity is null or quantity between 1 and 500),
  state text not null default 'pending' check (state in ('pending', 'blocked', 'done', 'not_applicable', 'exception')),
  blocked_reason text check (blocked_reason is null or blocked_reason ~ '^[a-z_]{2,40}$'),
  evidence_note text check (evidence_note is null or length(evidence_note) <= 500),
  evidence_ref text check (evidence_ref is null or evidence_ref ~ '^[A-Za-z0-9 _.:#/-]{0,80}$'),
  evidence_file_id uuid,
  exception_signed_off_by uuid,
  resolved_by_system boolean not null default false,
  resolved_by uuid,
  resolved_at timestamptz,
  sort_order integer not null default 100,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  primary key (company_id, id),
  unique nulls not distinct (company_id, request_id, revision, code, line_no),
  foreign key (company_id, request_id) references portal.requests (company_id, id) on delete restrict,
  constraint task_resolution_recorded check (
    state in ('pending', 'blocked')
    or (resolved_at is not null and (resolved_by is not null or resolved_by_system)))
);
create index tasks_request on portal.tasks (company_id, request_id, sort_order);
create trigger tasks_touch before update on portal.tasks
  for each row execute function portal_private.touch_row();

alter table portal.employees
  add constraint employees_source_request_fk
  foreign key (company_id, source_request_id) references portal.requests (company_id, id) on delete restrict;
