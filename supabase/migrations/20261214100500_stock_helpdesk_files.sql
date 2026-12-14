-- =============================================================================
-- 20261214100500_stock_helpdesk_files.sql
-- Licence inventory (products, counts, reservations, assignments, append-only movements,
-- imports, sync snapshots, disputes), helpdesk integration (reviewed mappings, one ticket
-- link per request) and protected attachments.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Products: keyed by company / vendor / SKU. Seat, usage-based and unlimited
-- entitlements are modelled separately. A seat count is never invented.
-- ---------------------------------------------------------------------------
create table portal.products (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  vendor text not null check (length(btrim(vendor)) between 1 and 80 and vendor !~ '[\r\n\t]'),
  sku text not null check (length(btrim(sku)) between 1 and 80 and sku !~ '[\r\n\t]'),
  name text not null check (length(btrim(name)) between 1 and 160),
  category text not null default 'custom'
    check (category in ('microsoft365', 'codetwo', 'bluebeam', 'adobe', 'autodesk', 'custom')),
  model text not null default 'seat' check (model in ('seat', 'usage', 'unlimited')),
  source text not null default 'manual' check (source in ('manual', 'csv', 'graph', 'adapter')),
  requestable boolean not null default true,
  active boolean not null default true,
  unit_price numeric(12, 2) check (unit_price is null or unit_price >= 0),
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  renewal_date date,
  external_sku_id text check (external_sku_id is null or external_sku_id ~ '^[A-Za-z0-9_.:-]{1,80}$'),
  freshness_days integer check (freshness_days is null or freshness_days between 1 and 366),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  row_version integer not null default 1,
  primary key (company_id, id),
  unique (company_id, vendor, sku)
);
create trigger products_touch before update on portal.products
  for each row execute function portal_private.touch_row();

alter table portal.request_lines
  add constraint request_lines_product_fk
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict;
alter table portal.tasks
  add constraint tasks_product_fk
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict;

-- Current counts. NULL means "not known", which is different from zero.
create table portal.stock (
  company_id uuid not null,
  product_id uuid not null,
  contracted integer check (contracted is null or contracted >= 0),
  assignable integer check (assignable is null or assignable >= 0),
  used integer check (used is null or used >= 0),
  reserved integer not null default 0 check (reserved >= 0),
  pending_return integer not null default 0 check (pending_return >= 0),
  outstanding_assign integer not null default 0 check (outstanding_assign >= 0),
  outstanding_release integer not null default 0 check (outstanding_release >= 0),
  usage_state text not null default 'unknown' check (usage_state in ('verified', 'unknown')),
  disputed boolean not null default false,
  last_verified_at timestamptz,
  verified_source text check (verified_source is null or verified_source in ('manual', 'csv', 'graph', 'adapter')),
  last_sync_at timestamptz,
  last_sync_error text check (last_sync_error is null or last_sync_error ~ '^[a-z0-9_.]{2,60}$'),
  next_sync_at timestamptz,
  last_snapshot_seq bigint not null default 0,
  version integer not null default 1,
  updated_at timestamptz not null default now(),
  primary key (company_id, product_id),
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict,
  constraint stock_verified_has_counts check (usage_state <> 'verified' or used is not null),
  constraint stock_return_within_usage check (used is null or pending_return <= used)
);

-- Append-only ledger. Corrections are new rows with a reason, never edits.
create table portal.stock_movements (
  company_id uuid not null,
  id bigint generated always as identity,
  product_id uuid not null,
  event_id uuid not null,
  kind text not null check (kind in (
    'opening', 'snapshot', 'reserve', 'release_reservation', 'assign', 'link_existing',
    'pending_return', 'cancel_return', 'release_confirmed', 'capacity_change', 'correction',
    'dispute_open', 'dispute_resolve', 'sync_applied')),
  quantity integer not null,
  request_id uuid,
  line_no integer,
  actor_id uuid,
  actor_kind text not null check (actor_kind in ('user', 'operator', 'worker', 'system')),
  reason text check (reason is null or length(reason) <= 300),
  before_state jsonb not null default '{}'::jsonb,
  after_state jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, event_id),
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict
);
create index stock_movements_product on portal.stock_movements (company_id, product_id, id desc);
create trigger stock_movements_immutable before update or delete on portal.stock_movements
  for each row execute function portal_private.deny_mutation();

-- A hold on seats for an approved request line. Counted in units, not rows.
create table portal.reservations (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  product_id uuid not null,
  request_id uuid not null,
  revision integer not null,
  line_no integer not null,
  quantity integer not null check (quantity between 1 and 500),
  converted integer not null default 0 check (converted >= 0),
  state text not null default 'active' check (state in ('active', 'converted', 'released')),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  primary key (company_id, id),
  unique (company_id, request_id, revision, line_no),
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict,
  foreign key (company_id, request_id, revision, line_no)
    references portal.request_lines (company_id, request_id, revision, line_no) on delete restrict,
  constraint reservation_converted_bounded check (converted <= quantity)
);
create index reservations_product_active on portal.reservations (company_id, product_id) where state = 'active';

-- Named seat assignments. An opening balance may include seats whose holder is unknown;
-- those are the difference between stock.used and the active rows here.
create table portal.assignments (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  product_id uuid not null,
  employee_id uuid,
  assignee_label text check (assignee_label is null or length(assignee_label) <= 160),
  origin text not null check (origin in ('existing', 'request')),
  state text not null default 'active' check (state in ('active', 'pending_return', 'released')),
  request_id uuid,
  return_request_id uuid,
  vendor_ref text check (vendor_ref is null or vendor_ref ~ '^[A-Za-z0-9_.:@-]{1,120}$'),
  assigned_at timestamptz not null default now(),
  released_at timestamptz,
  primary key (company_id, id),
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict,
  foreign key (company_id, employee_id) references portal.employees (company_id, id) on delete restrict,
  constraint assignment_has_holder check (employee_id is not null or assignee_label is not null)
);
create index assignments_product on portal.assignments (company_id, product_id, state);
create index assignments_employee on portal.assignments (company_id, employee_id) where state <> 'released';
create unique index assignments_one_per_employee
  on portal.assignments (company_id, product_id, employee_id)
  where state <> 'released' and employee_id is not null;

-- Parsed CSV imports. The raw file is never stored; only bounded, validated rows.
create table portal.import_batches (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  kind text not null default 'snapshot' check (kind in ('snapshot')),
  file_hash bytea not null check (octet_length(file_hash) = 32),
  row_count integer not null check (row_count between 1 and 500),
  state text not null default 'previewed' check (state in ('previewed', 'confirmed', 'rejected', 'expired')),
  rows jsonb not null check (jsonb_typeof(rows) = 'array' and length(rows::text) <= 200000),
  preview jsonb not null default '[]'::jsonb,
  error_count integer not null default 0,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  confirmed_by uuid,
  confirmed_at timestamptz,
  expires_at timestamptz not null default (now() + interval '30 minutes'),
  primary key (company_id, id)
);
create unique index import_batches_confirmed_once on portal.import_batches (company_id, file_hash) where state = 'confirmed';
create index import_batches_open on portal.import_batches (company_id, state) where state = 'previewed';

-- Read-only vendor sync configuration per company. Secrets are references only.
create table portal.stock_sources (
  company_id uuid not null references portal.companies (id) on delete restrict,
  source text not null check (source in ('graph')),
  state text not null default 'disabled' check (state in ('disabled', 'enabled')),
  tenant_ref text check (tenant_ref is null or tenant_ref ~ '^[0-9a-fA-F-]{36}$'),
  secret_ref text check (secret_ref is null or secret_ref ~ '^[A-Z][A-Z0-9_]{2,60}$'),
  credential_version integer not null default 1,
  consent_recorded_by uuid,
  consent_recorded_at timestamptz,
  last_success_at timestamptz,
  last_error_code text check (last_error_code is null or last_error_code ~ '^[a-z0-9_.]{2,60}$'),
  next_retry_at timestamptz,
  last_sequence bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (company_id, source)
);

create table portal.sync_snapshots (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  source text not null check (source in ('graph', 'adapter')),
  sequence bigint not null,
  fetched_at timestamptz not null,
  state text not null check (state in (
    'applied', 'discarded_partial', 'discarded_stale', 'discarded_tenant', 'discarded_out_of_order', 'ambiguous')),
  item_count integer not null default 0,
  summary jsonb not null default '{}'::jsonb check (jsonb_typeof(summary) = 'object' and length(summary::text) <= 8000),
  created_at timestamptz not null default now(),
  primary key (company_id, id),
  unique (company_id, source, sequence)
);

create table portal.stock_disputes (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  product_id uuid not null,
  state text not null default 'open' check (state in ('open', 'resolved')),
  reason_code text not null check (reason_code in (
    'count_mismatch', 'sync_ambiguous', 'unknown_holder', 'vendor_discrepancy', 'manual_review')),
  note text check (note is null or length(note) <= 300),
  opened_by uuid,
  opened_at timestamptz not null default now(),
  resolved_by uuid,
  resolved_at timestamptz,
  resolution text check (resolution is null or resolution in ('counts_confirmed', 'counts_corrected', 'withdrawn')),
  primary key (company_id, id),
  foreign key (company_id, product_id) references portal.products (company_id, id) on delete restrict
);
create unique index stock_disputes_one_open on portal.stock_disputes (company_id, product_id) where state = 'open';

-- ---------------------------------------------------------------------------
-- Helpdesk. A mapping version is used for delivery only after independent review.
-- Destination details are private columns and never returned to client roles.
-- ---------------------------------------------------------------------------
create table portal.integration_mappings (
  company_id uuid not null references portal.companies (id) on delete restrict,
  id uuid not null default gen_random_uuid(),
  version integer not null check (version >= 1),
  adapter text not null check (adapter in ('mock', 'email', 'connectwise')),
  destination jsonb not null check (jsonb_typeof(destination) = 'object' and length(destination::text) <= 2000),
  destination_digest bytea not null check (octet_length(destination_digest) = 32),
  secret_ref text check (secret_ref is null or secret_ref ~ '^[A-Z][A-Z0-9_]{2,60}$'),
  state text not null default 'proposed' check (state in ('proposed', 'approved', 'superseded', 'rejected', 'revoked')),
  proposed_by uuid not null,
  proposed_at timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  primary key (company_id, id),
  unique (company_id, version),
  constraint mapping_independent_review check (reviewed_by is null or reviewed_by <> proposed_by),
  constraint mapping_approved_reviewed check (state <> 'approved' or (reviewed_by is not null and reviewed_at is not null))
);
create unique index integration_mappings_one_approved on portal.integration_mappings (company_id) where state = 'approved';
create unique index integration_mappings_one_proposed on portal.integration_mappings (company_id) where state = 'proposed';

-- Exactly one helpdesk link per company and request, whatever the number of retries.
create table portal.ticket_links (
  company_id uuid not null,
  request_id uuid not null,
  adapter text check (adapter is null or adapter in ('mock', 'email', 'connectwise')),
  external_ref text check (external_ref is null or external_ref ~ '^[A-Za-z0-9_.:#-]{1,80}$'),
  state text not null default 'none' check (state in (
    'none', 'queued', 'sending', 'sent_unconfirmed', 'linked', 'needs_review', 'failed')),
  pending_marker boolean not null default false,
  mapping_version integer,
  linked_at timestamptz,
  linked_by uuid,
  updated_at timestamptz not null default now(),
  primary key (company_id, request_id),
  foreign key (company_id, request_id) references portal.requests (company_id, id) on delete restrict
);
create unique index ticket_links_external on portal.ticket_links (company_id, adapter, external_ref)
  where external_ref is not null;

-- Local / CI stand-in for an external helpdesk. Used only by the mock adapter.
create table portal.mock_tickets (
  company_id uuid not null references portal.companies (id) on delete restrict,
  external_ref text not null,
  reference text not null,
  status text not null,
  pending_marker boolean not null default false,
  updates integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (company_id, external_ref),
  unique (company_id, reference)
);

-- ---------------------------------------------------------------------------
-- Attachments. Disabled per company until a trusted scanner is configured. New uploads
-- sit in quarantine under a random server-generated key and become downloadable only
-- after a clean verdict, as an immutable object at the exact layout
--   client-files/<company_uuid>/requests/<request_uuid>/<file_uuid>
-- ---------------------------------------------------------------------------
create table portal.files (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  uploader_id uuid not null,
  display_name text not null check (display_name ~ '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,118}\.(pdf|png|jpg|jpeg)$'),
  mime text not null check (mime in ('application/pdf', 'image/png', 'image/jpeg')),
  size_bytes integer not null check (size_bytes between 1 and 3145728),
  upload_sha256 bytea not null check (octet_length(upload_sha256) = 32),
  sha256 bytea check (sha256 is null or octet_length(sha256) = 32),
  scan_state text not null default 'quarantined'
    check (scan_state in ('quarantined', 'clean', 'infected', 'error', 'deleted')),
  quarantine_key text not null check (quarantine_key ~ '^_quarantine/[0-9a-f-]{36}$'),
  storage_key text check (storage_key is null or storage_key ~ '^[0-9a-f-]{36}/requests/[0-9a-f-]{36}/[0-9a-f-]{36}$'),
  created_at timestamptz not null default now(),
  scanned_at timestamptz,
  promoted_at timestamptz,
  deleted_at timestamptz,
  primary key (company_id, id),
  unique (quarantine_key),
  foreign key (company_id, request_id) references portal.requests (company_id, id) on delete restrict,
  constraint file_clean_has_object check (
    scan_state <> 'clean' or (storage_key is not null and sha256 is not null and promoted_at is not null)),
  constraint file_key_matches_owner check (
    storage_key is null
    or storage_key = company_id::text || '/requests/' || request_id::text || '/' || id::text)
);
create index files_request on portal.files (company_id, request_id) where scan_state <> 'deleted';

alter table portal.tasks
  add constraint tasks_evidence_file_fk
  foreign key (company_id, evidence_file_id) references portal.files (company_id, id) on delete restrict;

-- The private bucket. Created here so hosted environments match local configuration.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('client-files', 'client-files', false, 3145728, array['application/pdf', 'image/png', 'image/jpeg'])
on conflict (id) do update
  set public = false,
      file_size_limit = 3145728,
      allowed_mime_types = array['application/pdf', 'image/png', 'image/jpeg'];

-- No end-user path to the bucket: list, read, write and delete are denied for the API
-- roles even if a permissive policy is added later by mistake. Objects are reached only by
-- the file broker, which authorises with the user's JWT first and then fetches one
-- resolved key with a server-only credential.
drop policy if exists client_files_no_direct_access on storage.objects;
create policy client_files_no_direct_access on storage.objects
  as restrictive for all to anon, authenticated
  using (bucket_id <> 'client-files')
  with check (bucket_id <> 'client-files');
