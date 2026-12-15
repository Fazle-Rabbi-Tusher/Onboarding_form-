-- =============================================================================
-- 20261214101500_worker_sweep.sql
-- Scheduled housekeeping: urgent escalation, portal cutoffs for leavers, overdue and
-- stale-data alerts, expiry, retention with legal holds, storage clean-up and the
-- tamper-evident audit seal.
--
-- The sweep walks companies one at a time and scopes itself to each in turn, so the
-- tenant policies stay in force even for cross-company housekeeping.
-- =============================================================================

grant update (updated_at) on portal.companies to portal_job_definer;
create policy companies_job_lock on portal.companies for update to portal_job_definer
  using (id = (select portal_private.job_company()))
  with check (id = (select portal_private.job_company()));
grant update on portal.request_revisions, portal.request_lines to portal_job_definer;
-- The retention purge locates the revisions of closed requests and skips those already
-- emptied, so it has to read these three columns (still confined to the job's company by the
-- tenant_job policy). Without this the whole daily sweep is refused.
grant select (company_id, request_id, answers) on portal.request_revisions to portal_job_definer;
grant delete on portal.sync_snapshots to portal_job_definer;

-- Answers are immutable. The single exception is redaction by the retention purge, which
-- may only empty them: the answers hash and every other column stay as evidence.
create or replace function portal_private.revision_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(current_setting('portal.retention_purge', true), '') = 'on'
     and new.answers = '{}'::jsonb
     and new.company_id = old.company_id and new.request_id = old.request_id and new.revision = old.revision
     and new.form_version = old.form_version and new.schema_hash = old.schema_hash
     and new.answers_hash = old.answers_hash and new.created_by = old.created_by
     and new.created_at = old.created_at then
    new.change_reason := null;
    return new;
  end if;
  raise exception using errcode = 'PT409', message = 'immutable_record';
end;
$$;
drop trigger request_revisions_immutable on portal.request_revisions;
create trigger request_revisions_immutable before update on portal.request_revisions
  for each row execute function portal_private.revision_guard();

-- ---------------------------------------------------------------------------
-- Portal access for a leaver, revoked at the cutoff without waiting for a person
-- ---------------------------------------------------------------------------
create or replace function portal_private.job_portal_cutoff(p_request portal.requests)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_email text;
  v_user uuid;
begin
  if p_request.subject_employee_id is null then
    return false;
  end if;
  select lower(e.work_email) into v_email from portal.employees e
  where e.company_id = p_request.company_id and e.id = p_request.subject_employee_id;
  if v_email is null then
    return false;
  end if;
  select m.user_id into v_user
  from portal.memberships m
  join portal_private.profiles p on p.user_id = m.user_id
  where m.company_id = p_request.company_id and m.state <> 'disabled' and p.email_norm = v_email;
  if not found then
    return false;
  end if;
  -- Same lock the administration functions take, so the last administrator is never lost
  -- to a race.
  perform 1 from portal.companies c where c.id = p_request.company_id for update;
  if exists (
       select 1 from portal.membership_roles r
       where r.company_id = p_request.company_id and r.user_id = v_user and r.role = 'company_admin')
     and not exists (
       select 1 from portal.memberships m
       join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
       where m.company_id = p_request.company_id and m.state = 'active' and r.role = 'company_admin'
         and m.user_id <> v_user) then
    perform portal_private.job_alert(p_request.company_id, 'cutoff_overdue', 'urgent', 'request', p_request.id,
      'portal_cutoff_last_admin:' || p_request.id::text);
    return false;
  end if;
  update portal.memberships set state = 'disabled', disabled_at = now(), disabled_by = null
  where company_id = p_request.company_id and user_id = v_user;
  delete from portal_private.sessions s
  where s.user_id = v_user and s.active_company_id = p_request.company_id;
  update portal.invitations set state = 'revoked', token_digest = null, revoked_at = now()
  where company_id = p_request.company_id and email_norm = v_email
    and state in ('pending_review', 'pending_identity', 'pending', 'sent');
  perform portal_private.request_event(p_request.company_id, p_request.id, null, 'system',
    'portal.access_revoked', null, null, p_request.revision);
  perform portal_private.audit_write(p_request.company_id, null, 'worker', 'member.disable', 'membership',
    v_user, 'success', jsonb_build_object('reason_code', 'offboarded'));
  return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- Retention. One category for one company. Rows under a legal hold are left alone.
-- ---------------------------------------------------------------------------
create or replace function portal_private.retention_purge(p_company_id uuid, p_category text, p_days integer)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_cutoff timestamptz := now() - make_interval(days => p_days);
  v_removed integer := 0;
  v_skipped integer := 0;
begin
  if p_category = 'drafts' then
    delete from portal.drafts d where d.company_id = p_company_id and d.updated_at < v_cutoff;
    get diagnostics v_removed = row_count;

  elsif p_category = 'request_answers' then
    -- Closed requests keep their reference, states, decisions and evidence; the HR answers
    -- and the person's name are removed.
    select count(*) into v_skipped
    from portal.requests r
    where r.company_id = p_company_id and r.state in ('completed', 'cancelled', 'rejected')
      and coalesce(r.completed_at, r.cancelled_at, r.decided_at, r.updated_at) < v_cutoff
      and exists (
        select 1 from portal.legal_holds h
        where h.company_id = r.company_id and h.released_at is null
          and ((h.scope = 'request' and h.object_id = r.id)
               or (h.scope = 'employee' and h.object_id = r.subject_employee_id)));
    perform set_config('portal.retention_purge', 'on', true);
    with closed as (
      select r.id from portal.requests r
      where r.company_id = p_company_id and r.state in ('completed', 'cancelled', 'rejected')
        and coalesce(r.completed_at, r.cancelled_at, r.decided_at, r.updated_at) < v_cutoff
        and not exists (
          select 1 from portal.legal_holds h
          where h.company_id = r.company_id and h.released_at is null
            and ((h.scope = 'request' and h.object_id = r.id)
                 or (h.scope = 'employee' and h.object_id = r.subject_employee_id)))
    ), redacted as (
      update portal.request_revisions v set answers = '{}'::jsonb
      from closed c
      where v.company_id = p_company_id and v.request_id = c.id and v.answers <> '{}'::jsonb
      returning v.request_id
    )
    select count(distinct request_id) into v_removed from redacted;
    perform set_config('portal.retention_purge', 'off', true);
    update portal.requests r set subject_label = null
    where r.company_id = p_company_id and r.subject_label is not null
      and r.state in ('completed', 'cancelled', 'rejected')
      and not exists (
        select 1 from portal.request_revisions v
        where v.company_id = r.company_id and v.request_id = r.id and v.answers <> '{}'::jsonb);
    update portal.request_lines l set resource_label = null
    where l.company_id = p_company_id and l.resource_label is not null
      and not exists (
        select 1 from portal.request_revisions v
        where v.company_id = l.company_id and v.request_id = l.request_id and v.answers <> '{}'::jsonb);

  elsif p_category = 'attachments' then
    select count(*) into v_skipped
    from portal.files f
    join portal.requests r on r.company_id = f.company_id and r.id = f.request_id
    where f.company_id = p_company_id and f.scan_state <> 'deleted' and f.created_at < v_cutoff
      and r.state in ('completed', 'cancelled', 'rejected')
      and exists (
        select 1 from portal.legal_holds h
        where h.company_id = r.company_id and h.released_at is null
          and ((h.scope = 'request' and h.object_id = r.id)
               or (h.scope = 'employee' and h.object_id = r.subject_employee_id)));
    -- The object bytes are removed by the storage clean-up once the row says deleted.
    update portal.files f set scan_state = 'deleted', deleted_at = now()
    from portal.requests r
    where r.company_id = f.company_id and r.id = f.request_id
      and f.company_id = p_company_id and f.scan_state <> 'deleted' and f.created_at < v_cutoff
      and r.state in ('completed', 'cancelled', 'rejected')
      and not exists (
        select 1 from portal.legal_holds h
        where h.company_id = r.company_id and h.released_at is null
          and ((h.scope = 'request' and h.object_id = r.id)
               or (h.scope = 'employee' and h.object_id = r.subject_employee_id)));
    get diagnostics v_removed = row_count;

  elsif p_category = 'exports' then
    delete from portal.export_jobs x where x.company_id = p_company_id and x.requested_at < v_cutoff;
    get diagnostics v_removed = row_count;

  elsif p_category = 'audit' then
    -- Only rows already sealed into the chain, so the seal still proves what was removed.
    perform set_config('portal.audit_purge', 'on', true);
    delete from portal.audit_events a
    where a.company_id = p_company_id and a.occurred_at < v_cutoff and a.seal_seq is not null;
    get diagnostics v_removed = row_count;
    perform set_config('portal.audit_purge', 'off', true);

  elsif p_category = 'stock_snapshots' then
    delete from portal.sync_snapshots s where s.company_id = p_company_id and s.created_at < v_cutoff;
    get diagnostics v_removed = row_count;

  elsif p_category = 'import_previews' then
    delete from portal.import_batches b
    where b.company_id = p_company_id and b.state <> 'previewed' and b.created_at < v_cutoff;
    get diagnostics v_removed = row_count;

  elsif p_category = 'outbox' then
    delete from portal.outbox_events e
    where e.company_id = p_company_id and e.state in ('delivered', 'superseded', 'cancelled')
      and e.updated_at < v_cutoff;
    get diagnostics v_removed = row_count;
  else
    return 0;
  end if;

  insert into portal.purge_jobs (company_id, category, cutoff, rows_removed, skipped_on_hold)
  values (p_company_id, p_category, v_cutoff, v_removed, v_skipped);
  if v_removed > 0 or v_skipped > 0 then
    perform portal_private.audit_write(p_company_id, null, 'worker', 'retention.purge', 'company', p_company_id,
      'success', jsonb_build_object('category', p_category, 'count', v_removed));
  end if;
  return v_removed;
end;
$$;

-- ---------------------------------------------------------------------------
-- Sweep
-- ---------------------------------------------------------------------------
create or replace function worker_api.sweep(p_scope text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company portal.companies%rowtype;
  v_request portal.requests%rowtype;
  v_alert portal.alerts%rowtype;
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_row record;
  v_n integer;
  v_escalated integer := 0;
  v_cutoffs integer := 0;
  v_expired integer := 0;
  v_stale integer := 0;
  v_purged integer := 0;
  v_reminders integer := 0;
begin
  if p_scope is null or p_scope not in ('minute', 'hourly', 'daily') then
    perform portal_private.fail(422, 'validation', 'scope');
  end if;

  if p_scope = 'minute' then
    -- 1. Urgent requests nobody acknowledged in time are escalated once.
    for v_alert in
      select * from portal.alerts a
      where a.kind = 'urgent_unacknowledged' and a.state = 'open' and a.due_at <= now() and a.escalated_at is null
      order by a.due_at limit 100
      for update skip locked
    loop
      perform portal_private.job_scope(v_alert.company_id);
      update portal.alerts set escalated_at = now() where company_id = v_alert.company_id and id = v_alert.id;
      select * into v_request from portal.requests
      where company_id = v_alert.company_id and id = v_alert.object_id;
      if found and v_request.acknowledged_at is null
         and v_request.state in ('submitted', 'approved', 'in_progress') then
        perform portal_private.enqueue(v_request.company_id, 'alert:' || v_request.id::text, 'alert.escalate',
          'escalate', 'alert.escalate:' || v_request.id::text,
          jsonb_build_object('request_id', v_request.id, 'revision', v_request.revision), 1,
          v_request.id, v_request.revision);
        perform portal_private.request_event(v_request.company_id, v_request.id, null, 'system',
          'alert.escalated', null, null, v_request.revision);
        perform portal_private.audit_write(v_request.company_id, null, 'worker', 'alert.escalate', 'request',
          v_request.id, 'success', jsonb_build_object('kind', 'urgent_unacknowledged'));
        v_escalated := v_escalated + 1;
      end if;
    end loop;

    for v_company in select * from portal.companies c where c.state in ('setup', 'active', 'suspended') order by c.id loop
      perform portal_private.job_scope(v_company.id);

      -- 2. Leavers whose cutoff has passed.
      if v_company.state = 'active' then
        for v_row in
          select r.id from portal.requests r
          where r.company_id = v_company.id and r.kind = 'offboard' and r.state in ('approved', 'in_progress')
            and r.effective_at <= now()
          order by r.effective_at limit 50
        loop
          select * into v_request from portal.requests
          where company_id = v_company.id and id = v_row.id for update;
          continue when v_request.state not in ('approved', 'in_progress');
          if exists (
            select 1 from portal.tasks t
            where t.company_id = v_company.id and t.request_id = v_request.id and t.revision = v_request.revision
              and t.code = 'portal.access' and t.state = 'pending') then
            if portal_private.job_portal_cutoff(v_request) then
              update portal.tasks set
                state = 'done', evidence_note = 'Revoked by the portal at the cutoff time',
                resolved_at = now(), resolved_by_system = true
              where company_id = v_company.id and request_id = v_request.id and revision = v_request.revision
                and code = 'portal.access' and state = 'pending';
              v_cutoffs := v_cutoffs + 1;
            end if;
          end if;
          -- The portal cannot remove access to client systems. It can say loudly that the
          -- time has passed and the work is not evidenced.
          if v_request.effective_at < now() - interval '30 minutes' and (
               v_request.state = 'approved'
               or exists (
                 select 1 from portal.tasks t
                 where t.company_id = v_company.id and t.request_id = v_request.id and t.revision = v_request.revision
                   and t.timing = 'at_effective' and t.state in ('pending', 'blocked'))) then
            perform portal_private.job_alert(v_company.id, 'cutoff_overdue', 'urgent', 'request', v_request.id,
              'cutoff_overdue:' || v_request.id::text);
          end if;
        end loop;
      end if;

      -- 3. Invitations past their 24 hours.
      update portal.invitations set state = 'expired', token_digest = null
      where company_id = v_company.id and state in ('pending', 'sent') and expires_at < now();
      get diagnostics v_n = row_count;
      v_expired := v_expired + v_n;
    end loop;

    update portal_private.support_grants set state = 'expired'
    where state = 'approved' and expires_at <= now();

    -- 4. Work that should have left by now.
    for v_row in
      select e.company_id, bool_or(e.priority = 1) as urgent
      from portal.outbox_events e
      join portal.companies c on c.id = e.company_id
      where e.state = 'pending' and e.available_at < now() - interval '15 minutes'
        and c.state in ('setup', 'active') and not c.delivery_paused
        and coalesce(e.last_error_code, '') <> 'mapping_unavailable'
      group by e.company_id
    loop
      perform portal_private.job_alert(v_row.company_id, 'job_overdue',
        case when v_row.urgent then 'urgent' else 'warning' end, null, null, 'job_overdue');
    end loop;
    update portal.alerts a set state = 'resolved', resolved_at = now()
    where a.kind = 'job_overdue' and a.state <> 'resolved'
      and not exists (
        select 1 from portal.outbox_events e
        where e.company_id = a.company_id and e.state = 'pending'
          and e.available_at < now() - interval '15 minutes');
  end if;

  if p_scope = 'hourly' then
    for v_company in select * from portal.companies c where c.state in ('setup', 'active', 'suspended') order by c.id loop
      perform portal_private.job_scope(v_company.id);

      -- Counts nobody has verified recently block new reservations; tell someone.
      for v_product in
        select * from portal.products p
        where p.company_id = v_company.id and p.active and p.model = 'seat'
      loop
        select * into v_stock from portal.stock s
        where s.company_id = v_company.id and s.product_id = v_product.id;
        if found and portal_private.stock_status(v_stock, v_product, v_company.stock_freshness_days) = 'stale' then
          perform portal_private.job_alert(v_company.id, 'stock_stale', 'warning', 'product', v_product.id,
            'stock_stale:' || v_product.id::text);
          v_stale := v_stale + 1;
        end if;
      end loop;

      delete from portal.import_batches b
      where b.company_id = v_company.id and b.state = 'previewed' and b.expires_at < now();
      delete from portal.drafts d where d.company_id = v_company.id and d.expires_at < now();
      delete from portal.idempotency_keys k where k.company_id = v_company.id and k.expires_at < now();
      delete from portal.export_jobs x where x.company_id = v_company.id and x.expires_at < now() - interval '1 day';

      -- Uploads that were registered but never scanned.
      update portal.files f set scan_state = 'deleted', deleted_at = now()
      where f.company_id = v_company.id and f.scan_state = 'quarantined' and f.created_at < now() - interval '24 hours'
        and not exists (
          select 1 from portal.outbox_events e
          where e.company_id = f.company_id and e.kind = 'file.scan' and e.state in ('pending', 'claimed')
            and e.payload ->> 'file_id' = f.id::text);

      -- Read-only vendor sync, when a source is enabled and due.
      if v_company.state = 'active' and exists (
        select 1 from portal.stock_sources ss
        where ss.company_id = v_company.id and ss.state = 'enabled'
          and (ss.last_success_at is null or ss.last_success_at < now() - interval '6 hours')
          and (ss.next_retry_at is null or ss.next_retry_at <= now())) then
        perform portal_private.enqueue(v_company.id, 'stock:' || v_company.id::text, 'stock.sync', 'scheduled',
          'stock.sync:' || to_char(now(), 'YYYYMMDDHH24'), jsonb_build_object('source', 'graph'), 6);
      end if;
    end loop;

    delete from portal_private.sessions s
    where s.absolute_expires_at < now() - interval '30 days'
       or s.revoked_at < now() - interval '30 days'
       or (s.stage <> 'active' and s.idle_expires_at < now() - interval '1 day');
    delete from portal_private.action_proofs p where p.consumed_at is null and p.expires_at < now() - interval '1 hour';
    delete from portal_private.throttle_counters t
    where t.window_start < now() - interval '1 day' and (t.blocked_until is null or t.blocked_until < now());
  end if;

  if p_scope = 'daily' then
    for v_company in select * from portal.companies c where c.state in ('active', 'suspended') order by c.id loop
      perform portal_private.job_scope(v_company.id);

      -- Monthly reminder to reconcile products that have no automatic source.
      if v_company.state = 'active' and exists (
        select 1 from portal.products p
        where p.company_id = v_company.id and p.active and p.model = 'seat' and p.source in ('manual', 'csv')) then
        if portal_private.enqueue(v_company.id, 'reminder:' || v_company.id::text, 'reminder.reconcile', 'monthly',
             'reminder.reconcile:' || to_char(now() at time zone v_company.timezone, 'YYYYMM'),
             '{}'::jsonb, 7) is not null then
          v_reminders := v_reminders + 1;
        end if;
      end if;

      -- Retention runs only where a period has been configured, and never over a
      -- company-wide legal hold.
      if exists (
        select 1 from portal.legal_holds h
        where h.company_id = v_company.id and h.scope = 'company' and h.released_at is null) then
        insert into portal.purge_jobs (company_id, category, cutoff, rows_removed, skipped_on_hold)
        values (v_company.id, 'all', now(), 0, 1);
      else
        for v_row in
          select rs.category, rs.retain_days from portal.retention_settings rs
          where rs.company_id = v_company.id order by rs.category
        loop
          v_purged := v_purged + portal_private.retention_purge(v_company.id, v_row.category, v_row.retain_days);
        end loop;
      end if;
    end loop;
  end if;

  return jsonb_build_object('scope', p_scope, 'escalated', v_escalated, 'portalCutoffs', v_cutoffs,
    'invitationsExpired', v_expired, 'staleProducts', v_stale, 'purged', v_purged, 'reminders', v_reminders);
end;
$$;

-- ---------------------------------------------------------------------------
-- Storage clean-up: the worker removes bytes, the database records that it did
-- ---------------------------------------------------------------------------
create or replace function worker_api.storage_cleanup_list(p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_company record;
  v_out jsonb := '[]'::jsonb;
  v_part jsonb;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
begin
  for v_company in select c.id from portal.companies c order by c.id loop
    exit when jsonb_array_length(v_out) >= v_limit;
    perform portal_private.job_scope(v_company.id);
    select coalesce(jsonb_agg(jsonb_build_object(
      'fileId', f.id, 'companyId', f.company_id,
      'quarantineKey', case when f.quarantine_removed_at is null then f.quarantine_key end,
      'objectKey', case when f.scan_state = 'deleted' and f.object_removed_at is null then f.storage_key end)), '[]'::jsonb)
    into v_part
    from (
      select * from portal.files f0
      where f0.company_id = v_company.id
        and ((f0.quarantine_removed_at is null and f0.scan_state in ('clean', 'infected', 'deleted'))
             or (f0.scan_state = 'deleted' and f0.storage_key is not null and f0.object_removed_at is null))
      order by f0.created_at
      limit v_limit) f;
    v_out := v_out || v_part;
  end loop;
  return v_out;
end;
$$;

create or replace function worker_api.storage_cleanup_done(
  p_company_id uuid, p_file_id uuid, p_quarantine_removed boolean, p_object_removed boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform portal_private.job_scope(p_company_id);
  update portal.files set
    quarantine_removed_at = case when coalesce(p_quarantine_removed, false) and scan_state in ('clean', 'infected', 'deleted')
                                 then coalesce(quarantine_removed_at, now()) else quarantine_removed_at end,
    object_removed_at = case when coalesce(p_object_removed, false) and scan_state = 'deleted'
                             then coalesce(object_removed_at, now()) else object_removed_at end
  where company_id = p_company_id and id = p_file_id;
  return jsonb_build_object('updated', found);
end;
$$;

-- ---------------------------------------------------------------------------
-- Audit seal: each company's events are chained by hash in the order they are sealed.
-- Changing or removing a sealed row afterwards breaks every later hash.
-- ---------------------------------------------------------------------------
create or replace function portal_private.audit_canonical(p_row portal.audit_events)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select convert_to(jsonb_build_array(
    p_row.id, p_row.company_id,
    to_char(p_row.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    p_row.actor_id, p_row.actor_kind, p_row.action, p_row.object_type, p_row.object_id, p_row.result,
    p_row.correlation_id, p_row.detail)::text, 'UTF8');
$$;

create or replace function worker_api.audit_seal(p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_zero constant uuid := '00000000-0000-0000-0000-000000000000';
  v_chain uuid;
  v_head portal.audit_chain_heads%rowtype;
  v_row portal.audit_events%rowtype;
  v_hash bytea;
  v_sealed integer := 0;
  v_heads jsonb := '[]'::jsonb;
  v_limit integer := least(greatest(coalesce(p_limit, 500), 1), 2000);
begin
  for v_chain in
    select distinct coalesce(a.company_id, v_zero) from portal.audit_events a where a.seal_seq is null limit 200
  loop
    insert into portal.audit_chain_heads (chain_id) values (v_chain) on conflict (chain_id) do nothing;
    select * into v_head from portal.audit_chain_heads where chain_id = v_chain for update;
    for v_row in
      select * from portal.audit_events a
      where a.seal_seq is null and coalesce(a.company_id, v_zero) = v_chain
        -- Leave the newest few seconds: a transaction that started earlier may still commit.
        and a.occurred_at < now() - interval '5 seconds'
      order by a.id
      limit v_limit
    loop
      v_hash := sha256(v_head.last_hash || portal_private.audit_canonical(v_row));
      update portal.audit_events set
        seal_seq = v_head.last_seal_seq + 1, prev_hash = v_head.last_hash, row_hash = v_hash
      where id = v_row.id;
      v_head.last_seal_seq := v_head.last_seal_seq + 1;
      v_head.last_hash := v_hash;
      v_sealed := v_sealed + 1;
    end loop;
    update portal.audit_chain_heads set
      last_seal_seq = v_head.last_seal_seq, last_hash = v_head.last_hash, sealed_at = now()
    where chain_id = v_chain;
    -- Chain heads are safe to copy to separately protected storage: they contain no data.
    v_heads := v_heads || jsonb_build_array(jsonb_build_object(
      'chainId', v_chain, 'seq', v_head.last_seal_seq, 'hash', encode(v_head.last_hash, 'hex')));
  end loop;
  return jsonb_build_object('sealed', v_sealed, 'heads', v_heads);
end;
$$;

-- Recomputes a stretch of one chain. Used by auditors (through api.audit_verify) and by the
-- restore drill.
create or replace function portal_private.audit_chain_check(p_chain uuid, p_limit integer)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_zero constant uuid := '00000000-0000-0000-0000-000000000000';
  v_row portal.audit_events%rowtype;
  v_prev bytea;
  v_expected_seq bigint;
  v_checked integer := 0;
  v_head portal.audit_chain_heads%rowtype;
begin
  for v_row in
    select * from (
      select * from portal.audit_events a
      where coalesce(a.company_id, v_zero) = p_chain and a.seal_seq is not null
      order by a.seal_seq desc
      limit least(greatest(coalesce(p_limit, 500), 1), 5000)) recent
    order by seal_seq
  loop
    if v_expected_seq is not null and (v_row.seal_seq <> v_expected_seq or v_row.prev_hash is distinct from v_prev) then
      return jsonb_build_object('ok', false, 'checked', v_checked, 'firstBadSeq', v_row.seal_seq, 'reason', 'broken_link');
    end if;
    if v_row.row_hash is distinct from sha256(v_row.prev_hash || portal_private.audit_canonical(v_row)) then
      return jsonb_build_object('ok', false, 'checked', v_checked, 'firstBadSeq', v_row.seal_seq, 'reason', 'row_changed');
    end if;
    v_prev := v_row.row_hash;
    v_expected_seq := v_row.seal_seq + 1;
    v_checked := v_checked + 1;
  end loop;
  select * into v_head from portal.audit_chain_heads where chain_id = p_chain;
  if v_checked > 0 and found and (v_head.last_seal_seq <> v_expected_seq - 1 or v_head.last_hash is distinct from v_prev) then
    return jsonb_build_object('ok', false, 'checked', v_checked, 'firstBadSeq', v_expected_seq - 1, 'reason', 'head_mismatch');
  end if;
  return jsonb_build_object('ok', true, 'checked', v_checked, 'headSeq', v_head.last_seal_seq,
    'headHash', encode(coalesce(v_head.last_hash, '\x'::bytea), 'hex'));
end;
$$;

-- ---------------------------------------------------------------------------
-- Watchdog. Runs inside the database on its own schedule, so it still works when the
-- workers do not: if queued work is overdue and no worker has finished recently, every
-- affected company gets a visible alert.
-- ---------------------------------------------------------------------------
create or replace function portal_private.watchdog()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_row record;
  v_n integer := 0;
begin
  if exists (
    select 1 from portal_private.worker_state w
    where w.name = 'delivery' and w.last_finished_at > now() - interval '10 minutes') then
    update portal.alerts set state = 'resolved', resolved_at = now()
    where kind = 'worker_failure' and state <> 'resolved';
    return 0;
  end if;
  for v_row in
    select e.company_id, bool_or(e.priority = 1) as urgent
    from portal.outbox_events e
    join portal.companies c on c.id = e.company_id
    where e.state = 'pending' and e.available_at < now() - interval '10 minutes'
      and c.state in ('setup', 'active') and not c.delivery_paused
    group by e.company_id
  loop
    insert into portal.alerts (company_id, kind, severity, dedupe_key)
    values (v_row.company_id, 'worker_failure', case when v_row.urgent then 'urgent' else 'warning' end, 'worker_failure')
    on conflict (company_id, dedupe_key) do update set
      state = 'open', severity = excluded.severity, created_at = now(),
      acknowledged_by = null, acknowledged_at = null, resolved_by = null, resolved_at = null
    where portal.alerts.state = 'resolved';
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

call portal_private.apply_function_security();
