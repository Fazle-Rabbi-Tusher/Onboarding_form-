-- =============================================================================
-- 20261214101300_helpdesk.sql
-- Helpdesk destinations (proposed by one operator, approved by another), manual ticket
-- linkage with evidence, reconciliation items, alerts and job administration.
--
-- Nothing here talks to a helpdesk. Delivery is done by workers from outbox events; these
-- functions only decide what a person is allowed to record or release.
-- =============================================================================

alter table portal.ticket_links
  add column synced_marker text check (synced_marker is null or synced_marker ~ '^[0-9]{1,9}:[a-z_]{2,30}:[01]$');

-- A ticket raised by hand during an outage has no adapter.
alter table portal.ticket_links drop constraint ticket_links_adapter_check;
alter table portal.ticket_links add constraint ticket_links_adapter_check
  check (adapter is null or adapter in ('mock', 'email', 'connectwise', 'manual'));

alter table portal.reconciliation_items drop constraint reconciliation_items_kind_check;
alter table portal.reconciliation_items add constraint reconciliation_items_kind_check check (kind in (
  'ticket_unknown', 'ticket_manual_link', 'ticket_manual_update', 'stock_ambiguous', 'identity_triage',
  'delivery_failed', 'corrective_work'));

-- The content of a mapping version never changes after it is proposed, so the reviewer
-- approves exactly what delivery will later use.
create or replace function portal_private.mapping_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception using errcode = 'PT409', message = 'immutable_record';
  end if;
  if new.company_id is distinct from old.company_id or new.id is distinct from old.id
     or new.version is distinct from old.version or new.adapter is distinct from old.adapter
     or new.destination is distinct from old.destination
     or new.destination_digest is distinct from old.destination_digest
     or new.secret_ref is distinct from old.secret_ref
     or new.proposed_by is distinct from old.proposed_by
     or new.proposed_at is distinct from old.proposed_at then
    raise exception using errcode = 'PT409', message = 'immutable_record';
  end if;
  return new;
end;
$$;
create trigger integration_mappings_guard before update or delete on portal.integration_mappings
  for each row execute function portal_private.mapping_guard();

-- Worker liveness, written by workers and read by operators.
create table portal_private.worker_state (
  name text primary key check (name in ('delivery', 'sweep', 'seal')),
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_error_code text check (last_error_code is null or last_error_code ~ '^[a-z0-9_.]{2,60}$'),
  outbound_mode text not null default 'mock' check (outbound_mode in ('mock', 'live')),
  runs bigint not null default 0
);
insert into portal_private.worker_state (name) values ('delivery'), ('sweep'), ('seal');
alter table portal_private.worker_state enable row level security;
alter table portal_private.worker_state force row level security;
grant select on portal_private.worker_state to portal_definer;
grant select, update on portal_private.worker_state to portal_job_definer;
create policy worker_state_operator_read on portal_private.worker_state for select to portal_definer
  using ((select portal_private.rls_is_operator()));
create policy worker_state_job on portal_private.worker_state for all to portal_job_definer
  using (true) with check (true);

-- ---------------------------------------------------------------------------
-- Mappings
-- ---------------------------------------------------------------------------
create or replace function portal_private.mapping_error(p_adapter text, p_destination jsonb, p_secret_ref text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key text;
  v_allowed text[];
begin
  if p_adapter is null or p_adapter not in ('mock', 'email', 'connectwise') then
    return 'adapter';
  end if;
  if p_destination is null or jsonb_typeof(p_destination) <> 'object' then
    return 'destination';
  end if;
  v_allowed := case p_adapter
    when 'mock' then array['queue']
    when 'email' then array['to']
    else array['companyId', 'boardId', 'serviceTypeId', 'contactId', 'priorityId'] end;
  for v_key in select jsonb_object_keys(p_destination) loop
    if not (v_key = any (v_allowed)) then
      return 'destination_unknown_field';
    end if;
  end loop;

  if p_adapter = 'mock' then
    if p_destination ? 'queue' and (jsonb_typeof(p_destination -> 'queue') <> 'string'
        or (p_destination ->> 'queue') !~ '^[A-Za-z0-9 _-]{1,40}$') then
      return 'destination_queue';
    end if;
    if p_secret_ref is not null then
      return 'secret_ref';
    end if;
  elsif p_adapter = 'email' then
    -- One plain mailbox address. No display names, lists or line breaks, so the value can
    -- never add a header or a second recipient.
    if jsonb_typeof(p_destination -> 'to') is distinct from 'string'
       or not portal_private.is_valid_email(p_destination ->> 'to') then
      return 'destination_to';
    end if;
    if p_secret_ref is not null then
      return 'secret_ref';
    end if;
  else
    if not (p_destination ? 'companyId' and p_destination ? 'boardId') then
      return 'destination_required';
    end if;
    for v_key in select jsonb_object_keys(p_destination) loop
      if jsonb_typeof(p_destination -> v_key) <> 'number' or (p_destination ->> v_key) !~ '^[1-9][0-9]{0,8}$' then
        return 'destination_id';
      end if;
    end loop;
    -- The credential itself lives in the server secret store; only its name is recorded.
    if p_secret_ref is null or p_secret_ref !~ '^[A-Z][A-Z0-9_]{2,60}$' then
      return 'secret_ref';
    end if;
  end if;
  return null;
end;
$$;

create or replace function api.mappings_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'mapping.read');
  return jsonb_build_object(
    'mappings', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', m.id, 'version', m.version, 'adapter', m.adapter, 'state', m.state,
        'destination', m.destination, 'secretRef', m.secret_ref,
        'proposedBy', portal_private.user_name(m.proposed_by), 'proposedAt', m.proposed_at,
        'reviewedBy', portal_private.user_name(m.reviewed_by), 'reviewedAt', m.reviewed_at,
        'canReview', m.state = 'proposed' and m.proposed_by <> v_ctx.user_id
                     and portal_private.has_perm(v_ctx, 'mapping.review')) order by m.version desc), '[]'::jsonb)
      from (
        select * from portal.integration_mappings m0
        where m0.company_id = v_ctx.company_id order by m0.version desc limit 20) m),
    'heldEvents', (
      select count(*) from portal.outbox_events e
      where e.company_id = v_ctx.company_id and e.state in ('pending', 'needs_review')
        and e.last_error_code in ('mapping_unavailable', 'mapping_changed')),
    'canPropose', portal_private.has_perm(v_ctx, 'mapping.propose'));
end;
$$;

create or replace function api.mapping_propose(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_adapter text := p_payload ->> 'adapter';
  v_destination jsonb := coalesce(p_payload -> 'destination', '{}'::jsonb);
  v_secret text := nullif(btrim(coalesce(p_payload ->> 'secretRef', '')), '');
  v_error text;
  v_version integer;
  v_id uuid;
begin
  perform portal_private.require_perm(v_ctx, 'mapping.propose');
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'mapping.propose', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_adapter = 'email' and jsonb_typeof(v_destination) = 'object' and jsonb_typeof(v_destination -> 'to') = 'string' then
    v_destination := v_destination || jsonb_build_object('to', lower(btrim(v_destination ->> 'to')));
  end if;
  v_error := portal_private.mapping_error(v_adapter, v_destination, v_secret);
  if v_error is not null then
    perform portal_private.fail(422, 'validation', v_error);
  end if;

  perform portal_private.lock_company(v_ctx.company_id);
  update portal.integration_mappings set state = 'superseded'
  where company_id = v_ctx.company_id and state = 'proposed';
  select coalesce(max(m.version), 0) + 1 into v_version
  from portal.integration_mappings m where m.company_id = v_ctx.company_id;
  insert into portal.integration_mappings
    (company_id, version, adapter, destination, destination_digest, secret_ref, proposed_by)
  values
    (v_ctx.company_id, v_version, v_adapter, v_destination, portal_private.jsonb_digest(v_destination),
     v_secret, v_ctx.user_id)
  returning id into v_id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'mapping.propose', 'mapping', v_id, 'success',
    jsonb_build_object('adapter', v_adapter, 'mapping_version', v_version));
  return portal_private.idem_finish(v_ctx, 'mapping.propose', p_key,
    jsonb_build_object('id', v_id, 'version', v_version, 'state', 'proposed'));
end;
$$;

create or replace function api.mapping_review(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'mappingId');
  v_decision text := p_payload ->> 'decision';
  v_map portal.integration_mappings%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'mapping.review');
  v_existing := portal_private.idem_begin(v_ctx, 'mapping.review', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_decision is null or v_decision not in ('approve', 'reject') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  select * into v_map from portal.integration_mappings
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_map.state <> 'proposed' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_map.proposed_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'mapping.review', v_map.id, v_map.version,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));

  if v_decision = 'approve' then
    update portal.integration_mappings set state = 'superseded'
    where company_id = v_ctx.company_id and state = 'approved';
    update portal.integration_mappings set state = 'approved', reviewed_by = v_ctx.user_id, reviewed_at = now()
    where company_id = v_ctx.company_id and id = v_map.id;
    -- Work that was waiting for a destination can go now.
    update portal.outbox_events set available_at = now(), last_error_code = null, updated_at = now()
    where company_id = v_ctx.company_id and state = 'pending' and last_error_code = 'mapping_unavailable';
    update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now()
    where company_id = v_ctx.company_id and kind = 'mapping_changed' and state <> 'resolved';
  else
    update portal.integration_mappings set state = 'rejected', reviewed_by = v_ctx.user_id, reviewed_at = now()
    where company_id = v_ctx.company_id and id = v_map.id;
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'mapping.review', 'mapping', v_map.id, 'success',
    jsonb_build_object('decision', v_decision, 'adapter', v_map.adapter, 'mapping_version', v_map.version));
  return portal_private.idem_finish(v_ctx, 'mapping.review', p_key, jsonb_build_object(
    'id', v_map.id, 'version', v_map.version,
    'state', case when v_decision = 'approve' then 'approved' else 'rejected' end));
end;
$$;

-- Stopping delivery to a destination needs one operator; starting it needs two.
create or replace function api.mapping_revoke(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'mappingId');
  v_map portal.integration_mappings%rowtype;
begin
  if not (portal_private.has_perm(v_ctx, 'mapping.review') or portal_private.has_perm(v_ctx, 'mapping.propose')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  perform portal_private.require_fresh_step_up(v_ctx);
  select * into v_map from portal.integration_mappings
  where company_id = v_ctx.company_id and id = v_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_map.state not in ('approved', 'proposed') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.integration_mappings set state = 'revoked'
  where company_id = v_ctx.company_id and id = v_map.id;
  if v_map.state = 'approved' then
    insert into portal.alerts (company_id, kind, severity, object_type, object_id, dedupe_key)
    values (v_ctx.company_id, 'mapping_changed', 'warning', 'mapping', v_map.id, 'mapping_revoked:' || v_map.id::text)
    on conflict (company_id, dedupe_key) do nothing;
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'mapping.revoke', 'mapping', v_map.id, 'success',
    jsonb_build_object('adapter', v_map.adapter, 'mapping_version', v_map.version, 'from', v_map.state));
  return jsonb_build_object('id', v_map.id, 'version', v_map.version, 'state', 'revoked');
end;
$$;

-- ---------------------------------------------------------------------------
-- Tickets: reviewed manual linkage and a deliberate retry
-- ---------------------------------------------------------------------------
-- Only ticket and alert problems flag the request itself; a missed courtesy email does not.
create or replace function portal_private.delivery_problem_refresh(p_company_id uuid, p_request_id uuid)
returns void
language sql
set search_path = ''
as $$
  update portal.requests r set delivery_problem = exists (
      select 1 from portal.ticket_links tl
      where tl.company_id = r.company_id and tl.request_id = r.id and tl.state in ('needs_review', 'failed'))
    or exists (
      select 1 from portal.outbox_events e
      where e.company_id = r.company_id and e.request_id = r.id and e.state in ('unknown', 'needs_review', 'failed')
        and e.kind in ('ticket.create', 'ticket.update', 'alert.urgent', 'alert.escalate'))
  where r.company_id = p_company_id and r.id = p_request_id;
$$;

create or replace function api.ticket_link_manual(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_ref text := btrim(coalesce(p_payload ->> 'externalRef', ''));
  v_evidence text := btrim(coalesce(p_payload ->> 'evidenceRef', ''));
  v_request portal.requests%rowtype;
  v_link portal.ticket_links%rowtype;
  v_map portal.integration_mappings%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'ticket.reconcile');
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'ticket.link', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_ref !~ '^[A-Za-z0-9_.:#-]{1,80}$' then
    perform portal_private.fail(422, 'validation', 'externalRef');
  end if;
  if v_evidence !~ '^[A-Za-z0-9 _.:#/-]{2,80}$' then
    perform portal_private.fail(422, 'validation', 'evidenceRef');
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  select * into v_link from portal.ticket_links
  where company_id = v_request.company_id and request_id = v_request.id for update;
  if not found then
    insert into portal.ticket_links (company_id, request_id) values (v_request.company_id, v_request.id)
    returning * into v_link;
  end if;
  if v_link.state in ('queued', 'sending') then
    -- A send is in flight. Linking now could leave two tickets for one request.
    perform portal_private.fail(409, 'conflict', 'delivery_in_progress');
  end if;
  select * into v_map from portal.integration_mappings m
  where m.company_id = v_request.company_id and m.state = 'approved';

  begin
    update portal.ticket_links set
      state = 'linked', external_ref = v_ref, adapter = coalesce(v_map.adapter, 'manual'),
      mapping_version = v_map.version, linked_at = now(), linked_by = v_ctx.user_id, updated_at = now()
    where company_id = v_request.company_id and request_id = v_request.id;
  exception when unique_violation then
    perform portal_private.fail(409, 'conflict', 'reference_in_use');
  end;
  update portal.outbox_events set state = 'superseded', last_error_code = 'manual_link', lease_until = null, updated_at = now()
  where company_id = v_request.company_id and request_id = v_request.id and kind = 'ticket.create'
    and state in ('pending', 'unknown', 'needs_review', 'failed');
  update portal.outbox_events set state = 'pending', available_at = now(), last_error_code = null, updated_at = now()
  where company_id = v_request.company_id and request_id = v_request.id and kind = 'ticket.update'
    and state = 'needs_review';
  update portal.reconciliation_items set
    state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now(), resolution = 'manual_link', evidence_ref = v_evidence
  where company_id = v_request.company_id and request_id = v_request.id and state = 'open'
    and kind in ('ticket_unknown', 'ticket_manual_link', 'delivery_failed');
  update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now()
  where company_id = v_request.company_id and object_type = 'request' and object_id = v_request.id
    and kind in ('delivery_ambiguous', 'delivery_failed') and state <> 'resolved';
  perform portal_private.delivery_problem_refresh(v_request.company_id, v_request.id);
  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'ticket.linked_manually', v_request.state, v_request.state, v_request.revision,
    jsonb_build_object('from', v_link.state));
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'ticket.link', 'request', v_request.id, 'success',
    jsonb_build_object('from', v_link.state, 'adapter', coalesce(v_map.adapter, 'manual')));
  return portal_private.idem_finish(v_ctx, 'ticket.link', p_key, portal_private.request_result(v_ctx, v_request.id));
end;
$$;

-- After an uncertain send, a second ticket is only attempted once a person has checked
-- the helpdesk and confirmed there is none.
create or replace function api.ticket_retry(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_evidence text := btrim(coalesce(p_payload ->> 'evidenceRef', ''));
  v_request portal.requests%rowtype;
  v_link portal.ticket_links%rowtype;
  v_event portal.outbox_events%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'ticket.reconcile');
  perform portal_private.require_fresh_step_up(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'ticket.retry', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  select * into v_link from portal.ticket_links
  where company_id = v_request.company_id and request_id = v_request.id for update;
  if not found or v_link.state not in ('failed', 'needs_review') or v_link.external_ref is not null then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_link.state = 'needs_review' then
    if coalesce(p_payload ->> 'confirmNoTicket', '') <> 'true' then
      perform portal_private.fail(422, 'validation', 'confirmation_required');
    end if;
    if v_evidence !~ '^[A-Za-z0-9 _.:#/-]{2,80}$' then
      perform portal_private.fail(422, 'validation', 'evidenceRef');
    end if;
  end if;
  select * into v_event from portal.outbox_events
  where company_id = v_request.company_id and request_id = v_request.id and kind = 'ticket.create'
  for update;
  if not found or v_event.state not in ('failed', 'unknown', 'needs_review') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.outbox_events set
    state = 'pending', attempts = 0, available_at = now(), last_error_code = null, sending_started_at = null,
    lease_until = null, lease_owner = null, fence = fence + 1, updated_at = now()
  where id = v_event.id;
  update portal.ticket_links set state = 'queued', updated_at = now()
  where company_id = v_request.company_id and request_id = v_request.id;
  update portal.reconciliation_items set
    state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now(), resolution = 'retried',
    evidence_ref = nullif(v_evidence, '')
  where company_id = v_request.company_id and request_id = v_request.id and state = 'open'
    and kind in ('ticket_unknown', 'delivery_failed');
  update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now()
  where company_id = v_request.company_id and object_type = 'request' and object_id = v_request.id
    and kind in ('delivery_ambiguous', 'delivery_failed') and state <> 'resolved';
  perform portal_private.delivery_problem_refresh(v_request.company_id, v_request.id);
  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'ticket.retry_authorised', v_request.state, v_request.state, v_request.revision,
    jsonb_build_object('from', v_link.state));
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'ticket.retry', 'request', v_request.id, 'success', jsonb_build_object('from', v_link.state));
  return portal_private.idem_finish(v_ctx, 'ticket.retry', p_key, portal_private.request_result(v_ctx, v_request.id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Reconciliation items: explicit operator tasks with an owner and evidence
-- ---------------------------------------------------------------------------
create or replace function portal_private.reconciliation_perm(p_kind text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind in ('ticket_unknown', 'ticket_manual_link', 'ticket_manual_update', 'delivery_failed') then 'ticket.reconcile'
    when p_kind = 'stock_ambiguous' then 'stock.read.detail'
    else 'request.fulfil' end;
$$;

create or replace function api.reconciliation_list(p_ctx jsonb, p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_state text := coalesce(p_filters ->> 'state', 'open');
  v_limit integer := portal_private.page_limit(portal_private.int_field(p_filters, 'limit', 100));
  v_offset integer := least(greatest(coalesce(portal_private.int_field(p_filters, 'offset', 100000), 0), 0), 100000);
begin
  if v_state not in ('open', 'resolved') then
    perform portal_private.fail(422, 'validation', 'state');
  end if;
  return jsonb_build_object('items', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id, 'kind', x.kind, 'state', x.state, 'requestId', x.request_id, 'reference', x.reference,
      'productId', x.product_id, 'productName', x.product_name, 'owner', portal_private.user_name(x.owner_id),
      'ownedByMe', x.owner_id = v_ctx.user_id, 'openedAt', x.opened_at, 'resolvedAt', x.resolved_at,
      'resolution', x.resolution, 'evidenceRef', x.evidence_ref) order by x.opened_at desc, x.id), '[]'::jsonb)
    from (
      select i.*, r.reference, p.name as product_name
      from portal.reconciliation_items i
      left join portal.requests r on r.company_id = i.company_id and r.id = i.request_id
      left join portal.products p on p.company_id = i.company_id and p.id = i.product_id
      where i.company_id = v_ctx.company_id and i.state = v_state
        and portal_private.has_perm(v_ctx, portal_private.reconciliation_perm(i.kind))
        and (p_filters ->> 'kind' is null or i.kind = p_filters ->> 'kind')
        and (r.id is null or portal_private.request_visible(v_ctx, r))
      order by i.opened_at desc, i.id
      limit v_limit offset v_offset) x),
    'limit', v_limit, 'offset', v_offset);
end;
$$;

create or replace function api.reconciliation_claim(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_item portal.reconciliation_items%rowtype;
begin
  select * into v_item from portal.reconciliation_items
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'itemId') for update;
  if not found or not portal_private.has_perm(v_ctx, portal_private.reconciliation_perm(v_item.kind)) then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_item.state <> 'open' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.reconciliation_items set owner_id = v_ctx.user_id
  where company_id = v_ctx.company_id and id = v_item.id;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'reconciliation.claim', 'reconciliation_item', v_item.id, 'success', jsonb_build_object('kind', v_item.kind));
  return jsonb_build_object('id', v_item.id, 'state', 'open', 'ownedByMe', true);
end;
$$;

create or replace function api.reconciliation_resolve(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_resolution text := p_payload ->> 'resolution';
  v_evidence text := btrim(coalesce(p_payload ->> 'evidenceRef', ''));
  v_item portal.reconciliation_items%rowtype;
begin
  perform portal_private.require_fresh_step_up(v_ctx);
  if v_resolution is null or v_resolution not in ('confirmed', 'corrected', 'not_required', 'updated_manually', 'escalated') then
    perform portal_private.fail(422, 'validation', 'resolution');
  end if;
  if v_evidence !~ '^[A-Za-z0-9 _.:#/-]{2,80}$' then
    perform portal_private.fail(422, 'validation', 'evidenceRef');
  end if;
  select * into v_item from portal.reconciliation_items
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'itemId') for update;
  if not found or not portal_private.has_perm(v_ctx, portal_private.reconciliation_perm(v_item.kind)) then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_item.state <> 'open' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_item.kind in ('ticket_unknown', 'ticket_manual_link') then
    -- These close only by recording the ticket or by authorising a retry.
    perform portal_private.fail(409, 'conflict', 'use_ticket_action');
  end if;
  update portal.reconciliation_items set
    state = 'resolved', owner_id = coalesce(owner_id, v_ctx.user_id), resolved_by = v_ctx.user_id,
    resolved_at = now(), resolution = v_resolution, evidence_ref = v_evidence
  where company_id = v_ctx.company_id and id = v_item.id;
  if v_item.request_id is not null and v_item.kind = 'delivery_failed' then
    update portal.outbox_events set state = 'cancelled', updated_at = now()
    where company_id = v_ctx.company_id and id = v_item.event_id and state = 'failed' and kind <> 'ticket.create';
    perform portal_private.delivery_problem_refresh(v_ctx.company_id, v_item.request_id);
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'reconciliation.resolve', 'reconciliation_item', v_item.id, 'success',
    jsonb_build_object('kind', v_item.kind, 'outcome', v_resolution));
  return jsonb_build_object('id', v_item.id, 'state', 'resolved');
end;
$$;

-- ---------------------------------------------------------------------------
-- Alerts
-- ---------------------------------------------------------------------------
create or replace function portal_private.alert_visible(p_ctx portal_private.ctx_t, p_kind text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind in ('stock_stale', 'stock_disputed', 'sync_failed')
      then 'stock.read.detail' = any (p_ctx.permissions) or 'stock.reconcile' = any (p_ctx.permissions)
    when p_kind in ('urgent_unacknowledged', 'cutoff_overdue', 'identity_unresolved')
      then 'request.read.work' = any (p_ctx.permissions) or 'request.read.queue' = any (p_ctx.permissions)
    else 'request.read.work' = any (p_ctx.permissions) or 'jobs.read' = any (p_ctx.permissions) end;
$$;

create or replace function api.alerts_list(p_ctx jsonb, p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_state text := coalesce(p_filters ->> 'state', 'active');
  v_limit integer := portal_private.page_limit(portal_private.int_field(p_filters, 'limit', 100));
begin
  if v_state not in ('active', 'resolved') then
    perform portal_private.fail(422, 'validation', 'state');
  end if;
  return jsonb_build_object('alerts', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id, 'kind', a.kind, 'severity', a.severity, 'state', a.state, 'objectType', a.object_type,
      'objectId', a.object_id, 'reference', a.reference, 'dueAt', a.due_at, 'escalatedAt', a.escalated_at,
      'createdAt', a.created_at, 'acknowledgedBy', portal_private.user_name(a.acknowledged_by),
      'acknowledgedAt', a.acknowledged_at, 'resolvedAt', a.resolved_at)
      order by (a.severity = 'urgent') desc, a.created_at desc, a.id), '[]'::jsonb)
    from (
      select a0.*, r.reference
      from portal.alerts a0
      left join portal.requests r
        on a0.object_type = 'request' and r.company_id = a0.company_id and r.id = a0.object_id
      where a0.company_id = v_ctx.company_id
        and ((v_state = 'active' and a0.state <> 'resolved') or (v_state = 'resolved' and a0.state = 'resolved'))
        and portal_private.alert_visible(v_ctx, a0.kind)
        and (r.id is null or portal_private.request_visible(v_ctx, r))
      order by (a0.severity = 'urgent') desc, a0.created_at desc, a0.id
      limit v_limit) a));
end;
$$;

create or replace function api.alert_update(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_action text := p_payload ->> 'action';
  v_alert portal.alerts%rowtype;
begin
  if v_action is null or v_action not in ('acknowledge', 'resolve') then
    perform portal_private.fail(422, 'validation', 'action');
  end if;
  if not (portal_private.has_perm(v_ctx, 'request.fulfil') or portal_private.has_perm(v_ctx, 'jobs.manage')
          or portal_private.has_perm(v_ctx, 'stock.reconcile')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_alert from portal.alerts
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'alertId') for update;
  if not found or not portal_private.alert_visible(v_ctx, v_alert.kind) then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_alert.kind = 'urgent_unacknowledged' then
    -- An urgent request is acknowledged on the request itself, by someone who can work it.
    perform portal_private.fail(409, 'conflict', 'use_request_action');
  end if;
  if v_alert.state = 'resolved' or (v_action = 'acknowledge' and v_alert.state <> 'open') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_action = 'acknowledge' then
    update portal.alerts set state = 'acknowledged', acknowledged_by = v_ctx.user_id, acknowledged_at = now()
    where company_id = v_ctx.company_id and id = v_alert.id;
  else
    update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now(),
      acknowledged_by = coalesce(acknowledged_by, v_ctx.user_id), acknowledged_at = coalesce(acknowledged_at, now())
    where company_id = v_ctx.company_id and id = v_alert.id;
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'alert.' || v_action, 'alert', v_alert.id, 'success', jsonb_build_object('kind', v_alert.kind));
  return jsonb_build_object('id', v_alert.id,
    'state', case when v_action = 'acknowledge' then 'acknowledged' else 'resolved' end);
end;
$$;

-- ---------------------------------------------------------------------------
-- Jobs: what is queued, what is stuck, and a deliberate retry
-- ---------------------------------------------------------------------------
create or replace function api.jobs_list(p_ctx jsonb, p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_limit integer := portal_private.page_limit(portal_private.int_field(p_filters, 'limit', 100));
  v_offset integer := least(greatest(coalesce(portal_private.int_field(p_filters, 'offset', 100000), 0), 0), 100000);
  v_state text := p_filters ->> 'state';
begin
  perform portal_private.require_perm(v_ctx, 'jobs.read');
  if v_state is not null and v_state not in (
    'pending', 'claimed', 'delivered', 'unknown', 'needs_review', 'failed', 'superseded', 'cancelled', 'problem') then
    perform portal_private.fail(422, 'validation', 'state');
  end if;
  return jsonb_build_object(
    'jobs', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', x.id, 'kind', x.kind, 'action', x.action, 'state', x.state, 'attempts', x.attempts,
        'maxAttempts', x.max_attempts, 'lastErrorCode', x.last_error_code, 'priority', x.priority,
        'createdAt', x.created_at, 'availableAt', x.available_at, 'deliveredAt', x.delivered_at,
        'requestId', x.request_id, 'reference', x.reference,
        'canRetry', x.state = 'failed' and x.kind <> 'ticket.create'
                    and portal_private.has_perm(v_ctx, 'jobs.manage')) order by x.seq desc), '[]'::jsonb)
      from (
        select e.*, r.reference
        from portal.outbox_events e
        left join portal.requests r on r.company_id = e.company_id and r.id = e.request_id
        where e.company_id = v_ctx.company_id
          and (v_state is null or e.state = v_state
               or (v_state = 'problem' and e.state in ('unknown', 'needs_review', 'failed')))
          and (p_filters ->> 'kind' is null or e.kind = p_filters ->> 'kind')
        order by e.seq desc
        limit v_limit offset v_offset) x),
    'counts', (
      select coalesce(jsonb_object_agg(s.state, s.n), '{}'::jsonb)
      from (select e.state, count(*) as n from portal.outbox_events e
            where e.company_id = v_ctx.company_id and e.created_at > now() - interval '30 days'
            group by e.state) s),
    'deliveryPaused', (select c.delivery_paused from portal.companies c where c.id = v_ctx.company_id),
    'limit', v_limit, 'offset', v_offset);
end;
$$;

create or replace function api.job_retry(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_event portal.outbox_events%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'jobs.manage');
  perform portal_private.require_fresh_step_up(v_ctx);
  select * into v_event from portal.outbox_events
  where company_id = v_ctx.company_id and id = portal_private.try_uuid(p_payload ->> 'eventId') for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_event.kind = 'ticket.create' then
    -- A second ticket must never be created by a blind retry.
    perform portal_private.fail(409, 'conflict', 'use_ticket_action');
  end if;
  if v_event.state <> 'failed' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.outbox_events set
    state = 'pending', attempts = 0, available_at = now(), last_error_code = null, sending_started_at = null,
    lease_until = null, lease_owner = null, fence = fence + 1, updated_at = now()
  where id = v_event.id;
  update portal.reconciliation_items set
    state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now(), resolution = 'retried'
  where company_id = v_ctx.company_id and event_id = v_event.id and state = 'open' and kind = 'delivery_failed';
  if v_event.request_id is not null then
    perform portal_private.delivery_problem_refresh(v_ctx.company_id, v_event.request_id);
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'job.retry', 'outbox_event', v_event.id, 'success', jsonb_build_object('kind', v_event.kind));
  return jsonb_build_object('id', v_event.id, 'state', 'pending');
end;
$$;

-- IC workspace overview across companies: counts and ages only.
create or replace function api.admin_jobs()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.control_ctx('control.jobs.manage');
begin
  return jsonb_build_object(
    'serverTime', now(),
    'workers', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', w.name, 'lastStartedAt', w.last_started_at, 'lastFinishedAt', w.last_finished_at,
        'lastErrorCode', w.last_error_code, 'outboundMode', w.outbound_mode, 'runs', w.runs,
        'stale', w.last_finished_at is null or w.last_finished_at < now() - interval '10 minutes') order by w.name), '[]'::jsonb)
      from portal_private.worker_state w),
    'companies', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'companyId', q.company_id, 'name', coalesce(c.display_name, 'Restricted'),
        'deliveryPaused', c.delivery_paused, 'pending', q.pending, 'claimed', q.claimed,
        'problem', q.problem, 'oldestPendingSeconds', q.oldest_seconds)
        order by q.problem desc, q.oldest_seconds desc nulls last), '[]'::jsonb)
      from (
        select e.company_id,
               count(*) filter (where e.state = 'pending') as pending,
               count(*) filter (where e.state = 'claimed') as claimed,
               count(*) filter (where e.state in ('unknown', 'needs_review', 'failed')) as problem,
               floor(extract(epoch from now() - min(e.available_at) filter (where e.state = 'pending')))::bigint as oldest_seconds
        from portal.outbox_events e
        where e.state in ('pending', 'claimed', 'unknown', 'needs_review', 'failed')
        group by e.company_id
        order by 4 desc, 2 desc
        limit 200) q
      left join portal.companies c on c.id = q.company_id),
    'urgentAlerts', (
      select count(*) from portal.alerts a where a.state = 'open' and a.severity = 'urgent'),
    'viewer', v_ctx.user_id is not null);
end;
$$;

call portal_private.apply_function_security();
