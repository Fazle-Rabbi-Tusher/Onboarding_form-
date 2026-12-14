-- =============================================================================
-- 20261214101400_worker_delivery.sql
-- The delivery side of the outbox. Workers call these functions as role portal_worker and
-- do the network I/O between calls, so no database lock is ever held during a send.
--
--   claim     pick ordered work fairly across companies, with a lease and a fencing token
--   begin     re-check current state under lock, return the minimum the adapter needs
--   complete  record the outcome; a stale fence is ignored
--   reap      a lease that expired after a possible ticket creation is "unknown", not retried
--   reconcile look an uncertain ticket up by reference before anything is sent again
--
-- Each call is confined to the company of the event it is handling.
-- =============================================================================

alter table portal.alerts drop constraint alerts_kind_check;
alter table portal.alerts add constraint alerts_kind_check check (kind in (
  'urgent_unacknowledged', 'delivery_ambiguous', 'delivery_failed', 'job_overdue', 'worker_failure',
  'stock_stale', 'stock_disputed', 'sync_failed', 'cutoff_overdue', 'mapping_changed',
  'cross_company_denied', 'identity_unresolved', 'scanner_unavailable', 'queue_backlog', 'file_integrity'));

alter table portal.files
  add column quarantine_removed_at timestamptz,
  add column object_removed_at timestamptz;

-- The stand-in helpdesk must be able to show a duplicate if the portal ever sent one.
alter table portal.mock_tickets drop constraint mock_tickets_company_id_reference_key;
create index mock_tickets_reference on portal.mock_tickets (company_id, reference);

grant select, update on portal.tasks to portal_job_definer;
grant select on portal.request_requirements, portal.membership_authorities, portal.assignments to portal_job_definer;
grant update on portal.memberships to portal_job_definer;
grant select on portal_private.factor_bindings, portal_private.operators, portal_private.operator_permissions
  to portal_job_definer;
create policy bindings_job_read on portal_private.factor_bindings for select to portal_job_definer using (true);
create policy operators_job_read on portal_private.operators for select to portal_job_definer using (true);
create policy operator_permissions_job_read on portal_private.operator_permissions for select to portal_job_definer
  using (true);
create policy memberships_job_update on portal.memberships for update to portal_job_definer
  using (company_id = (select portal_private.job_company()))
  with check (company_id = (select portal_private.job_company()));
create policy membership_authorities_job on portal.membership_authorities for select to portal_job_definer
  using (company_id = (select portal_private.job_company()));

-- ---------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------
create or replace function portal_private.job_scope(p_company_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform set_config('portal.job_company', p_company_id::text, true);
end;
$$;

create or replace function portal_private.safe_code(p_code text, p_default text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when p_code ~ '^[a-z0-9_.]{2,60}$' then p_code else p_default end;
$$;

create or replace function portal_private.job_alert(
  p_company_id uuid, p_kind text, p_severity text, p_object_type text, p_object_id uuid, p_dedupe text,
  p_due_at timestamptz default null)
returns void
language sql
set search_path = ''
as $$
  insert into portal.alerts (company_id, kind, severity, object_type, object_id, dedupe_key, due_at)
  values (p_company_id, p_kind, p_severity, p_object_type, p_object_id, p_dedupe, p_due_at)
  on conflict (company_id, dedupe_key) do update set
    state = 'open', severity = excluded.severity, created_at = now(), due_at = excluded.due_at,
    escalated_at = null, acknowledged_by = null, acknowledged_at = null, resolved_by = null, resolved_at = null
  where portal.alerts.state = 'resolved';
$$;

create or replace function portal_private.job_item(
  p_company_id uuid, p_kind text, p_request_id uuid, p_event_id uuid, p_product_id uuid, p_dedupe text)
returns void
language sql
set search_path = ''
as $$
  insert into portal.reconciliation_items (company_id, kind, request_id, event_id, product_id, dedupe_key)
  values (p_company_id, p_kind, p_request_id, p_event_id, p_product_id, p_dedupe)
  on conflict (company_id, dedupe_key) do nothing;
$$;

-- Bounded exponential backoff with jitter: 15 s doubling to 30 min, plus up to 25 %.
create or replace function portal_private.job_backoff(p_attempts integer)
returns interval
language sql
volatile
set search_path = ''
as $$
  select make_interval(secs =>
    least(1800, 15 * power(2, least(greatest(coalesce(p_attempts, 1), 1), 8) - 1)) * (1 + random() * 0.25));
$$;

create or replace function portal_private.job_finish(
  p_event portal.outbox_events, p_state text, p_outcome text, p_error text,
  p_available_at timestamptz default null)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update portal.outbox_events set
    state = p_state, lease_until = null, lease_owner = null, last_error_code = p_error,
    available_at = coalesce(p_available_at, available_at),
    delivered_at = case when p_state = 'delivered' then now() else delivered_at end,
    updated_at = now()
  where id = p_event.id;
  update portal.delivery_attempts set finished_at = now(), outcome = p_outcome, error_code = p_error
  where event_id = p_event.id and attempt = p_event.fence and finished_at is null;
end;
$$;

create or replace function portal_private.job_retry_or_fail(
  p_event portal.outbox_events, p_outcome text, p_error text)
returns text
language plpgsql
set search_path = ''
as $$
begin
  if p_event.attempts >= p_event.max_attempts then
    perform portal_private.job_finish(p_event, 'failed', 'failed', p_error);
    return 'failed';
  end if;
  perform portal_private.job_finish(p_event, 'pending', p_outcome, p_error,
    now() + portal_private.job_backoff(p_event.attempts));
  return 'pending';
end;
$$;

-- Loads an event for a worker that still holds its fencing token. The request row is locked
-- first, in the same order every user transition uses, so the two can never deadlock.
create or replace function portal_private.job_load(p_event_id uuid, p_fence bigint)
returns portal.outbox_events
language plpgsql
set search_path = ''
as $$
declare
  v_event portal.outbox_events%rowtype;
begin
  select * into v_event from portal.outbox_events where id = p_event_id;
  if not found then
    return null;
  end if;
  perform portal_private.job_scope(v_event.company_id);
  if v_event.request_id is not null then
    perform 1 from portal.requests r
    where r.company_id = v_event.company_id and r.id = v_event.request_id for update;
  end if;
  select * into v_event from portal.outbox_events where id = p_event_id for update;
  if v_event.state <> 'claimed' or v_event.fence <> p_fence then
    return null;
  end if;
  return v_event;
end;
$$;

create or replace function portal_private.job_role_users(p_company_id uuid, p_role text)
returns uuid[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(r.user_id), array[]::uuid[])
  from portal.membership_roles r
  join portal.memberships m on m.company_id = r.company_id and m.user_id = r.user_id and m.state = 'active'
  where r.company_id = p_company_id and r.role = p_role;
$$;

create or replace function portal_private.job_authority_users(p_company_id uuid, p_authority text)
returns uuid[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(a.user_id), array[]::uuid[])
  from portal.membership_authorities a
  join portal.memberships m on m.company_id = a.company_id and m.user_id = a.user_id and m.state = 'active'
  where a.company_id = p_company_id and a.authority = p_authority
    and (a.expires_at is null or a.expires_at > now());
$$;

-- Addresses are resolved when the message is about to leave, never stored in the queue.
create or replace function portal_private.job_recipients(p_company_id uuid, p_user_ids uuid[])
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('email', x.email_norm, 'name', x.display_name) order by x.email_norm), '[]'::jsonb)
  from (
    select p.email_norm, p.display_name
    from portal_private.profiles p
    join portal.memberships m on m.user_id = p.user_id and m.company_id = p_company_id and m.state = 'active'
    where p.user_id = any (p_user_ids) and p.disabled_at is null
    order by p.email_norm
    limit 25) x;
$$;

create or replace function portal_private.job_message(p_request portal.requests, p_company portal.companies)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'requestId', p_request.id, 'reference', p_request.reference, 'category', p_request.kind,
    'urgent', p_request.urgent, 'state', p_request.state, 'revision', p_request.revision,
    'effectiveAt', p_request.effective_at, 'effectiveLocal', p_request.effective_local,
    'timeZone', p_request.time_zone, 'utcOffset', p_request.utc_offset,
    'companyName', p_company.display_name);
$$;

create or replace function portal_private.job_skip(p_event portal.outbox_events, p_reason text)
returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal_private.job_finish(p_event, 'superseded', 'superseded', p_reason);
  return jsonb_build_object('action', 'skip', 'reason', p_reason);
end;
$$;

-- Something was accepted for sending and can no longer be confirmed. No second ticket is
-- created until the first is found or a person confirms there is none.
create or replace function portal_private.job_ticket_unknown(p_event portal.outbox_events, p_error text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_request portal.requests%rowtype;
begin
  select * into v_request from portal.requests
  where company_id = p_event.company_id and id = p_event.request_id;
  perform portal_private.job_finish(p_event, 'unknown', 'unknown', p_error, now() + interval '2 minutes');
  update portal.ticket_links set state = 'needs_review', updated_at = now()
  where company_id = p_event.company_id and request_id = p_event.request_id;
  update portal.requests set delivery_problem = true
  where company_id = p_event.company_id and id = p_event.request_id;
  perform portal_private.job_alert(p_event.company_id, 'delivery_ambiguous',
    case when v_request.urgent then 'urgent' else 'warning' end, 'request', p_event.request_id,
    'delivery_ambiguous:' || p_event.request_id::text);
  perform portal_private.job_item(p_event.company_id, 'ticket_unknown', p_event.request_id, p_event.id, null,
    'ticket_unknown:' || p_event.request_id::text || ':' || p_event.fence::text);
  perform portal_private.request_event(p_event.company_id, p_event.request_id, null, 'worker',
    'ticket.outcome_unknown', null, null, v_request.revision);
  perform portal_private.audit_write(p_event.company_id, null, 'worker', 'ticket.create', 'request',
    p_event.request_id, 'failed',
    jsonb_build_object('outcome', 'unknown', 'error_code', p_error, 'attempt', p_event.attempts));
end;
$$;

create or replace function portal_private.job_failed_followup(p_event portal.outbox_events)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform portal_private.job_item(p_event.company_id, 'delivery_failed', p_event.request_id, p_event.id, null,
    'delivery_failed:' || p_event.id::text || ':' || p_event.fence::text);
  perform portal_private.job_alert(p_event.company_id, 'delivery_failed',
    case when p_event.kind in ('alert.urgent', 'alert.escalate') or p_event.priority = 1 then 'urgent' else 'warning' end,
    case when p_event.request_id is null then 'outbox_event' else 'request' end,
    coalesce(p_event.request_id, p_event.id),
    'delivery_failed:' || coalesce(p_event.request_id, p_event.id)::text);
  if p_event.request_id is not null then
    perform portal_private.delivery_problem_refresh(p_event.company_id, p_event.request_id);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Claim
-- ---------------------------------------------------------------------------
-- Fair: the first rows taken are each company's most urgent event, so a busy company cannot
-- starve another company's urgent leaver. Ordered: an event waits while an earlier event in
-- its stream is unresolved.
create or replace function worker_api.claim(p_worker text, p_limit integer, p_lease_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_lease interval := make_interval(secs => least(greatest(coalesce(p_lease_seconds, 60), 15), 600));
  v_out jsonb;
begin
  if p_worker is null or p_worker !~ '^[A-Za-z0-9_.:-]{3,80}$' then
    perform portal_private.fail(422, 'validation', 'worker');
  end if;
  with eligible as (
    select e.id, e.priority, e.seq,
           row_number() over (partition by e.company_id order by e.priority, e.seq) as rn
    from portal.outbox_events e
    join portal.companies c on c.id = e.company_id
    where e.state = 'pending' and e.available_at <= now()
      and c.state in ('setup', 'active') and not c.delivery_paused
      and not exists (
        select 1 from portal.outbox_events b
        where b.company_id = e.company_id and b.stream = e.stream and b.seq < e.seq
          and b.state in ('pending', 'claimed', 'unknown', 'needs_review'))
  ), picked as (
    select id from eligible order by rn, priority, seq limit v_limit
  ), locked as (
    select e.id from portal.outbox_events e
    where e.id in (select p.id from picked p) and e.state = 'pending'
    order by e.seq
    for update skip locked
  ), claimed as (
    update portal.outbox_events e set
      state = 'claimed', lease_owner = p_worker, lease_until = now() + v_lease, fence = e.fence + 1,
      attempts = e.attempts + 1, sending_started_at = null, updated_at = now()
    from locked l where e.id = l.id
    returning e.id, e.company_id, e.kind, e.action, e.fence, e.attempts, e.priority, e.seq
  ), logged as (
    insert into portal.delivery_attempts (company_id, event_id, attempt, fence)
    select c.company_id, c.id, c.fence, c.fence from claimed c
    returning event_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'companyId', c.company_id, 'kind', c.kind, 'action', c.action, 'fence', c.fence,
    'attempt', c.attempts) order by c.priority, c.seq), '[]'::jsonb)
  into v_out
  from claimed c
  where c.id in (select l.event_id from logged l);
  return v_out;
end;
$$;

-- ---------------------------------------------------------------------------
-- Begin: per-kind re-validation and the delivery instruction
-- ---------------------------------------------------------------------------
create or replace function portal_private.job_begin_ticket(p_event portal.outbox_events, p_company portal.companies)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_request portal.requests%rowtype;
  v_link portal.ticket_links%rowtype;
  v_map portal.integration_mappings%rowtype;
  v_create boolean := p_event.kind = 'ticket.create';
  v_marker text;
  v_pending boolean;
begin
  select * into v_request from portal.requests
  where company_id = p_event.company_id and id = p_event.request_id;
  select * into v_link from portal.ticket_links
  where company_id = p_event.company_id and request_id = p_event.request_id for update;
  if v_request.id is null or v_link.request_id is null then
    return portal_private.job_skip(p_event, 'no_request');
  end if;
  -- The message always describes the request as it is now, not as it was when queued.
  v_pending := v_request.state = 'submitted';
  v_marker := v_request.revision::text || ':' || v_request.state || ':'
    || case when v_request.cancel_requested_at is null then '0' else '1' end;

  if v_create then
    if v_link.state = 'linked' or v_link.external_ref is not null then
      return portal_private.job_skip(p_event, 'already_linked');
    end if;
    if v_request.state in ('rejected', 'cancelled') then
      update portal.ticket_links set state = 'none', pending_marker = false, updated_at = now()
      where company_id = p_event.company_id and request_id = p_event.request_id;
      return portal_private.job_skip(p_event, 'request_closed');
    end if;
  else
    if v_link.state = 'none' then
      return portal_private.job_skip(p_event, 'no_ticket');
    end if;
    if p_event.revision < v_request.revision then
      return portal_private.job_skip(p_event, 'stale_revision');
    end if;
    if exists (
      select 1 from portal.outbox_events l
      where l.company_id = p_event.company_id and l.stream = p_event.stream and l.kind = 'ticket.update'
        and l.seq > p_event.seq and l.state = 'pending') then
      return portal_private.job_skip(p_event, 'coalesced');
    end if;
    if v_link.synced_marker = v_marker then
      return portal_private.job_skip(p_event, 'no_change');
    end if;
    if v_link.state in ('failed', 'needs_review')
       or (v_link.external_ref is null and v_link.state <> 'sent_unconfirmed') then
      perform portal_private.job_finish(p_event, 'needs_review', 'skipped', 'no_ticket_reference');
      perform portal_private.job_item(p_event.company_id, 'ticket_manual_link', p_event.request_id, p_event.id, null,
        'ticket_link:' || p_event.request_id::text);
      perform portal_private.delivery_problem_refresh(p_event.company_id, p_event.request_id);
      return jsonb_build_object('action', 'skip', 'reason', 'no_ticket_reference');
    end if;
  end if;

  select * into v_map from portal.integration_mappings m
  where m.company_id = p_event.company_id and m.state = 'approved';
  if not found then
    -- No reviewed destination. Hold the work and say so; the attempt is not used up.
    perform portal_private.job_finish(p_event, 'pending', 'skipped', 'mapping_unavailable', now() + interval '15 minutes');
    update portal.outbox_events set attempts = greatest(0, attempts - 1) where id = p_event.id;
    perform portal_private.job_alert(p_event.company_id, 'mapping_changed',
      case when v_request.urgent then 'urgent' else 'warning' end, null, null, 'mapping_missing');
    return jsonb_build_object('action', 'skip', 'reason', 'mapping_unavailable');
  end if;
  if not v_create and v_link.mapping_version is distinct from v_map.version then
    -- The ticket was raised under an earlier destination. A person revalidates the link.
    perform portal_private.job_finish(p_event, 'needs_review', 'skipped', 'mapping_changed');
    perform portal_private.job_alert(p_event.company_id, 'mapping_changed', 'warning', 'request', p_event.request_id,
      'mapping_changed:' || p_event.request_id::text);
    perform portal_private.job_item(p_event.company_id, 'ticket_manual_link', p_event.request_id, p_event.id, null,
      'ticket_link:' || p_event.request_id::text || ':' || v_map.version::text);
    perform portal_private.delivery_problem_refresh(p_event.company_id, p_event.request_id);
    return jsonb_build_object('action', 'skip', 'reason', 'mapping_changed');
  end if;

  if v_create then
    update portal.ticket_links set
      state = 'sending', adapter = v_map.adapter, mapping_version = v_map.version, pending_marker = v_pending, updated_at = now()
    where company_id = p_event.company_id and request_id = p_event.request_id;
  end if;
  return jsonb_build_object(
    'action', 'send', 'kind', p_event.kind, 'adapter', v_map.adapter, 'destination', v_map.destination,
    'secretRef', v_map.secret_ref, 'mappingVersion', v_map.version,
    'stamp', jsonb_build_object('marker', v_marker),
    'ticket', portal_private.job_message(v_request, p_company) || jsonb_build_object(
      'pending', v_pending, 'cancelRequested', v_request.cancel_requested_at is not null,
      'action', p_event.action, 'externalRef', v_link.external_ref));
end;
$$;

-- A new authenticator is waiting for independent confirmation. Requester-only members are
-- confirmed by their company administrator; anyone with a wider role, and every recovery,
-- is confirmed by an IC Technology operator.
create or replace function portal_private.job_begin_identity_review(
  p_event portal.outbox_events, p_company portal.companies)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_binding portal_private.factor_bindings%rowtype;
  v_recipients jsonb := '[]'::jsonb;
begin
  select * into v_binding from portal_private.factor_bindings
  where id = portal_private.try_uuid(p_event.payload ->> 'binding_id');
  if not found or v_binding.state <> 'pending_review' then
    return portal_private.job_skip(p_event, 'state_changed');
  end if;
  if v_binding.recovery_case_id is null and not exists (
    select 1 from portal.membership_roles r
    where r.company_id = p_event.company_id and r.user_id = v_binding.user_id and r.role <> 'requester') then
    v_recipients := portal_private.job_recipients(p_event.company_id,
      array_remove(portal_private.job_role_users(p_event.company_id, 'company_admin'), v_binding.user_id));
  end if;
  if jsonb_array_length(v_recipients) = 0 then
    select coalesce(jsonb_agg(jsonb_build_object('email', x.email_norm, 'name', x.display_name) order by x.email_norm), '[]'::jsonb)
    into v_recipients
    from (
      select p.email_norm, p.display_name
      from portal_private.operator_permissions op
      join portal_private.operators o on o.user_id = op.user_id and o.state = 'active'
      join portal_private.profiles p on p.user_id = op.user_id and p.disabled_at is null
      where op.permission = 'control.identity.review' and op.user_id <> v_binding.user_id
      order by p.email_norm
      limit 25) x;
  end if;
  if jsonb_array_length(v_recipients) = 0 then
    return portal_private.job_skip(p_event, 'no_recipients');
  end if;
  -- The message names the company only. Who is waiting is shown after sign-in.
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'template', 'identity_review_pending',
    'recipients', v_recipients, 'message', jsonb_build_object('companyName', p_company.display_name));
end;
$$;

create or replace function portal_private.job_begin_notify(p_event portal.outbox_events, p_company portal.companies)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_template text := p_event.payload ->> 'template';
  v_request portal.requests%rowtype;
  v_users uuid[] := array[]::uuid[];
  v_recipients jsonb;
begin
  if v_template = 'identity_review_pending' then
    return portal_private.job_begin_identity_review(p_event, p_company);
  end if;
  select * into v_request from portal.requests
  where company_id = p_event.company_id and id = p_event.request_id;
  if v_request.id is null then
    return portal_private.job_skip(p_event, 'no_request');
  end if;
  if v_template in ('approval_needed', 'request_approved', 'work_ready', 'cancel_review_needed')
     and p_event.revision is distinct from v_request.revision then
    return portal_private.job_skip(p_event, 'stale_revision');
  end if;

  if v_template = 'approval_needed' then
    if v_request.state <> 'submitted' then
      return portal_private.job_skip(p_event, 'state_changed');
    end if;
    select coalesce(array_agg(distinct x.u), array[]::uuid[]) into v_users
    from (
      select unnest(portal_private.job_role_users(p_event.company_id, 'approver')) as u, 'approve.standard' as authority
      union all
      select unnest(portal_private.job_authority_users(p_event.company_id, 'approve.purchase')), 'approve.purchase'
      union all
      select unnest(portal_private.job_authority_users(p_event.company_id, 'approve.forwarding')), 'approve.forwarding') x
    where x.u <> v_request.created_by
      and exists (
        select 1 from portal.request_requirements q
        where q.company_id = v_request.company_id and q.request_id = v_request.id
          and q.revision = v_request.revision and q.satisfied_by is null and q.authority = x.authority);
  elsif v_template = 'cancel_review_needed' then
    if v_request.cancel_requested_at is null then
      return portal_private.job_skip(p_event, 'state_changed');
    end if;
    v_users := array_remove(portal_private.job_role_users(p_event.company_id, 'approver'), v_request.cancel_requested_by);
  elsif v_template = 'work_ready' then
    if v_request.state <> 'approved' then
      return portal_private.job_skip(p_event, 'state_changed');
    end if;
    v_users := portal_private.job_role_users(p_event.company_id, 'technician');
  elsif v_template in ('request_approved', 'request_rejected', 'request_cancelled', 'request_completed') then
    v_users := array[v_request.created_by];
  else
    return portal_private.job_skip(p_event, 'unknown_template');
  end if;

  v_recipients := portal_private.job_recipients(p_event.company_id, v_users);
  if jsonb_array_length(v_recipients) = 0 then
    return portal_private.job_skip(p_event, 'no_recipients');
  end if;
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'template', v_template,
    'recipients', v_recipients, 'message', portal_private.job_message(v_request, p_company));
end;
$$;

create or replace function portal_private.job_begin_alert(p_event portal.outbox_events, p_company portal.companies)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_request portal.requests%rowtype;
  v_escalate boolean := p_event.kind = 'alert.escalate';
  v_recipients jsonb;
  v_contacts jsonb;
begin
  select * into v_request from portal.requests
  where company_id = p_event.company_id and id = p_event.request_id;
  if v_request.id is null then
    return portal_private.job_skip(p_event, 'no_request');
  end if;
  if v_request.state not in ('submitted', 'approved', 'in_progress', 'cancellation_review') then
    return portal_private.job_skip(p_event, 'request_closed');
  end if;
  if v_escalate and v_request.acknowledged_at is not null then
    return portal_private.job_skip(p_event, 'acknowledged');
  end if;
  v_recipients := portal_private.job_recipients(p_event.company_id,
    portal_private.job_role_users(p_event.company_id, 'technician'));
  -- Verified company contacts only. Escalation widens to the fallback and emergency contacts.
  select coalesce(jsonb_agg(jsonb_build_object('email', x.email, 'name', x.contact_name) order by x.email), '[]'::jsonb)
  into v_contacts
  from (
    select cc.email, cc.contact_name from portal.company_contacts cc
    where cc.company_id = p_event.company_id and cc.active and cc.verified_at is not null and cc.email is not null
      and cc.kind = any (case when v_escalate then array['escalation', 'fallback', 'emergency'] else array['escalation'] end)
    order by cc.email limit 10) x;
  -- The on-call address of the IC Technology team is server configuration, added by the worker.
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'template',
    case when v_escalate then 'urgent_escalation' else 'urgent_request' end,
    'recipients', v_recipients || v_contacts, 'includeOnCall', true,
    'message', portal_private.job_message(v_request, p_company)
      || jsonb_build_object('acknowledged', v_request.acknowledged_at is not null));
end;
$$;

create or replace function portal_private.job_begin_invitation(
  p_event portal.outbox_events, p_company portal.companies, p_extra jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_inv portal.invitations%rowtype;
  v_digest text := p_extra ->> 'tokenDigest';
begin
  select * into v_inv from portal.invitations
  where company_id = p_event.company_id and id = portal_private.try_uuid(p_event.payload ->> 'invitation_id')
  for update;
  if not found or v_inv.state not in ('pending', 'sent') then
    return portal_private.job_skip(p_event, 'invitation_closed');
  end if;
  if v_digest is null or v_digest !~ '^[0-9a-f]{64}$' then
    perform portal_private.fail(422, 'validation', 'tokenDigest');
  end if;
  -- Only the digest of the single-use token is stored. The token itself exists in the
  -- worker's memory and in the one email. An earlier token for this invitation stops working.
  update portal.invitations set
    token_digest = decode(v_digest, 'hex'), token_set_at = now(), expires_at = now() + interval '24 hours'
  where company_id = v_inv.company_id and id = v_inv.id
  returning * into v_inv;
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'template', 'invitation',
    'recipients', jsonb_build_array(jsonb_build_object('email', v_inv.email_norm, 'name', v_inv.display_name)),
    'message', jsonb_build_object('companyName', p_company.display_name, 'expiresAt', v_inv.expires_at,
      'invitationId', v_inv.id));
end;
$$;

create or replace function portal_private.job_begin_security(p_event portal.outbox_events, p_company portal.companies)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_template text := p_event.payload ->> 'template';
  v_recipient jsonb;
begin
  if v_template is null or v_template not in (
    'recovery_opened', 'recovery_completed', 'access_revoked', 'factor_approved') then
    return portal_private.job_skip(p_event, 'unknown_template');
  end if;
  select jsonb_build_object('email', p.email_norm, 'name', p.display_name) into v_recipient
  from portal_private.profiles p
  where p.user_id = portal_private.try_uuid(p_event.payload ->> 'user_id');
  if v_recipient is null then
    return portal_private.job_skip(p_event, 'no_recipients');
  end if;
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'template', v_template,
    'recipients', jsonb_build_array(v_recipient),
    'message', jsonb_build_object('companyName', p_company.display_name));
end;
$$;

create or replace function portal_private.job_begin_reminder(p_event portal.outbox_events, p_company portal.companies)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
  v_recipients jsonb;
begin
  select count(*) into v_count from portal.products p
  where p.company_id = p_event.company_id and p.active and p.model = 'seat' and p.source in ('manual', 'csv');
  if v_count = 0 then
    return portal_private.job_skip(p_event, 'nothing_to_reconcile');
  end if;
  v_recipients := portal_private.job_recipients(p_event.company_id,
    portal_private.job_authority_users(p_event.company_id, 'stock.reconcile')
    || portal_private.job_role_users(p_event.company_id, 'technician'));
  if jsonb_array_length(v_recipients) = 0 then
    return portal_private.job_skip(p_event, 'no_recipients');
  end if;
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'template', 'reconcile_reminder',
    'recipients', v_recipients,
    'message', jsonb_build_object('companyName', p_company.display_name, 'count', v_count));
end;
$$;

create or replace function portal_private.job_begin_file_scan(p_event portal.outbox_events)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_file portal.files%rowtype;
begin
  select * into v_file from portal.files
  where company_id = p_event.company_id and id = portal_private.try_uuid(p_event.payload ->> 'file_id')
  for update;
  if not found or v_file.scan_state not in ('quarantined', 'error') then
    return portal_private.job_skip(p_event, 'file_closed');
  end if;
  if v_file.scan_state = 'error' then
    update portal.files set scan_state = 'quarantined' where company_id = v_file.company_id and id = v_file.id;
  end if;
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'fileId', v_file.id,
    'quarantineKey', v_file.quarantine_key,
    'finalKey', v_file.company_id::text || '/requests/' || v_file.request_id::text || '/' || v_file.id::text,
    'mime', v_file.mime, 'sizeBytes', v_file.size_bytes, 'uploadSha256', encode(v_file.upload_sha256, 'hex'));
end;
$$;

create or replace function portal_private.job_begin_stock_sync(p_event portal.outbox_events)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_src portal.stock_sources%rowtype;
begin
  select * into v_src from portal.stock_sources
  where company_id = p_event.company_id and source = coalesce(p_event.payload ->> 'source', 'graph');
  if not found or v_src.state <> 'enabled' or v_src.tenant_ref is null or v_src.secret_ref is null then
    return portal_private.job_skip(p_event, 'source_disabled');
  end if;
  return jsonb_build_object('action', 'send', 'kind', p_event.kind, 'source', v_src.source,
    'tenantRef', v_src.tenant_ref, 'secretRef', v_src.secret_ref,
    'credentialVersion', v_src.credential_version, 'sequence', v_src.last_sequence + 1,
    'skuIds', (
      select coalesce(jsonb_agg(p.external_sku_id order by p.external_sku_id), '[]'::jsonb)
      from portal.products p
      where p.company_id = p_event.company_id and p.source = v_src.source and p.active
        and p.external_sku_id is not null));
end;
$$;

create or replace function worker_api.begin(p_event_id uuid, p_fence bigint, p_extra jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event portal.outbox_events%rowtype;
  v_company portal.companies%rowtype;
  v_out jsonb;
begin
  v_event := portal_private.job_load(p_event_id, p_fence);
  if v_event.id is null or v_event.lease_until <= now() then
    return jsonb_build_object('action', 'lost');
  end if;
  select * into v_company from portal.companies where id = v_event.company_id;
  if v_company.state not in ('setup', 'active') or v_company.delivery_paused then
    -- Suspended or paused after the claim: put the work back untouched.
    perform portal_private.job_finish(v_event, 'pending', 'skipped', 'delivery_paused');
    update portal.outbox_events set attempts = greatest(0, attempts - 1) where id = v_event.id;
    return jsonb_build_object('action', 'skip', 'reason', 'delivery_paused');
  end if;

  v_out := case v_event.kind
    when 'ticket.create' then portal_private.job_begin_ticket(v_event, v_company)
    when 'ticket.update' then portal_private.job_begin_ticket(v_event, v_company)
    when 'notify.email' then portal_private.job_begin_notify(v_event, v_company)
    when 'alert.urgent' then portal_private.job_begin_alert(v_event, v_company)
    when 'alert.escalate' then portal_private.job_begin_alert(v_event, v_company)
    when 'invitation.send' then portal_private.job_begin_invitation(v_event, v_company, coalesce(p_extra, '{}'::jsonb))
    when 'notify.security' then portal_private.job_begin_security(v_event, v_company)
    when 'reminder.reconcile' then portal_private.job_begin_reminder(v_event, v_company)
    when 'file.scan' then portal_private.job_begin_file_scan(v_event)
    when 'stock.sync' then portal_private.job_begin_stock_sync(v_event)
  end;
  if v_out is null then
    v_out := portal_private.job_skip(v_event, 'unknown_kind');
  end if;
  if v_out ->> 'action' <> 'send' then
    return v_out;
  end if;
  -- From here the send may happen. If the worker disappears now, a ticket creation is
  -- treated as possibly delivered.
  update portal.outbox_events set
    sending_started_at = now(), mapping_version = (v_out ->> 'mappingVersion')::integer,
    payload = payload || coalesce(v_out -> 'stamp', '{}'::jsonb), updated_at = now()
  where id = v_event.id;
  return (v_out - 'stamp') || jsonb_build_object(
    'eventId', v_event.id, 'companyId', v_event.company_id, 'fence', v_event.fence, 'attempt', v_event.attempts);
end;
$$;

-- ---------------------------------------------------------------------------
-- Vendor snapshot: authoritative counts plus the portal's own outstanding actions
-- ---------------------------------------------------------------------------
create or replace function portal_private.stock_sync_apply(p_company_id uuid, p_source text, p_snapshot jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_src portal.stock_sources%rowtype;
  v_seq bigint;
  v_fetched timestamptz;
  v_items jsonb := p_snapshot -> 'items';
  v_state text := 'applied';
  v_product portal.products%rowtype;
  v_stock portal.stock%rowtype;
  v_item jsonb;
  v_matches integer;
  v_enabled integer;
  v_consumed integer;
  v_named integer;
  v_delta integer;
  v_flag text;
  v_before jsonb;
  v_applied integer := 0;
  v_flagged integer := 0;
  v_summary jsonb := '[]'::jsonb;
begin
  select * into v_src from portal.stock_sources
  where company_id = p_company_id and source = p_source for update;
  if not found or v_src.state <> 'enabled' then
    return jsonb_build_object('state', 'disabled', 'applied', 0, 'flagged', 0);
  end if;
  if (p_snapshot ->> 'sequence') ~ '^[0-9]{1,15}$' then
    v_seq := (p_snapshot ->> 'sequence')::bigint;
  end if;
  begin
    v_fetched := (p_snapshot ->> 'fetchedAt')::timestamptz;
  exception when others then
    v_fetched := null;
  end;

  -- A snapshot is used only when it is whole, for the right tenant, in order and recent.
  if v_seq is null or v_fetched is null or jsonb_typeof(v_items) is distinct from 'array'
     or coalesce(p_snapshot ->> 'complete', '') <> 'true' or jsonb_array_length(v_items) > 500 then
    v_state := 'discarded_partial';
  elsif lower(coalesce(p_snapshot ->> 'tenantId', '')) <> lower(coalesce(v_src.tenant_ref, '-')) then
    v_state := 'discarded_tenant';
  elsif v_seq <= v_src.last_sequence then
    v_state := 'discarded_out_of_order';
  elsif v_fetched < now() - interval '30 minutes' or v_fetched > now() + interval '2 minutes'
     or (v_src.last_success_at is not null and v_fetched <= v_src.last_success_at) then
    v_state := 'discarded_stale';
  end if;

  if v_state <> 'applied' then
    -- The last good counts stay exactly as they were, with a visible warning.
    insert into portal.sync_snapshots (company_id, source, sequence, fetched_at, state, item_count)
    values (p_company_id, p_source, coalesce(v_seq, 0), coalesce(v_fetched, now()), v_state,
            case when jsonb_typeof(v_items) = 'array' then jsonb_array_length(v_items) else 0 end)
    on conflict (company_id, source, sequence) do nothing;
    update portal.stock_sources set last_error_code = v_state, next_retry_at = now() + interval '30 minutes', updated_at = now()
    where company_id = p_company_id and source = p_source;
    update portal.stock s set last_sync_at = now(), last_sync_error = v_state
    from portal.products p
    where p.company_id = s.company_id and p.id = s.product_id and s.company_id = p_company_id and p.source = p_source;
    perform portal_private.job_alert(p_company_id, 'sync_failed', 'warning', null, null, 'sync_failed:' || p_source);
    perform portal_private.audit_write(p_company_id, null, 'worker', 'stock.sync', 'company', p_company_id, 'failed',
      jsonb_build_object('source', p_source, 'outcome', v_state));
    return jsonb_build_object('state', v_state, 'applied', 0, 'flagged', 0);
  end if;

  for v_product in
    select * from portal.products p
    where p.company_id = p_company_id and p.source = p_source and p.model = 'seat' and p.active
      and p.external_sku_id is not null
    order by p.id
  loop
    select count(*), (array_agg(i.value))[1] into v_matches, v_item
    from jsonb_array_elements(v_items) i
    where lower(i.value ->> 'skuId') = lower(v_product.external_sku_id);
    select * into v_stock from portal.stock
    where company_id = p_company_id and product_id = v_product.id for update;
    continue when not found;
    v_before := portal_private.stock_snap(v_stock);
    v_flag := null;
    v_enabled := null;
    v_consumed := null;
    select count(*) into v_named from portal.assignments a
    where a.company_id = p_company_id and a.product_id = v_product.id and a.state <> 'released';

    if v_stock.last_verified_at is not null and v_stock.last_verified_at >= v_fetched then
      v_flag := 'older_than_verified';
    elsif v_stock.disputed then
      v_flag := 'dispute_open';
    elsif v_matches = 0 then
      v_flag := 'sku_missing';
    elsif v_matches > 1 then
      v_flag := 'sku_duplicate';
    elsif coalesce(v_item ->> 'appliesTo', '') <> 'User' then
      v_flag := 'sku_not_user';
    elsif coalesce(v_item ->> 'capabilityStatus', '') <> 'Enabled' then
      v_flag := 'sku_not_enabled';
    elsif coalesce(v_item ->> 'enabled', '') !~ '^[0-9]{1,7}$' or coalesce(v_item ->> 'consumed', '') !~ '^[0-9]{1,7}$' then
      v_flag := 'sku_invalid';
    else
      v_enabled := (v_item ->> 'enabled')::integer;
      v_consumed := (v_item ->> 'consumed')::integer;
      if v_consumed < greatest(v_named, v_stock.pending_return) then
        v_flag := 'count_mismatch';
      elsif v_stock.used is null or v_stock.usage_state <> 'verified' then
        -- First authoritative count for this product.
        update portal.stock set
          contracted = coalesce(contracted, v_enabled), assignable = v_enabled, used = v_consumed,
          outstanding_assign = 0, outstanding_release = 0, usage_state = 'verified',
          last_verified_at = v_fetched, verified_source = p_source, last_sync_at = now(), last_sync_error = null,
          last_snapshot_seq = v_seq, version = version + 1, updated_at = now()
        where company_id = p_company_id and product_id = v_product.id
        returning * into v_stock;
        perform portal_private.stock_move(v_before, v_stock, 'sync_applied', v_consumed, null, null, null, 'worker',
          'Vendor snapshot ' || v_seq::text);
      else
        v_delta := v_consumed - v_stock.used;
        if v_delta > v_stock.outstanding_assign or -v_delta > v_stock.outstanding_release then
          -- The vendor total moved by more than the portal's own outstanding actions explain.
          v_flag := 'unexplained_change';
        else
          update portal.stock set
            used = v_consumed,
            outstanding_assign = outstanding_assign - greatest(v_delta, 0),
            outstanding_release = outstanding_release - greatest(-v_delta, 0),
            contracted = coalesce(contracted, v_enabled), assignable = v_enabled,
            last_verified_at = v_fetched, verified_source = p_source, last_sync_at = now(), last_sync_error = null,
            last_snapshot_seq = v_seq, version = version + 1, updated_at = now()
          where company_id = p_company_id and product_id = v_product.id
          returning * into v_stock;
          perform portal_private.stock_move(v_before, v_stock, 'sync_applied', abs(v_delta), null, null, null, 'worker',
            'Vendor snapshot ' || v_seq::text);
        end if;
      end if;
    end if;

    if v_flag is null then
      v_applied := v_applied + 1;
      update portal.alerts set state = 'resolved', resolved_at = now()
      where company_id = p_company_id and kind = 'stock_stale' and object_id = v_product.id and state <> 'resolved';
    elsif v_flag in ('older_than_verified', 'dispute_open') then
      update portal.stock set last_sync_at = now() where company_id = p_company_id and product_id = v_product.id;
    else
      -- Ambiguous: keep the last good counts, freeze new allocations, ask a person.
      v_flagged := v_flagged + 1;
      update portal.stock set
        disputed = true, last_sync_at = now(), last_sync_error = v_flag, version = version + 1, updated_at = now()
      where company_id = p_company_id and product_id = v_product.id
      returning * into v_stock;
      insert into portal.stock_disputes (company_id, product_id, reason_code, note)
      values (p_company_id, v_product.id,
              case when v_flag = 'count_mismatch' then 'count_mismatch' else 'sync_ambiguous' end,
              'Vendor snapshot ' || v_seq::text || ': ' || v_flag)
      on conflict (company_id, product_id) where state = 'open' do nothing;
      perform portal_private.stock_move(v_before, v_stock, 'dispute_open', 0, null, null, null, 'worker',
        'Vendor snapshot ' || v_seq::text || ': ' || v_flag);
      perform portal_private.job_alert(p_company_id, 'stock_disputed', 'warning', 'product', v_product.id,
        'stock_disputed:' || v_product.id::text);
      perform portal_private.job_item(p_company_id, 'stock_ambiguous', null, null, v_product.id,
        'stock_sync:' || v_product.id::text || ':' || v_seq::text);
    end if;
    if jsonb_array_length(v_summary) < 40 then
      v_summary := v_summary || jsonb_build_array(jsonb_build_object(
        'productId', v_product.id, 'flag', v_flag, 'enabled', v_enabled, 'consumed', v_consumed));
    end if;
  end loop;

  insert into portal.sync_snapshots (company_id, source, sequence, fetched_at, state, item_count, summary)
  values (p_company_id, p_source, v_seq, v_fetched,
          case when v_flagged > 0 then 'ambiguous' else 'applied' end,
          jsonb_array_length(v_items), jsonb_build_object('products', v_summary));
  update portal.stock_sources set
    last_success_at = v_fetched, last_sequence = v_seq, last_error_code = null, next_retry_at = null, updated_at = now()
  where company_id = p_company_id and source = p_source;
  update portal.alerts set state = 'resolved', resolved_at = now()
  where company_id = p_company_id and kind = 'sync_failed' and state <> 'resolved';
  perform portal_private.audit_write(p_company_id, null, 'worker', 'stock.sync', 'company', p_company_id, 'success',
    jsonb_build_object('source', p_source, 'count', v_applied, 'rows', jsonb_array_length(v_items)));
  return jsonb_build_object('state', case when v_flagged > 0 then 'ambiguous' else 'applied' end,
    'applied', v_applied, 'flagged', v_flagged);
end;
$$;

-- ---------------------------------------------------------------------------
-- Complete
-- ---------------------------------------------------------------------------
create or replace function portal_private.job_complete_ticket(
  p_event portal.outbox_events, p_outcome text, p_result jsonb, p_error text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_create boolean := p_event.kind = 'ticket.create';
  v_ref text := p_result ->> 'externalRef';
  v_marker text := p_event.payload ->> 'marker';
  v_outcome text := p_outcome;
  v_error text := p_error;
  v_revision integer;
  v_state text;
begin
  select r.revision into v_revision from portal.requests r
  where r.company_id = p_event.company_id and r.id = p_event.request_id;

  if not v_create then
    if v_outcome in ('delivered', 'accepted_unconfirmed') then
      update portal.ticket_links set
        synced_marker = v_marker, pending_marker = coalesce(v_marker like '%:submitted:%', false), updated_at = now()
      where company_id = p_event.company_id and request_id = p_event.request_id;
      perform portal_private.job_finish(p_event, 'delivered', v_outcome, null);
      if v_outcome = 'accepted_unconfirmed' then
        -- The adapter cannot confirm the update, so a person checks the ticket.
        perform portal_private.job_item(p_event.company_id, 'ticket_manual_update', p_event.request_id, p_event.id, null,
          'ticket_update:' || p_event.request_id::text || ':' || coalesce(v_marker, p_event.fence::text));
      end if;
      perform portal_private.audit_write(p_event.company_id, null, 'worker', 'ticket.update', 'request',
        p_event.request_id, 'success',
        jsonb_build_object('outcome', v_outcome, 'action', p_event.action, 'attempt', p_event.attempts));
      return 'delivered';
    end if;
    -- An update only restates current status, so an uncertain one is simply sent again.
    if v_outcome in ('retry', 'unknown') then
      v_state := portal_private.job_retry_or_fail(p_event, 'retry', v_error);
    else
      perform portal_private.job_finish(p_event, 'failed', 'failed', v_error);
      v_state := 'failed';
    end if;
    if v_state = 'failed' then
      perform portal_private.job_failed_followup(p_event);
    end if;
    perform portal_private.audit_write(p_event.company_id, null, 'worker', 'ticket.update', 'request',
      p_event.request_id, 'failed',
      jsonb_build_object('outcome', v_state, 'error_code', v_error, 'action', p_event.action, 'attempt', p_event.attempts));
    return v_state;
  end if;

  if v_outcome = 'delivered' and (v_ref is null or v_ref !~ '^[A-Za-z0-9_.:#-]{1,80}$') then
    -- "Created" without a usable reference cannot be linked or checked.
    v_outcome := 'unknown';
    v_error := 'missing_reference';
  end if;

  if v_outcome = 'delivered' then
    begin
      update portal.ticket_links set
        state = 'linked', external_ref = v_ref, linked_at = now(), synced_marker = v_marker,
        pending_marker = coalesce(v_marker like '%:submitted:%', false), updated_at = now()
      where company_id = p_event.company_id and request_id = p_event.request_id;
    exception when unique_violation then
      -- That reference already belongs to another request. A person decides.
      perform portal_private.job_ticket_unknown(p_event, 'reference_conflict');
      return 'unknown';
    end;
    perform portal_private.job_finish(p_event, 'delivered', 'delivered', null);
    update portal.alerts set state = 'resolved', resolved_at = now()
    where company_id = p_event.company_id and object_type = 'request' and object_id = p_event.request_id
      and kind in ('delivery_ambiguous', 'delivery_failed') and state <> 'resolved';
    perform portal_private.delivery_problem_refresh(p_event.company_id, p_event.request_id);
    perform portal_private.request_event(p_event.company_id, p_event.request_id, null, 'worker',
      'ticket.linked', null, null, v_revision);
    perform portal_private.audit_write(p_event.company_id, null, 'worker', 'ticket.create', 'request',
      p_event.request_id, 'success',
      jsonb_build_object('outcome', 'linked', 'attempt', p_event.attempts, 'mapping_version', p_event.mapping_version));
    return 'delivered';
  elsif v_outcome = 'accepted_unconfirmed' then
    -- Mail was accepted for delivery. That is not a ticket number.
    update portal.ticket_links set
      state = 'sent_unconfirmed', synced_marker = v_marker,
      pending_marker = coalesce(v_marker like '%:submitted:%', false), updated_at = now()
    where company_id = p_event.company_id and request_id = p_event.request_id;
    perform portal_private.job_finish(p_event, 'delivered', 'accepted_unconfirmed', null);
    perform portal_private.job_item(p_event.company_id, 'ticket_manual_link', p_event.request_id, p_event.id, null,
      'ticket_link:' || p_event.request_id::text);
    perform portal_private.request_event(p_event.company_id, p_event.request_id, null, 'worker',
      'ticket.sent_unconfirmed', null, null, v_revision);
    perform portal_private.audit_write(p_event.company_id, null, 'worker', 'ticket.create', 'request',
      p_event.request_id, 'success',
      jsonb_build_object('outcome', 'accepted_unconfirmed', 'attempt', p_event.attempts,
        'mapping_version', p_event.mapping_version));
    return 'delivered';
  elsif v_outcome = 'unknown' then
    perform portal_private.job_ticket_unknown(p_event, v_error);
    return 'unknown';
  end if;

  -- 'retry' is used by adapters only when the helpdesk certainly did not create anything.
  if v_outcome = 'retry' then
    v_state := portal_private.job_retry_or_fail(p_event, 'retry', v_error);
  else
    perform portal_private.job_finish(p_event, 'failed', 'failed', v_error);
    v_state := 'failed';
  end if;
  update portal.ticket_links set state = case when v_state = 'failed' then 'failed' else 'queued' end, updated_at = now()
  where company_id = p_event.company_id and request_id = p_event.request_id;
  if v_state = 'failed' then
    perform portal_private.job_failed_followup(p_event);
    perform portal_private.request_event(p_event.company_id, p_event.request_id, null, 'worker',
      'ticket.failed', null, null, v_revision);
  end if;
  perform portal_private.audit_write(p_event.company_id, null, 'worker', 'ticket.create', 'request',
    p_event.request_id, 'failed',
    jsonb_build_object('outcome', v_state, 'error_code', v_error, 'attempt', p_event.attempts));
  return v_state;
end;
$$;

create or replace function portal_private.job_complete_file_scan(
  p_event portal.outbox_events, p_outcome text, p_result jsonb, p_error text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_file portal.files%rowtype;
  v_verdict text := p_result ->> 'verdict';
  v_sha text := p_result ->> 'sha256';
  v_state text;
begin
  select * into v_file from portal.files
  where company_id = p_event.company_id and id = portal_private.try_uuid(p_event.payload ->> 'file_id')
  for update;
  if not found or v_file.scan_state <> 'quarantined' then
    perform portal_private.job_finish(p_event, 'superseded', 'superseded', 'file_closed');
    return 'superseded';
  end if;

  if p_outcome = 'delivered' then
    if v_verdict = 'clean' and (v_sha is null or v_sha !~ '^[0-9a-f]{64}$' or decode(v_sha, 'hex') <> v_file.upload_sha256) then
      -- The bytes scanned are not the bytes that were uploaded.
      v_verdict := 'mismatch';
    end if;
    if v_verdict = 'clean' then
      update portal.files set
        scan_state = 'clean', sha256 = decode(v_sha, 'hex'),
        storage_key = company_id::text || '/requests/' || request_id::text || '/' || id::text,
        scanned_at = now(), promoted_at = now()
      where company_id = v_file.company_id and id = v_file.id;
      perform portal_private.request_event(v_file.company_id, v_file.request_id, null, 'worker',
        'file.available', null, null, null);
    elsif v_verdict = 'infected' then
      update portal.files set scan_state = 'infected', scanned_at = now()
      where company_id = v_file.company_id and id = v_file.id;
      perform portal_private.request_event(v_file.company_id, v_file.request_id, null, 'worker',
        'file.rejected', null, null, null);
    elsif v_verdict = 'missing' then
      update portal.files set scan_state = 'deleted', deleted_at = now(), quarantine_removed_at = now()
      where company_id = v_file.company_id and id = v_file.id;
    else
      v_verdict := 'mismatch';
      update portal.files set scan_state = 'error', scanned_at = now()
      where company_id = v_file.company_id and id = v_file.id;
      perform portal_private.job_alert(v_file.company_id, 'file_integrity', 'urgent', 'file', v_file.id,
        'file_integrity:' || v_file.id::text);
    end if;
    perform portal_private.job_finish(p_event, 'delivered', 'delivered', null);
    update portal.alerts set state = 'resolved', resolved_at = now()
    where company_id = v_file.company_id and kind = 'scanner_unavailable' and state <> 'resolved';
    perform portal_private.audit_write(v_file.company_id, null, 'worker', 'file.scan', 'file', v_file.id,
      case when v_verdict = 'mismatch' then 'failed' else 'success' end, jsonb_build_object('scan', v_verdict));
    return 'delivered';
  end if;

  -- No verdict. The file stays unavailable; nothing is released on a guess.
  if p_outcome in ('retry', 'unknown') then
    v_state := portal_private.job_retry_or_fail(p_event, 'retry', p_error);
  else
    perform portal_private.job_finish(p_event, 'failed', 'failed', p_error);
    v_state := 'failed';
  end if;
  perform portal_private.job_alert(v_file.company_id, 'scanner_unavailable', 'warning', null, null, 'scanner_unavailable');
  if v_state = 'failed' then
    update portal.files set scan_state = 'error', scanned_at = now()
    where company_id = v_file.company_id and id = v_file.id;
    perform portal_private.job_failed_followup(p_event);
  end if;
  perform portal_private.audit_write(v_file.company_id, null, 'worker', 'file.scan', 'file', v_file.id, 'failed',
    jsonb_build_object('scan', 'unavailable', 'error_code', p_error));
  return v_state;
end;
$$;

create or replace function worker_api.complete(p_event_id uuid, p_fence bigint, p_outcome text, p_result jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event portal.outbox_events%rowtype;
  v_result jsonb := coalesce(p_result, '{}'::jsonb);
  v_error text;
  v_state text;
  v_sync jsonb;
begin
  if p_outcome is null or p_outcome not in ('delivered', 'accepted_unconfirmed', 'unknown', 'retry', 'failed') then
    perform portal_private.fail(422, 'validation', 'outcome');
  end if;
  v_event := portal_private.job_load(p_event_id, p_fence);
  if v_event.id is null then
    -- Another worker owns this event now, or it was already finished. Do nothing.
    return jsonb_build_object('applied', false);
  end if;
  v_error := case when p_outcome in ('delivered', 'accepted_unconfirmed') then null
                  else portal_private.safe_code(v_result ->> 'errorCode', 'unclassified') end;

  if v_event.kind in ('ticket.create', 'ticket.update') then
    v_state := portal_private.job_complete_ticket(v_event, p_outcome, v_result, v_error);
  elsif v_event.kind = 'file.scan' then
    v_state := portal_private.job_complete_file_scan(v_event, p_outcome, v_result, v_error);
  elsif v_event.kind = 'stock.sync' and p_outcome = 'delivered' then
    v_sync := portal_private.stock_sync_apply(v_event.company_id,
      coalesce(v_event.payload ->> 'source', 'graph'), coalesce(v_result -> 'snapshot', '{}'::jsonb));
    perform portal_private.job_finish(v_event, 'delivered', 'delivered',
      case when v_sync ->> 'state' in ('applied', 'ambiguous', 'disabled') then null else v_sync ->> 'state' end);
    return jsonb_build_object('applied', true, 'state', 'delivered', 'sync', v_sync);
  else
    if p_outcome in ('delivered', 'accepted_unconfirmed') then
      perform portal_private.job_finish(v_event, 'delivered', p_outcome, null);
      v_state := 'delivered';
      if v_event.kind = 'invitation.send' then
        update portal.invitations set state = 'sent'
        where company_id = v_event.company_id and id = portal_private.try_uuid(v_event.payload ->> 'invitation_id')
          and state = 'pending';
        perform portal_private.audit_write(v_event.company_id, null, 'worker', 'invitation.send', 'invitation',
          portal_private.try_uuid(v_event.payload ->> 'invitation_id'), 'success', '{}'::jsonb);
      end if;
    elsif p_outcome in ('retry', 'unknown') then
      -- Messages are safe to repeat, so an uncertain send is sent again.
      v_state := portal_private.job_retry_or_fail(v_event, 'retry', v_error);
    else
      perform portal_private.job_finish(v_event, 'failed', 'failed', v_error);
      v_state := 'failed';
    end if;
    if v_event.kind = 'stock.sync' and v_state <> 'delivered' then
      -- The last good counts are kept; the failure is shown next to them.
      update portal.stock_sources set
        last_error_code = v_error, next_retry_at = now() + interval '30 minutes', updated_at = now()
      where company_id = v_event.company_id and source = coalesce(v_event.payload ->> 'source', 'graph');
      update portal.stock s set last_sync_at = now(), last_sync_error = v_error
      from portal.products p
      where p.company_id = s.company_id and p.id = s.product_id and s.company_id = v_event.company_id
        and p.source = coalesce(v_event.payload ->> 'source', 'graph');
      perform portal_private.job_alert(v_event.company_id, 'sync_failed', 'warning', null, null,
        'sync_failed:' || coalesce(v_event.payload ->> 'source', 'graph'));
    end if;
    if v_state = 'failed' then
      perform portal_private.job_failed_followup(v_event);
    end if;
  end if;
  return jsonb_build_object('applied', true, 'state', v_state);
end;
$$;

-- ---------------------------------------------------------------------------
-- Reap expired leases
-- ---------------------------------------------------------------------------
create or replace function worker_api.reap(p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_event portal.outbox_events%rowtype;
  v_state text;
  v_unknown integer := 0;
  v_retried integer := 0;
  v_failed integer := 0;
begin
  for v_row in
    select e.id, e.fence from portal.outbox_events e
    where e.state = 'claimed' and e.lease_until < now() - interval '5 seconds'
    order by e.lease_until
    limit least(greatest(coalesce(p_limit, 50), 1), 200)
  loop
    v_event := portal_private.job_load(v_row.id, v_row.fence);
    continue when v_event.id is null or v_event.lease_until >= now();
    if v_event.kind = 'ticket.create' and v_event.sending_started_at is not null then
      -- The worker vanished after the point where the ticket may have been created.
      perform portal_private.job_ticket_unknown(v_event, 'lease_expired');
      v_unknown := v_unknown + 1;
      continue;
    end if;
    v_state := portal_private.job_retry_or_fail(v_event, 'lease_expired', 'lease_expired');
    if v_event.kind = 'ticket.create' then
      update portal.ticket_links set state = case when v_state = 'failed' then 'failed' else 'queued' end, updated_at = now()
      where company_id = v_event.company_id and request_id = v_event.request_id;
    elsif v_event.kind = 'file.scan' and v_state = 'failed' then
      update portal.files set scan_state = 'error', scanned_at = now()
      where company_id = v_event.company_id and id = portal_private.try_uuid(v_event.payload ->> 'file_id')
        and scan_state = 'quarantined';
    end if;
    if v_state = 'failed' then
      perform portal_private.job_failed_followup(v_event);
      v_failed := v_failed + 1;
    else
      v_retried := v_retried + 1;
    end if;
  end loop;
  return jsonb_build_object('unknown', v_unknown, 'retried', v_retried, 'failed', v_failed);
end;
$$;

-- ---------------------------------------------------------------------------
-- Reconcile uncertain ticket creations by stable reference
-- ---------------------------------------------------------------------------
create or replace function worker_api.reconcile_list(p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_event portal.outbox_events%rowtype;
  v_link portal.ticket_links%rowtype;
  v_map portal.integration_mappings%rowtype;
  v_request portal.requests%rowtype;
  v_out jsonb := '[]'::jsonb;
begin
  for v_row in
    select e.id from portal.outbox_events e
    join portal.companies c on c.id = e.company_id
    where e.state = 'unknown' and e.kind = 'ticket.create' and e.available_at <= now()
      and c.state in ('setup', 'active') and not c.delivery_paused
    order by e.available_at
    limit least(greatest(coalesce(p_limit, 10), 1), 25)
  loop
    select * into v_event from portal.outbox_events where id = v_row.id for update skip locked;
    continue when not found or v_event.state <> 'unknown';
    perform portal_private.job_scope(v_event.company_id);
    select * into v_link from portal.ticket_links
    where company_id = v_event.company_id and request_id = v_event.request_id;
    select * into v_map from portal.integration_mappings m
    where m.company_id = v_event.company_id and m.state = 'approved';
    select * into v_request from portal.requests
    where company_id = v_event.company_id and id = v_event.request_id;
    -- Next automatic look-up no sooner than ten minutes from now.
    update portal.outbox_events set available_at = now() + interval '10 minutes', fence = fence + 1, updated_at = now()
    where id = v_event.id;
    -- Only against the destination the send actually used.
    continue when v_map.id is null or v_link.mapping_version is distinct from v_map.version or v_request.id is null;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'eventId', v_event.id, 'fence', v_event.fence + 1, 'companyId', v_event.company_id,
      'adapter', v_map.adapter, 'destination', v_map.destination, 'secretRef', v_map.secret_ref,
      'reference', v_request.reference, 'requestId', v_request.id));
  end loop;
  return v_out;
end;
$$;

create or replace function worker_api.reconcile_result(
  p_event_id uuid, p_fence bigint, p_found boolean, p_external_ref text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event portal.outbox_events%rowtype;
  v_revision integer;
begin
  select * into v_event from portal.outbox_events where id = p_event_id;
  if not found then
    return jsonb_build_object('applied', false);
  end if;
  perform portal_private.job_scope(v_event.company_id);
  perform 1 from portal.requests r
  where r.company_id = v_event.company_id and r.id = v_event.request_id for update;
  select * into v_event from portal.outbox_events where id = p_event_id for update;
  if v_event.state <> 'unknown' or v_event.fence <> p_fence or v_event.kind <> 'ticket.create' then
    return jsonb_build_object('applied', false);
  end if;
  select r.revision into v_revision from portal.requests r
  where r.company_id = v_event.company_id and r.id = v_event.request_id;

  if coalesce(p_found, false) then
    if p_external_ref is null or p_external_ref !~ '^[A-Za-z0-9_.:#-]{1,80}$' then
      return jsonb_build_object('applied', false);
    end if;
    begin
      update portal.ticket_links set
        state = 'linked', external_ref = p_external_ref, linked_at = now(),
        synced_marker = v_event.payload ->> 'marker', updated_at = now()
      where company_id = v_event.company_id and request_id = v_event.request_id;
    exception when unique_violation then
      return jsonb_build_object('applied', false);
    end;
    update portal.outbox_events set state = 'delivered', delivered_at = now(), last_error_code = null, updated_at = now()
    where id = v_event.id;
    update portal.reconciliation_items set state = 'resolved', resolved_at = now(), resolution = 'confirmed'
    where company_id = v_event.company_id and request_id = v_event.request_id and kind = 'ticket_unknown' and state = 'open';
    update portal.alerts set state = 'resolved', resolved_at = now()
    where company_id = v_event.company_id and object_type = 'request' and object_id = v_event.request_id
      and kind = 'delivery_ambiguous' and state <> 'resolved';
    perform portal_private.delivery_problem_refresh(v_event.company_id, v_event.request_id);
    perform portal_private.request_event(v_event.company_id, v_event.request_id, null, 'worker',
      'ticket.linked', null, null, v_revision);
    perform portal_private.audit_write(v_event.company_id, null, 'worker', 'ticket.reconcile', 'request',
      v_event.request_id, 'success', jsonb_build_object('outcome', 'found'));
    return jsonb_build_object('applied', true, 'state', 'linked');
  end if;

  -- The helpdesk reliably has no ticket for this reference. Give it time to be consistent,
  -- then allow one more attempt within the normal attempt budget.
  if v_event.sending_started_at is not null and v_event.sending_started_at > now() - interval '2 minutes' then
    return jsonb_build_object('applied', false, 'state', 'unknown');
  end if;
  if v_event.attempts >= v_event.max_attempts then
    return jsonb_build_object('applied', false, 'state', 'unknown');
  end if;
  update portal.outbox_events set
    state = 'pending', available_at = now(), last_error_code = null, sending_started_at = null, updated_at = now()
  where id = v_event.id;
  update portal.ticket_links set state = 'queued', updated_at = now()
  where company_id = v_event.company_id and request_id = v_event.request_id;
  update portal.reconciliation_items set state = 'resolved', resolved_at = now(), resolution = 'retried'
  where company_id = v_event.company_id and request_id = v_event.request_id and kind = 'ticket_unknown' and state = 'open';
  update portal.alerts set state = 'resolved', resolved_at = now()
  where company_id = v_event.company_id and object_type = 'request' and object_id = v_event.request_id
    and kind = 'delivery_ambiguous' and state <> 'resolved';
  perform portal_private.delivery_problem_refresh(v_event.company_id, v_event.request_id);
  perform portal_private.audit_write(v_event.company_id, null, 'worker', 'ticket.reconcile', 'request',
    v_event.request_id, 'success', jsonb_build_object('outcome', 'not_found'));
  return jsonb_build_object('applied', true, 'state', 'pending');
end;
$$;

-- ---------------------------------------------------------------------------
-- Stand-in helpdesk used by the mock adapter (local and CI only)
-- ---------------------------------------------------------------------------
create or replace function worker_api.mock_ticket_create(
  p_company_id uuid, p_reference text, p_status text, p_pending boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref text := 'MOCK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
begin
  if p_reference is null or p_reference !~ '^[A-Z]{2,6}-[0-9]{4,9}$' or p_status is null or p_status !~ '^[a-z_]{2,30}$' then
    perform portal_private.fail(422, 'validation', 'reference');
  end if;
  perform portal_private.job_scope(p_company_id);
  insert into portal.mock_tickets (company_id, external_ref, reference, status, pending_marker)
  values (p_company_id, v_ref, p_reference, p_status, coalesce(p_pending, false));
  return jsonb_build_object('externalRef', v_ref);
end;
$$;

create or replace function worker_api.mock_ticket_update(
  p_company_id uuid, p_external_ref text, p_status text, p_pending boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status is null or p_status !~ '^[a-z_]{2,30}$' then
    perform portal_private.fail(422, 'validation', 'status');
  end if;
  perform portal_private.job_scope(p_company_id);
  update portal.mock_tickets set
    status = p_status, pending_marker = coalesce(p_pending, false), updates = updates + 1, updated_at = now()
  where company_id = p_company_id and external_ref = p_external_ref;
  return jsonb_build_object('updated', found);
end;
$$;

create or replace function worker_api.mock_ticket_lookup(p_company_id uuid, p_reference text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ref text;
  v_count integer;
begin
  perform portal_private.job_scope(p_company_id);
  select count(*), min(t.external_ref) into v_count, v_ref
  from portal.mock_tickets t where t.company_id = p_company_id and t.reference = p_reference;
  return jsonb_build_object('found', v_count > 0, 'externalRef', v_ref, 'count', v_count);
end;
$$;

-- ---------------------------------------------------------------------------
-- Liveness
-- ---------------------------------------------------------------------------
create or replace function worker_api.run_start(p_name text, p_outbound_mode text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_outbound_mode is null or p_outbound_mode not in ('mock', 'live') then
    perform portal_private.fail(422, 'validation', 'outboundMode');
  end if;
  update portal_private.worker_state set
    last_started_at = now(), outbound_mode = p_outbound_mode, runs = runs + 1
  where name = p_name;
  if not found then
    perform portal_private.fail(422, 'validation', 'name');
  end if;
  update portal_private.platform_flags set enabled = (p_outbound_mode = 'live'), updated_at = now()
  where flag = 'outbound_enabled' and enabled is distinct from (p_outbound_mode = 'live');
  return jsonb_build_object('serverTime', now());
end;
$$;

create or replace function worker_api.run_finish(p_name text, p_error_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  update portal_private.worker_state set
    last_finished_at = now(),
    last_error_code = case when p_error_code is null then null else portal_private.safe_code(p_error_code, 'unclassified') end
  where name = p_name;
  return jsonb_build_object('serverTime', now());
end;
$$;

call portal_private.apply_function_security();
