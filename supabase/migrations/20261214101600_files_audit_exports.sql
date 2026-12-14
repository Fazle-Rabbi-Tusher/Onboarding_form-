-- =============================================================================
-- 20261214101600_files_audit_exports.sql
-- Protected attachments, Storage policies, redacted audit views, scoped exports,
-- retention settings, legal holds and the read-only vendor source configuration.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Attachments
-- ---------------------------------------------------------------------------
create or replace function portal_private.file_readable(p_ctx portal_private.ctx_t, p_request portal.requests)
returns boolean
language sql
stable
set search_path = ''
as $$
  select portal_private.request_visible(p_ctx, p_request) and (
    p_request.created_by = p_ctx.user_id
    or 'file.read.work' = any (p_ctx.permissions)
    or 'request.read.queue' = any (p_ctx.permissions));
$$;

-- The caller's context taken from the live session alone, without raising. Used where
-- there is no browser-supplied expected context to compare with: Storage policies.
create or replace function portal_private.ambient_ctx()
returns portal_private.ctx_t
language plpgsql
stable
set search_path = ''
as $$
declare
  v_row portal_private.session_row;
  v_ctx portal_private.ctx_t;
begin
  select * into v_row from portal_private.live_session();
  if v_row.session_id is null or v_row.company_id is null then
    return null;
  end if;
  if portal_private.rls_company() is distinct from v_row.company_id then
    return null;
  end if;
  v_ctx.user_id := v_row.user_id;
  v_ctx.session_id := v_row.session_id;
  v_ctx.company_id := v_row.company_id;
  v_ctx.context_kind := v_row.context_kind;
  v_ctx.context_version := v_row.context_version;
  v_ctx.support_grant_id := v_row.support_grant_id;
  v_ctx.step_up_at := v_row.step_up_at;
  v_ctx.permissions := portal_private.effective_permissions(
    v_row.user_id, v_row.company_id, v_row.context_kind, v_row.support_grant_id);
  return v_ctx;
end;
$$;

create or replace function api.file_register(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_request portal.requests%rowtype;
  v_name text := btrim(coalesce(p_payload ->> 'displayName', ''));
  v_mime text := p_payload ->> 'mime';
  v_size integer;
  v_sha text := p_payload ->> 'sha256';
  v_id uuid;
  v_qkey text := '_quarantine/' || gen_random_uuid()::text;
begin
  v_existing := portal_private.idem_begin(v_ctx, 'file.register', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if not ((v_request.created_by = v_ctx.user_id and portal_private.has_perm(v_ctx, 'file.upload')
           and v_request.state in ('submitted', 'approved', 'in_progress'))
          or (portal_private.has_perm(v_ctx, 'request.fulfil')
              and v_request.state in ('approved', 'in_progress', 'cancellation_review'))) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  -- Attachments stay off until the company opts in and a trusted scanner is configured.
  if not exists (select 1 from portal.companies c where c.id = v_ctx.company_id and c.attachments_enabled)
     or not exists (select 1 from portal_private.platform_flags pf where pf.flag = 'scanner_configured' and pf.enabled) then
    perform portal_private.fail(409, 'setup_dependency', 'attachments_disabled');
  end if;

  -- The file keeps a display name only; where it is stored is decided here, never by the browser.
  v_name := regexp_replace(v_name, '\.([A-Za-z]{3,4})$', '.' || lower(substring(v_name from '\.([A-Za-z]{3,4})$')));
  if v_name is null or v_name !~ '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,118}\.(pdf|png|jpg|jpeg)$' then
    perform portal_private.fail(422, 'validation', 'displayName');
  end if;
  if v_mime is null or not (
       (v_mime = 'application/pdf' and v_name ~ '\.pdf$')
       or (v_mime = 'image/png' and v_name ~ '\.png$')
       or (v_mime = 'image/jpeg' and v_name ~ '\.(jpg|jpeg)$')) then
    perform portal_private.fail(422, 'validation', 'mime');
  end if;
  if coalesce(p_payload ->> 'sizeBytes', '') !~ '^[0-9]{1,7}$' then
    perform portal_private.fail(422, 'validation', 'sizeBytes');
  end if;
  v_size := (p_payload ->> 'sizeBytes')::integer;
  if v_size < 1 or v_size > 3145728 then
    perform portal_private.fail(422, 'validation', 'sizeBytes');
  end if;
  if v_sha is null or v_sha !~ '^[0-9a-f]{64}$' then
    perform portal_private.fail(422, 'validation', 'sha256');
  end if;
  if (select count(*) from portal.files f
      where f.company_id = v_request.company_id and f.request_id = v_request.id
        and f.scan_state in ('quarantined', 'clean', 'error')) >= 5 then
    perform portal_private.fail(409, 'conflict', 'file_limit');
  end if;

  insert into portal.files (company_id, request_id, uploader_id, display_name, mime, size_bytes, upload_sha256, quarantine_key)
  values (v_request.company_id, v_request.id, v_ctx.user_id, v_name, v_mime, v_size, decode(v_sha, 'hex'), v_qkey)
  returning id into v_id;
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'file.register', 'file', v_id, 'success', '{}'::jsonb);
  return portal_private.idem_finish(v_ctx, 'file.register', p_key,
    jsonb_build_object('fileId', v_id, 'quarantineKey', v_qkey, 'bucket', 'client-files'));
end;
$$;

-- Called once the bytes are in quarantine. The file stays unavailable until a scanner
-- says it is clean; if no scanner answers, it simply stays unavailable.
create or replace function api.file_uploaded(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_file portal.files%rowtype;
begin
  select * into v_file from portal.files
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'fileId') for update;
  if not found or v_file.uploader_id <> v_ctx.user_id then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_file.scan_state <> 'quarantined' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  perform portal_private.enqueue(v_file.company_id, 'file:' || v_file.id::text, 'file.scan', 'scan',
    'file.scan:' || v_file.id::text, jsonb_build_object('file_id', v_file.id), 4, v_file.request_id);
  perform portal_private.request_event(v_file.company_id, v_file.request_id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'file.uploaded', null, null, null);
  return jsonb_build_object('fileId', v_file.id, 'scanState', 'quarantined');
end;
$$;

-- An upload that failed part-way is withdrawn by its uploader.
create or replace function api.file_discard(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_file portal.files%rowtype;
begin
  select * into v_file from portal.files
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'fileId') for update;
  if not found or v_file.uploader_id <> v_ctx.user_id then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_file.scan_state <> 'quarantined' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.files set scan_state = 'deleted', deleted_at = now()
  where company_id = v_file.company_id and id = v_file.id;
  update portal.outbox_events set state = 'cancelled', updated_at = now()
  where company_id = v_file.company_id and kind = 'file.scan' and state = 'pending'
    and payload ->> 'file_id' = v_file.id::text;
  perform portal_private.audit_write(v_file.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'file.discard', 'file', v_file.id, 'success', '{}'::jsonb);
  return jsonb_build_object('fileId', v_file.id, 'scanState', 'deleted');
end;
$$;

-- Every download is authorised again here and audited. Anything that is not a clean file
-- on a request the caller may open looks exactly like a file that does not exist.
create or replace function api.file_authorise(p_ctx jsonb, p_file_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_file portal.files%rowtype;
  v_request portal.requests%rowtype;
begin
  select * into v_file from portal.files where company_id = v_ctx.company_id and id = p_file_id;
  if not found or v_file.scan_state <> 'clean' then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_request from portal.requests
  where company_id = v_file.company_id and id = v_file.request_id;
  if not found or not portal_private.file_readable(v_ctx, v_request) then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.audit_write(v_file.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'file.download', 'file', v_file.id, 'success', '{}'::jsonb);
  return jsonb_build_object('fileId', v_file.id, 'bucket', 'client-files', 'storageKey', v_file.storage_key,
    'sha256', encode(v_file.sha256, 'hex'), 'mime', v_file.mime, 'displayName', v_file.display_name,
    'sizeBytes', v_file.size_bytes);
end;
$$;

-- The gateway compares the bytes it fetched with the recorded digest before sending
-- anything. A mismatch is reported here: nothing is served and operators are alerted.
create or replace function api.file_integrity_report(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_file portal.files%rowtype;
  v_request portal.requests%rowtype;
begin
  select * into v_file from portal.files
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'fileId');
  if found then
    select * into v_request from portal.requests
    where company_id = v_file.company_id and id = v_file.request_id;
  end if;
  if v_file.id is null or v_request.id is null or not portal_private.file_readable(v_ctx, v_request) then
    perform portal_private.fail(404, 'not_found');
  end if;
  insert into portal.alerts (company_id, kind, severity, object_type, object_id, dedupe_key)
  values (v_file.company_id, 'file_integrity', 'urgent', 'file', v_file.id, 'file_integrity:' || v_file.id::text)
  on conflict (company_id, dedupe_key) do nothing;
  perform portal_private.audit_write(v_file.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'file.integrity', 'file', v_file.id, 'failed', jsonb_build_object('scan', 'mismatch'));
  return jsonb_build_object('reported', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Storage policies for the private bucket.
--
-- The web API streams with the signed-in user's own token, so these policies are a second,
-- independent check after the API's own authorisation:
--   read   exactly one clean object on a request the live session may open
--   write  exactly one quarantine object the same user registered minutes ago
--   update and delete: never. Objects are immutable; clean-up is a worker job.
-- A provider token without a live portal session matches nothing, so the bucket cannot be
-- listed or read by signing in to the identity provider directly.
-- ---------------------------------------------------------------------------
create or replace function api.storage_can_read(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t;
  v_file portal.files%rowtype;
  v_request portal.requests%rowtype;
begin
  v_ctx := portal_private.ambient_ctx();
  if v_ctx.session_id is null or p_name is null then
    return false;
  end if;
  select * into v_file from portal.files f
  where f.company_id = v_ctx.company_id and f.storage_key = p_name and f.scan_state = 'clean';
  if not found then
    return false;
  end if;
  select * into v_request from portal.requests
  where company_id = v_file.company_id and id = v_file.request_id;
  return found and portal_private.file_readable(v_ctx, v_request);
exception when others then
  return false;
end;
$$;

create or replace function api.storage_can_write(p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t;
begin
  v_ctx := portal_private.ambient_ctx();
  if v_ctx.session_id is null or p_name is null then
    return false;
  end if;
  return exists (
    select 1 from portal.files f
    where f.company_id = v_ctx.company_id and f.quarantine_key = p_name and f.uploader_id = v_ctx.user_id
      and f.scan_state = 'quarantined' and f.created_at > now() - interval '10 minutes');
exception when others then
  return false;
end;
$$;

drop policy if exists client_files_no_direct_access on storage.objects;
drop policy if exists client_files_read on storage.objects;
drop policy if exists client_files_write on storage.objects;
drop policy if exists client_files_guard_read on storage.objects;
drop policy if exists client_files_guard_write on storage.objects;
drop policy if exists client_files_guard_update on storage.objects;
drop policy if exists client_files_guard_delete on storage.objects;
drop policy if exists client_files_guard_anon on storage.objects;

create policy client_files_read on storage.objects for select to authenticated
  using (bucket_id = 'client-files' and (select api.storage_can_read(name)));
create policy client_files_write on storage.objects for insert to authenticated
  with check (bucket_id = 'client-files' and (select api.storage_can_write(name)));

-- Restrictive guards: a permissive policy added later by mistake cannot widen access.
create policy client_files_guard_read on storage.objects as restrictive for select to authenticated
  using (bucket_id <> 'client-files' or (select api.storage_can_read(name)));
create policy client_files_guard_write on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'client-files' or (select api.storage_can_write(name)));
create policy client_files_guard_update on storage.objects as restrictive for update to authenticated
  using (bucket_id <> 'client-files') with check (bucket_id <> 'client-files');
create policy client_files_guard_delete on storage.objects as restrictive for delete to authenticated
  using (bucket_id <> 'client-files');
create policy client_files_guard_anon on storage.objects as restrictive for all to anon
  using (bucket_id <> 'client-files') with check (bucket_id <> 'client-files');

-- ---------------------------------------------------------------------------
-- Audit: redacted history for the company's auditor, or across companies for an
-- operator with the audit control permission.
-- ---------------------------------------------------------------------------
create or replace function portal_private.audit_page(p_company_id uuid, p_filters jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_limit integer := portal_private.page_limit(portal_private.int_field(p_filters, 'limit', 100));
  v_before bigint;
  v_from timestamptz;
  v_to timestamptz;
  v_action text := p_filters ->> 'action';
  v_result text := p_filters ->> 'result';
  v_rows jsonb;
begin
  if coalesce(p_filters ->> 'beforeId', '') ~ '^[0-9]{1,15}$' then
    v_before := (p_filters ->> 'beforeId')::bigint;
  end if;
  if v_action is not null and v_action !~ '^[a-z_.]{1,60}$' then
    perform portal_private.fail(422, 'validation', 'action');
  end if;
  if v_result is not null and v_result not in ('success', 'denied', 'failed') then
    perform portal_private.fail(422, 'validation', 'result');
  end if;
  begin
    v_from := (p_filters ->> 'from')::timestamptz;
    v_to := (p_filters ->> 'to')::timestamptz;
  exception when others then
    perform portal_private.fail(422, 'validation', 'from');
  end;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'occurredAt', a.occurred_at, 'companyId', a.company_id, 'actor', portal_private.user_name(a.actor_id),
    'actorKind', a.actor_kind, 'action', a.action, 'objectType', a.object_type, 'objectId', a.object_id,
    'result', a.result, 'detail', a.detail, 'correlationId', a.correlation_id, 'sealed', a.seal_seq is not null)
    order by a.id desc), '[]'::jsonb)
  into v_rows
  from (
    select * from portal.audit_events e
    where (p_company_id is null or e.company_id = p_company_id)
      and (v_before is null or e.id < v_before)
      and (v_action is null or e.action like v_action || '%')
      and (v_result is null or e.result = v_result)
      and (v_from is null or e.occurred_at >= v_from)
      and (v_to is null or e.occurred_at < v_to)
      and (p_filters ->> 'objectId' is null or e.object_id = portal_private.try_uuid(p_filters ->> 'objectId'))
      and (p_filters ->> 'actorId' is null or e.actor_id = portal_private.try_uuid(p_filters ->> 'actorId'))
    order by e.id desc
    limit v_limit) a;
  return jsonb_build_object('events', v_rows, 'limit', v_limit,
    'nextBeforeId', case when jsonb_array_length(v_rows) = v_limit then (v_rows -> (v_limit - 1)) -> 'id' end);
end;
$$;

create or replace function api.audit_list(p_ctx jsonb, p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'audit.read');
  return portal_private.audit_page(v_ctx.company_id, coalesce(p_filters, '{}'::jsonb))
    || jsonb_build_object('canExport', portal_private.has_perm(v_ctx, 'audit.export'));
end;
$$;

create or replace function api.audit_verify(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'audit.read');
  return portal_private.audit_chain_check(v_ctx.company_id, 2000)
    || jsonb_build_object('unsealed', (
         select count(*) from portal.audit_events a
         where a.company_id = v_ctx.company_id and a.seal_seq is null));
end;
$$;

create or replace function api.admin_audit(p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.audit.read');
  v_company uuid := portal_private.try_uuid(p_filters ->> 'companyId');
begin
  if v_ctx.user_id is null then
    perform portal_private.fail(401, 'unauthenticated');
  end if;
  return portal_private.audit_page(v_company, coalesce(p_filters, '{}'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------
-- Exports: scoped, time-limited, authority rechecked at creation and at retrieval,
-- retrievable once. The web API turns rows into CSV and neutralises spreadsheet formulas.
-- ---------------------------------------------------------------------------
create or replace function portal_private.export_allowed(p_ctx portal_private.ctx_t, p_kind text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case p_kind
    when 'audit_csv' then 'audit.read' = any (p_ctx.permissions) and 'audit.export' = any (p_ctx.permissions)
    when 'requests_csv' then 'export.bulk' = any (p_ctx.permissions)
      and ('request.read.queue' = any (p_ctx.permissions) or 'request.read.work' = any (p_ctx.permissions))
    when 'stock_csv' then 'export.bulk' = any (p_ctx.permissions) and 'stock.read.aggregate' = any (p_ctx.permissions)
    else false end;
$$;

create or replace function api.export_create(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_kind text := p_payload ->> 'kind';
  v_from timestamptz;
  v_to timestamptz;
  v_id uuid;
  v_expires timestamptz;
begin
  if v_kind is null or v_kind not in ('audit_csv', 'requests_csv', 'stock_csv') then
    perform portal_private.fail(422, 'validation', 'kind');
  end if;
  if not portal_private.export_allowed(v_ctx, v_kind) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_existing := portal_private.idem_begin(v_ctx, 'export.create', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  begin
    v_from := coalesce((p_payload ->> 'from')::timestamptz, now() - interval '90 days');
    v_to := coalesce((p_payload ->> 'to')::timestamptz, now());
  exception when others then
    perform portal_private.fail(422, 'validation', 'from');
  end;
  if v_to <= v_from or v_to - v_from > interval '366 days' then
    perform portal_private.fail(422, 'validation', 'from');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'export.create', null, null,
    portal_private.jsonb_digest(jsonb_build_object('kind', v_kind)));
  if (select count(*) from portal.export_jobs x
      where x.company_id = v_ctx.company_id and x.requested_by = v_ctx.user_id
        and x.requested_at > now() - interval '1 hour') >= 10 then
    perform portal_private.fail(429, 'throttled');
  end if;
  insert into portal.export_jobs (company_id, kind, filters, requested_by)
  values (v_ctx.company_id, v_kind, jsonb_build_object('from', v_from, 'to', v_to), v_ctx.user_id)
  returning id, expires_at into v_id, v_expires;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'export.create', 'export', v_id, 'success', jsonb_build_object('kind', v_kind));
  return portal_private.idem_finish(v_ctx, 'export.create', p_key,
    jsonb_build_object('exportId', v_id, 'kind', v_kind, 'expiresAt', v_expires));
end;
$$;

create or replace function api.export_rows(p_ctx jsonb, p_export_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_job portal.export_jobs%rowtype;
  v_from timestamptz;
  v_to timestamptz;
  v_columns jsonb;
  v_rows jsonb;
  v_ts constant text := 'YYYY-MM-DD"T"HH24:MI:SS"Z"';
begin
  select * into v_job from portal.export_jobs
  where company_id = v_ctx.company_id and id = p_export_id for update;
  -- Someone else's export, an expired one and a used one all look the same.
  if not found or v_job.requested_by <> v_ctx.user_id or v_job.expires_at <= now()
     or v_job.retrieved_at is not null then
    perform portal_private.fail(404, 'not_found');
  end if;
  if not portal_private.export_allowed(v_ctx, v_job.kind) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_from := (v_job.filters ->> 'from')::timestamptz;
  v_to := (v_job.filters ->> 'to')::timestamptz;

  if v_job.kind = 'requests_csv' then
    v_columns := jsonb_build_array('reference', 'type', 'status', 'urgent', 'submitted_utc', 'effective_utc',
      'decided_utc', 'completed_utc', 'helpdesk_status');
    select coalesce(jsonb_agg(jsonb_build_array(
      r.reference, r.kind, r.state, r.urgent, to_char(r.submitted_at at time zone 'UTC', v_ts),
      to_char(r.effective_at at time zone 'UTC', v_ts), to_char(r.decided_at at time zone 'UTC', v_ts),
      to_char(r.completed_at at time zone 'UTC', v_ts), coalesce(r.ticket_state, 'none'))
      order by r.submitted_at desc), '[]'::jsonb)
    into v_rows
    from (
      select r0.*, tl.state as ticket_state
      from portal.requests r0
      left join portal.ticket_links tl on tl.company_id = r0.company_id and tl.request_id = r0.id
      where r0.company_id = v_ctx.company_id and r0.submitted_at >= v_from and r0.submitted_at < v_to
        and portal_private.request_visible(v_ctx, r0)
      order by r0.submitted_at desc
      limit 5000) r;
  elsif v_job.kind = 'stock_csv' then
    v_columns := jsonb_build_array('vendor', 'sku', 'product', 'model', 'source', 'status', 'contracted',
      'assignable', 'used', 'reserved', 'pending_return', 'available', 'last_verified_utc');
    select coalesce(jsonb_agg(jsonb_build_array(
      x.vendor, x.sku, x.name, x.model, x.source, x.sv ->> 'status', x.sv -> 'contracted', x.sv -> 'assignable',
      x.sv -> 'used', x.sv -> 'reserved', x.sv -> 'pendingReturn', x.sv -> 'available',
      x.sv ->> 'lastVerifiedAt') order by x.vendor, x.sku), '[]'::jsonb)
    into v_rows
    from (
      select p.vendor, p.sku, p.name, p.model, p.source,
             portal_private.stock_view(v_ctx.company_id, p, false) as sv
      from portal.products p
      where p.company_id = v_ctx.company_id and p.active
      order by p.vendor, p.sku
      limit 2000) x;
  else
    v_columns := jsonb_build_array('occurred_utc', 'actor_kind', 'actor', 'action', 'object_type', 'object_id',
      'result', 'correlation_id');
    select coalesce(jsonb_agg(jsonb_build_array(
      to_char(a.occurred_at at time zone 'UTC', v_ts), a.actor_kind, portal_private.user_name(a.actor_id),
      a.action, a.object_type, a.object_id, a.result, a.correlation_id) order by a.id desc), '[]'::jsonb)
    into v_rows
    from (
      select * from portal.audit_events e
      where e.company_id = v_ctx.company_id and e.occurred_at >= v_from and e.occurred_at < v_to
      order by e.id desc
      limit 5000) a;
  end if;

  update portal.export_jobs set retrieved_at = now(), row_count = jsonb_array_length(v_rows)
  where company_id = v_job.company_id and id = v_job.id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'export.retrieve', 'export', v_job.id, 'success',
    jsonb_build_object('kind', v_job.kind, 'rows', jsonb_array_length(v_rows)));
  return jsonb_build_object('exportId', v_job.id, 'kind', v_job.kind, 'columns', v_columns, 'rows', v_rows,
    'truncated', jsonb_array_length(v_rows) >= case when v_job.kind = 'stock_csv' then 2000 else 5000 end);
end;
$$;

-- ---------------------------------------------------------------------------
-- Retention settings and legal holds
-- ---------------------------------------------------------------------------
create or replace function api.retention_get(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'company.settings.read');
  return jsonb_build_object(
    'settings', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'category', c.category, 'retainDays', rs.retain_days, 'setBy', portal_private.user_name(rs.set_by),
        'setAt', rs.set_at) order by c.ord), '[]'::jsonb)
      from unnest(array['drafts', 'request_answers', 'attachments', 'exports', 'audit', 'stock_snapshots',
                        'import_previews', 'outbox']) with ordinality as c(category, ord)
      left join portal.retention_settings rs on rs.company_id = v_ctx.company_id and rs.category = c.category),
    'holds', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', h.id, 'scope', h.scope, 'objectId', h.object_id, 'reasonCode', h.reason_code,
        'reference', h.reference, 'placedBy', portal_private.user_name(h.placed_by), 'placedAt', h.placed_at,
        'placedByMe', h.placed_by = v_ctx.user_id, 'releasedAt', h.released_at) order by h.placed_at desc), '[]'::jsonb)
      from (select * from portal.legal_holds h0 where h0.company_id = v_ctx.company_id
            order by h0.placed_at desc limit 100) h),
    'lastPurges', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'category', pj.category, 'ranAt', pj.ran_at, 'rowsRemoved', pj.rows_removed,
        'skippedOnHold', pj.skipped_on_hold) order by pj.ran_at desc), '[]'::jsonb)
      from (select * from portal.purge_jobs p0 where p0.company_id = v_ctx.company_id
            order by p0.ran_at desc limit 20) pj),
    'canManage', portal_private.has_perm(v_ctx, 'retention.manage'));
end;
$$;

create or replace function api.retention_set(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_category text := p_payload ->> 'category';
  v_days integer;
begin
  perform portal_private.require_perm(v_ctx, 'retention.manage');
  if v_category is null or v_category not in ('drafts', 'request_answers', 'attachments', 'exports', 'audit',
      'stock_snapshots', 'import_previews', 'outbox') then
    perform portal_private.fail(422, 'validation', 'category');
  end if;
  v_days := portal_private.int_field(p_payload, 'retainDays', 3660);
  if v_days is null or v_days < 1 then
    perform portal_private.fail(422, 'validation', 'retainDays');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'retention.set', v_ctx.company_id, null,
    portal_private.jsonb_digest(jsonb_build_object('category', v_category, 'retainDays', v_days)));
  insert into portal.retention_settings (company_id, category, retain_days, set_by)
  values (v_ctx.company_id, v_category, v_days, v_ctx.user_id)
  on conflict (company_id, category) do update set
    retain_days = excluded.retain_days, set_by = excluded.set_by, set_at = now();
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'retention.set', 'company', v_ctx.company_id, 'success',
    jsonb_build_object('category', v_category, 'count', v_days));
  return jsonb_build_object('category', v_category, 'retainDays', v_days);
end;
$$;

create or replace function api.legal_hold_place(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_scope text := p_payload ->> 'scope';
  v_object uuid := portal_private.try_uuid(p_payload ->> 'objectId');
  v_reason text := coalesce(p_payload ->> 'reasonCode', '');
  v_reference text := nullif(btrim(coalesce(p_payload ->> 'reference', '')), '');
  v_id uuid;
begin
  -- Placing a hold only ever preserves data, so one authorised person is enough.
  perform portal_private.require_perm(v_ctx, 'retention.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  if v_scope is null or v_scope not in ('company', 'request', 'employee') then
    perform portal_private.fail(422, 'validation', 'scope');
  end if;
  if v_reason not in ('litigation', 'investigation', 'regulator_request', 'privacy_request', 'other') then
    perform portal_private.fail(422, 'validation', 'reasonCode');
  end if;
  if v_reference is not null and v_reference !~ '^[A-Za-z0-9 _.:#/-]{1,80}$' then
    perform portal_private.fail(422, 'validation', 'reference');
  end if;
  if v_scope = 'company' then
    v_object := null;
  elsif v_scope = 'request' and not exists (
    select 1 from portal.requests r where r.company_id = v_ctx.company_id and r.id = v_object) then
    perform portal_private.fail(404, 'not_found');
  elsif v_scope = 'employee' and not exists (
    select 1 from portal.employees e where e.company_id = v_ctx.company_id and e.id = v_object) then
    perform portal_private.fail(404, 'not_found');
  end if;
  insert into portal.legal_holds (company_id, scope, object_id, reason_code, reference, placed_by)
  values (v_ctx.company_id, v_scope, v_object, v_reason, v_reference, v_ctx.user_id)
  returning id into v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'legal_hold.place', 'legal_hold', v_id, 'success', jsonb_build_object('scope', v_scope, 'reason_code', v_reason));
  return jsonb_build_object('id', v_id, 'scope', v_scope);
end;
$$;

-- Releasing a hold lets data be deleted, so it takes a second person and a fresh proof.
create or replace function api.legal_hold_release(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_hold portal.legal_holds%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'retention.manage');
  select * into v_hold from portal.legal_holds
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'holdId') for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_hold.released_at is not null then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_hold.placed_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'legal_hold.release', v_hold.id, null,
    portal_private.jsonb_digest(jsonb_build_object('holdId', v_hold.id)));
  update portal.legal_holds set released_by = v_ctx.user_id, released_at = now()
  where company_id = v_hold.company_id and id = v_hold.id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'legal_hold.release', 'legal_hold', v_hold.id, 'success', jsonb_build_object('scope', v_hold.scope));
  return jsonb_build_object('id', v_hold.id, 'released', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Read-only vendor source (Microsoft Graph licence totals). Disabled until an operator
-- records tenant consent and a credential reference. The credential itself is never here.
-- ---------------------------------------------------------------------------
create or replace function api.stock_source_get(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_manage boolean;
begin
  v_manage := portal_private.has_perm(v_ctx, 'stock.source.manage');
  if not (v_manage or portal_private.has_perm(v_ctx, 'stock.read.detail')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return jsonb_build_object(
    'sources', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'source', ss.source, 'state', ss.state,
        'tenantRef', case when v_manage then ss.tenant_ref end,
        'secretRef', case when v_manage then ss.secret_ref end,
        'credentialVersion', ss.credential_version, 'consentRecordedAt', ss.consent_recorded_at,
        'lastSuccessAt', ss.last_success_at, 'lastErrorCode', ss.last_error_code,
        'nextRetryAt', ss.next_retry_at, 'lastSequence', ss.last_sequence) order by ss.source), '[]'::jsonb)
      from portal.stock_sources ss where ss.company_id = v_ctx.company_id),
    'snapshots', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'source', s.source, 'sequence', s.sequence, 'fetchedAt', s.fetched_at, 'state', s.state,
        'itemCount', s.item_count) order by s.created_at desc), '[]'::jsonb)
      from (select * from portal.sync_snapshots s0 where s0.company_id = v_ctx.company_id
            order by s0.created_at desc limit 10) s),
    'canManage', v_manage);
end;
$$;

create or replace function api.stock_source_set(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_state text := p_payload ->> 'state';
  v_tenant text := nullif(lower(btrim(coalesce(p_payload ->> 'tenantRef', ''))), '');
  v_secret text := nullif(btrim(coalesce(p_payload ->> 'secretRef', '')), '');
  v_consent boolean := coalesce(p_payload ->> 'consentRecorded', '') = 'true';
  v_old portal.stock_sources%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'stock.source.manage');
  if v_state is null or v_state not in ('enabled', 'disabled') then
    perform portal_private.fail(422, 'validation', 'state');
  end if;
  if v_tenant is not null and v_tenant !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform portal_private.fail(422, 'validation', 'tenantRef');
  end if;
  if v_secret is not null and v_secret !~ '^[A-Z][A-Z0-9_]{2,60}$' then
    perform portal_private.fail(422, 'validation', 'secretRef');
  end if;
  if v_state = 'enabled' and (v_tenant is null or v_secret is null or not v_consent) then
    -- Per-tenant admin consent and a credential reference come first.
    perform portal_private.fail(422, 'validation', 'consent_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'stock.source', v_ctx.company_id, null,
    portal_private.jsonb_digest(p_payload));
  select * into v_old from portal.stock_sources
  where company_id = v_ctx.company_id and source = 'graph' for update;
  insert into portal.stock_sources
    (company_id, source, state, tenant_ref, secret_ref, consent_recorded_by, consent_recorded_at)
  values
    (v_ctx.company_id, 'graph', v_state, v_tenant, v_secret,
     case when v_consent then v_ctx.user_id end, case when v_consent then now() end)
  on conflict (company_id, source) do update set
    state = excluded.state, tenant_ref = excluded.tenant_ref, secret_ref = excluded.secret_ref,
    -- A different tenant or credential starts a new token cache and a new sequence.
    credential_version = portal.stock_sources.credential_version
      + case when portal.stock_sources.tenant_ref is distinct from excluded.tenant_ref
               or portal.stock_sources.secret_ref is distinct from excluded.secret_ref then 1 else 0 end,
    consent_recorded_by = coalesce(excluded.consent_recorded_by, portal.stock_sources.consent_recorded_by),
    consent_recorded_at = coalesce(excluded.consent_recorded_at, portal.stock_sources.consent_recorded_at),
    last_error_code = null, next_retry_at = null, updated_at = now();
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'stock.source', 'company', v_ctx.company_id, 'success',
    jsonb_build_object('source', 'graph', 'state', v_state, 'from', coalesce(v_old.state, 'none')));
  return jsonb_build_object('source', 'graph', 'state', v_state);
end;
$$;

call portal_private.apply_function_security();
