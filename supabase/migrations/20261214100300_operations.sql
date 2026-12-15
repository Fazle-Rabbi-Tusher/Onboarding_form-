-- =============================================================================
-- 20261214100300_operations.sql
-- Redacted audit trail, idempotency results, the durable outbox, alerts, reconciliation
-- items, retention settings, legal holds, exports and purge jobs.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Audit. Append-only. `detail` only ever holds allowlisted short machine values
-- (portal_private.audit_write enforces this). No answers, codes, cookies, secrets,
-- free text or names. Rows are sealed into a per-company hash chain by a worker so that
-- later tampering with a sealed row is detectable (docs/THREAT-MODEL.md, T13).
-- ---------------------------------------------------------------------------
create table portal.audit_events (
  id bigint generated always as identity primary key,
  company_id uuid references portal.companies (id) on delete restrict,
  occurred_at timestamptz not null default clock_timestamp(),
  actor_id uuid,
  actor_kind text not null check (actor_kind in ('user', 'operator', 'worker', 'system', 'anonymous')),
  action text not null check (action ~ '^[a-z_]+(\.[a-z_]+){1,3}$'),
  object_type text check (object_type is null or object_type ~ '^[a-z_]{2,40}$'),
  object_id uuid,
  result text not null check (result in ('success', 'denied', 'failed')),
  correlation_id uuid,
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object' and length(detail::text) <= 1200),
  seal_seq bigint,
  prev_hash bytea,
  row_hash bytea
);
create index audit_events_company_time on portal.audit_events (company_id, occurred_at desc);
create index audit_events_unsealed on portal.audit_events (id) where seal_seq is null;
create index audit_events_object on portal.audit_events (company_id, object_type, object_id);
create unique index audit_events_seal on portal.audit_events (coalesce(company_id, '00000000-0000-0000-0000-000000000000'::uuid), seal_seq)
  where seal_seq is not null;

create table portal.audit_chain_heads (
  chain_id uuid primary key,
  last_seal_seq bigint not null default 0,
  last_hash bytea not null default '\x'::bytea,
  sealed_at timestamptz
);

-- Sealing may fill the three chain columns exactly once; nothing else may change and rows
-- can never be deleted outside the audited retention purge.
create or replace function portal_private.audit_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if coalesce(current_setting('portal.audit_purge', true), '') = 'on' then
      return old;
    end if;
    raise exception using errcode = 'PT409', message = 'immutable_record';
  end if;
  if old.seal_seq is not null
     or new.id is distinct from old.id
     or new.company_id is distinct from old.company_id
     or new.occurred_at is distinct from old.occurred_at
     or new.actor_id is distinct from old.actor_id
     or new.actor_kind is distinct from old.actor_kind
     or new.action is distinct from old.action
     or new.object_type is distinct from old.object_type
     or new.object_id is distinct from old.object_id
     or new.result is distinct from old.result
     or new.correlation_id is distinct from old.correlation_id
     or new.detail is distinct from old.detail
     or new.seal_seq is null or new.row_hash is null then
    raise exception using errcode = 'PT409', message = 'immutable_record';
  end if;
  return new;
end;
$$;
create trigger audit_events_guard before update or delete on portal.audit_events
  for each row execute function portal_private.audit_guard();

-- ---------------------------------------------------------------------------
-- Idempotency results for retryable business commands.
-- ---------------------------------------------------------------------------
create table portal.idempotency_keys (
  company_id uuid not null references portal.companies (id) on delete restrict,
  principal uuid not null,
  operation text not null check (operation ~ '^[a-z_.]{3,60}$'),
  idem_key text not null check (idem_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  payload_digest bytea not null check (octet_length(payload_digest) = 32),
  result_ref jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '48 hours'),
  primary key (company_id, principal, operation, idem_key)
);
create index idempotency_expiry on portal.idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- Outbox. Every required external effect is a row committed in the same transaction as
-- the state change that caused it. Workers perform the I/O afterwards. Payloads hold
-- references only: never names, answers or notes.
-- ---------------------------------------------------------------------------
create table portal.outbox_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references portal.companies (id) on delete restrict,
  seq bigint generated always as identity unique,
  stream text not null check (stream ~ '^[a-z_]+:[A-Za-z0-9-]{1,64}$'),
  kind text not null check (kind in (
    'ticket.create', 'ticket.update', 'notify.email', 'alert.urgent', 'alert.escalate',
    'invitation.send', 'file.scan', 'stock.sync', 'reminder.reconcile', 'notify.security')),
  request_id uuid,
  revision integer,
  action text check (action is null or action ~ '^[a-z_]{2,40}$'),
  dedupe_key text not null check (length(dedupe_key) between 8 and 200),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object' and length(payload::text) <= 4000),
  priority smallint not null default 5 check (priority between 1 and 9),
  state text not null default 'pending' check (state in (
    'pending', 'claimed', 'delivered', 'unknown', 'needs_review', 'failed', 'superseded', 'cancelled')),
  available_at timestamptz not null default now(),
  attempts integer not null default 0,
  max_attempts integer not null default 8 check (max_attempts between 1 and 20),
  lease_until timestamptz,
  lease_owner text,
  fence bigint not null default 0,
  sending_started_at timestamptz,
  mapping_version integer,
  last_error_code text check (last_error_code is null or last_error_code ~ '^[a-z0-9_.]{2,60}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (company_id, dedupe_key)
);
create index outbox_claimable on portal.outbox_events (priority, seq) where state = 'pending';
create index outbox_stream on portal.outbox_events (stream, seq);
create index outbox_company_state on portal.outbox_events (company_id, state);
create index outbox_leases on portal.outbox_events (lease_until) where state = 'claimed';
create index outbox_request on portal.outbox_events (company_id, request_id);

create table portal.delivery_attempts (
  id bigint generated always as identity primary key,
  company_id uuid not null references portal.companies (id) on delete restrict,
  event_id uuid not null references portal.outbox_events (id) on delete cascade,
  attempt integer not null,
  fence bigint not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text check (outcome in (
    'delivered', 'accepted_unconfirmed', 'unknown', 'retry', 'failed', 'superseded', 'skipped', 'lease_expired')),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_.]{2,60}$'),
  unique (event_id, attempt)
);
create index delivery_attempts_company on portal.delivery_attempts (company_id, started_at desc);

-- ---------------------------------------------------------------------------
-- Alerts (for a named on-call role) and reconciliation items (explicit operator tasks).
-- ---------------------------------------------------------------------------
create table portal.alerts (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in (
    'urgent_unacknowledged', 'delivery_ambiguous', 'delivery_failed', 'job_overdue', 'worker_failure',
    'stock_stale', 'stock_disputed', 'sync_failed', 'cutoff_overdue', 'mapping_changed',
    'cross_company_denied', 'identity_unresolved', 'scanner_unavailable', 'queue_backlog')),
  severity text not null check (severity in ('info', 'warning', 'urgent')),
  state text not null default 'open' check (state in ('open', 'acknowledged', 'resolved')),
  object_type text check (object_type is null or object_type ~ '^[a-z_]{2,40}$'),
  object_id uuid,
  dedupe_key text not null check (length(dedupe_key) between 4 and 200),
  due_at timestamptz,
  escalated_at timestamptz,
  created_at timestamptz not null default now(),
  acknowledged_by uuid,
  acknowledged_at timestamptz,
  resolved_by uuid,
  resolved_at timestamptz,
  primary key (company_id, id),
  unique (company_id, dedupe_key)
);
create index alerts_open on portal.alerts (company_id, state, severity) where state <> 'resolved';
create index alerts_due on portal.alerts (due_at) where state = 'open' and due_at is not null;

create table portal.reconciliation_items (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('ticket_unknown', 'ticket_manual_link', 'stock_ambiguous', 'identity_triage', 'delivery_failed', 'corrective_work')),
  state text not null default 'open' check (state in ('open', 'resolved')),
  request_id uuid,
  event_id uuid,
  product_id uuid,
  owner_id uuid,
  opened_at timestamptz not null default now(),
  resolved_by uuid,
  resolved_at timestamptz,
  resolution text check (resolution is null or resolution ~ '^[a-z_]{2,40}$'),
  evidence_ref text check (evidence_ref is null or evidence_ref ~ '^[A-Za-z0-9 _.:#/-]{0,80}$'),
  dedupe_key text not null check (length(dedupe_key) between 4 and 200),
  primary key (company_id, id),
  unique (company_id, dedupe_key)
);
create index reconciliation_open on portal.reconciliation_items (company_id, state, kind) where state = 'open';

-- ---------------------------------------------------------------------------
-- Retention, legal holds, exports and purge jobs.
-- ---------------------------------------------------------------------------
create table portal.retention_settings (
  company_id uuid not null references portal.companies (id) on delete restrict,
  category text not null check (category in (
    'drafts', 'request_answers', 'attachments', 'exports', 'audit', 'stock_snapshots', 'import_previews', 'outbox')),
  retain_days integer not null check (retain_days between 1 and 3660),
  set_by uuid not null,
  set_at timestamptz not null default now(),
  primary key (company_id, category)
);

create table portal.legal_holds (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  scope text not null check (scope in ('company', 'request', 'employee')),
  object_id uuid,
  reason_code text not null check (reason_code ~ '^[a-z_]{2,40}$'),
  reference text check (reference is null or reference ~ '^[A-Za-z0-9 _.:#/-]{0,80}$'),
  placed_by uuid not null,
  placed_at timestamptz not null default now(),
  released_by uuid,
  released_at timestamptz,
  primary key (company_id, id),
  constraint hold_scope_object check ((scope = 'company') = (object_id is null))
);
create index legal_holds_active on portal.legal_holds (company_id, scope, object_id) where released_at is null;

create table portal.export_jobs (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('audit_csv', 'requests_csv', 'stock_csv')),
  filters jsonb not null default '{}'::jsonb check (jsonb_typeof(filters) = 'object' and length(filters::text) <= 2000),
  requested_by uuid not null,
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '15 minutes'),
  retrieved_at timestamptz,
  row_count integer,
  primary key (company_id, id)
);

create table portal.purge_jobs (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  category text not null,
  cutoff timestamptz not null,
  ran_at timestamptz not null default now(),
  rows_removed integer not null default 0,
  skipped_on_hold integer not null default 0,
  primary key (company_id, id)
);
