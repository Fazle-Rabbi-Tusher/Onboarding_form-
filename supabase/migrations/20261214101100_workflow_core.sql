-- =============================================================================
-- 20261214101100_workflow_core.sql
-- Request submission, drafts and scoped queries.
--
-- The decision state (submitted, approved, ...) is tracked separately from the delivery
-- state (ticket link) and the seat state (request lines). Submission freezes the answers
-- against the published form version, allocates a per-company reference and writes the
-- audit event and outbox events in the same transaction, so there is one committed effect
-- or none.
-- =============================================================================

alter table portal.requests
  add column subject_label text check (subject_label is null or length(subject_label) <= 160);

-- Outbox insert with a per-company growth bound. When a company's queue is full,
-- low-value notifications are dropped and flagged; tickets and urgent alerts never are.
create or replace function portal_private.enqueue(
  p_company_id uuid,
  p_stream text,
  p_kind text,
  p_action text,
  p_dedupe_key text,
  p_payload jsonb,
  p_priority integer default 5,
  p_request_id uuid default null,
  p_revision integer default null,
  p_available_at timestamptz default null)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_kind in ('notify.email', 'reminder.reconcile') and (
    select count(*) from portal.outbox_events e
    where e.company_id = p_company_id and e.state = 'pending') >= 2000 then
    insert into portal.alerts (company_id, kind, severity, dedupe_key)
    values (p_company_id, 'queue_backlog', 'warning', 'queue_backlog:' || to_char(now(), 'YYYYMMDD'))
    on conflict (company_id, dedupe_key) do nothing;
    return null;
  end if;
  insert into portal.outbox_events
    (company_id, stream, kind, action, dedupe_key, payload, priority, request_id, revision, available_at)
  values
    (p_company_id, p_stream, p_kind, p_action, p_dedupe_key, coalesce(p_payload, '{}'::jsonb),
     p_priority, p_request_id, p_revision, coalesce(p_available_at, now()))
  on conflict (company_id, dedupe_key) do nothing
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function portal_private.user_name(p_user_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select p.display_name from portal_private.profiles p where p.user_id = p_user_id;
$$;

create or replace function portal_private.request_event(
  p_company_id uuid, p_request_id uuid, p_actor uuid, p_actor_kind text, p_action text,
  p_from text, p_to text, p_revision integer, p_detail jsonb default '{}'::jsonb)
returns void
language sql
set search_path = ''
as $$
  insert into portal.request_events
    (company_id, request_id, actor_id, actor_kind, action, from_state, to_state, revision, detail)
  values
    (p_company_id, p_request_id, p_actor, p_actor_kind, p_action, p_from, p_to, p_revision,
     portal_private.audit_detail(p_detail));
$$;

-- Notifications carry a template and identifiers only. The worker resolves recipients from
-- current state when it sends, so nothing personal sits in the queue.
create or replace function portal_private.notify(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_template text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform portal_private.enqueue(p_company_id, 'notify:' || p_request_id::text, 'notify.email', p_template,
    'notify.' || p_template || ':' || p_request_id::text || ':' || p_revision::text,
    jsonb_build_object('template', p_template, 'request_id', p_request_id, 'revision', p_revision),
    5, p_request_id, p_revision);
end;
$$;

-- One helpdesk link per company and request. 'create' and 'create_pending' share a single
-- dedupe key, so a request can never get two tickets; later actions update that ticket.
create or replace function portal_private.ticket_enqueue(p_request portal.requests, p_action text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_link portal.ticket_links%rowtype;
  v_priority integer := case when p_request.urgent then 1 else 3 end;
begin
  select * into v_link from portal.ticket_links
  where company_id = p_request.company_id and request_id = p_request.id for update;
  if not found then
    insert into portal.ticket_links (company_id, request_id) values (p_request.company_id, p_request.id)
    returning * into v_link;
  end if;
  if p_action in ('create', 'create_pending') then
    if v_link.state <> 'none' then
      return;
    end if;
    perform portal_private.enqueue(p_request.company_id, 'ticket:' || p_request.id::text, 'ticket.create', p_action,
      'ticket.create:' || p_request.id::text,
      jsonb_build_object('request_id', p_request.id, 'revision', p_request.revision),
      v_priority, p_request.id, p_request.revision);
    update portal.ticket_links set state = 'queued', pending_marker = (p_action = 'create_pending'), updated_at = now()
    where company_id = p_request.company_id and request_id = p_request.id;
  else
    if v_link.state = 'none' then
      return;
    end if;
    perform portal_private.enqueue(p_request.company_id, 'ticket:' || p_request.id::text, 'ticket.update', p_action,
      'ticket.update:' || p_request.id::text || ':' || p_request.revision::text || ':' || p_action,
      jsonb_build_object('request_id', p_request.id, 'revision', p_request.revision),
      v_priority, p_request.id, p_request.revision);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Lines, requirements and tasks
-- ---------------------------------------------------------------------------
create or replace function portal_private.request_lines_build(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_bound jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_item jsonb;
  v_n integer := 0;
  v_model text;
begin
  for v_item in select * from jsonb_array_elements(coalesce(p_bound #> '{software,value}', '[]'::jsonb)) loop
    v_n := v_n + 1;
    select p.model into v_model from portal.products p
    where p.company_id = p_company_id and p.id = (v_item ->> 'productId')::uuid;
    insert into portal.request_lines (company_id, request_id, revision, line_no, kind, product_id, quantity, stock_state)
    values (p_company_id, p_request_id, p_revision, v_n, 'software', (v_item ->> 'productId')::uuid,
            (v_item ->> 'quantity')::integer, case when v_model = 'seat' then 'pending' else 'not_tracked' end);
  end loop;
  for v_item in select * from jsonb_array_elements(coalesce(p_bound #> '{licenceReturn,value}', '[]'::jsonb)) loop
    v_n := v_n + 1;
    select p.model into v_model from portal.products p
    where p.company_id = p_company_id and p.id = (v_item ->> 'productId')::uuid;
    insert into portal.request_lines (company_id, request_id, revision, line_no, kind, product_id, quantity, stock_state)
    values (p_company_id, p_request_id, p_revision, v_n, 'licence_return', (v_item ->> 'productId')::uuid, 1,
            case when v_model = 'seat' then 'pending' else 'not_tracked' end);
  end loop;
  for v_item in select * from jsonb_array_elements(coalesce(p_bound #> '{purchase,value}', '[]'::jsonb)) loop
    v_n := v_n + 1;
    insert into portal.request_lines (company_id, request_id, revision, line_no, kind, product_id, quantity, stock_state)
    values (p_company_id, p_request_id, p_revision, v_n, 'purchase', (v_item ->> 'productId')::uuid,
            (v_item ->> 'quantity')::integer, 'none');
  end loop;
  for v_item in select * from jsonb_array_elements(coalesce(p_bound #> '{accessLines,value}', '[]'::jsonb)) loop
    v_n := v_n + 1;
    insert into portal.request_lines
      (company_id, request_id, revision, line_no, kind, resource_type, resource_label, quantity, stock_state)
    values (p_company_id, p_request_id, p_revision, v_n,
            case when v_item ->> 'action' = 'add' then 'access_add' else 'access_remove' end,
            v_item ->> 'resourceType', v_item ->> 'label', 1, 'none');
  end loop;
  return v_n;
end;
$$;

-- For "Revoke all access" the server adds a return line for every seat the leaver is
-- recorded as holding, so the checklist is complete without the requester seeing who
-- holds what.
create or replace function portal_private.offboard_auto_lines(p_request portal.requests)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_asg record;
  v_n integer;
  v_added integer := 0;
begin
  if p_request.kind <> 'offboard' or p_request.subject_employee_id is null then
    return 0;
  end if;
  select coalesce(max(l.line_no), 0) into v_n from portal.request_lines l
  where l.company_id = p_request.company_id and l.request_id = p_request.id and l.revision = p_request.revision;
  for v_asg in
    select a.product_id from portal.assignments a
    where a.company_id = p_request.company_id and a.employee_id = p_request.subject_employee_id
      and a.state = 'active'
      and not exists (
        select 1 from portal.request_lines l
        where l.company_id = a.company_id and l.request_id = p_request.id and l.revision = p_request.revision
          and l.kind = 'licence_return' and l.product_id = a.product_id)
    order by a.product_id
  loop
    v_n := v_n + 1;
    insert into portal.request_lines
      (company_id, request_id, revision, line_no, kind, product_id, resource_type, quantity, stock_state)
    values (p_request.company_id, p_request.id, p_request.revision, v_n, 'licence_return', v_asg.product_id,
            'auto', 1, 'pending');
    v_added := v_added + 1;
  end loop;
  return v_added;
end;
$$;

create or replace function portal_private.tasks_for_lines(p_request portal.requests)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_line record;
  v_count integer := 0;
begin
  for v_line in
    select l.*, p.name as product_name
    from portal.request_lines l
    left join portal.products p on p.company_id = l.company_id and p.id = l.product_id
    where l.company_id = p_request.company_id and l.request_id = p_request.id and l.revision = p_request.revision
    order by l.line_no
  loop
    if v_line.kind = 'software' then
      insert into portal.tasks
        (company_id, request_id, revision, code, label, kind, timing, line_no, product_id, quantity,
         state, blocked_reason, sort_order)
      values (p_request.company_id, p_request.id, p_request.revision, 'licence.assign',
              left('Assign licence: ' || v_line.product_name, 200), 'licence_assign', 'any', v_line.line_no,
              v_line.product_id, v_line.quantity,
              case when v_line.stock_state in ('short', 'unverified') then 'blocked' else 'pending' end,
              case when v_line.stock_state in ('short', 'unverified') then 'awaiting_stock' end,
              500 + v_line.line_no)
      on conflict do nothing;
    elsif v_line.kind = 'licence_return' then
      insert into portal.tasks
        (company_id, request_id, revision, code, label, kind, timing, line_no, product_id, quantity, sort_order)
      values (p_request.company_id, p_request.id, p_request.revision, 'licence.release',
              left(case when v_line.stock_state = 'unowned' then 'Confirm holder and release licence: '
                        else 'Release licence: ' end || v_line.product_name, 200),
              'licence_release', 'at_effective', v_line.line_no, v_line.product_id, 1, 500 + v_line.line_no)
      on conflict do nothing;
    elsif v_line.kind in ('access_add', 'access_remove') then
      insert into portal.tasks
        (company_id, request_id, revision, code, label, kind, timing, line_no, sort_order)
      values (p_request.company_id, p_request.id, p_request.revision,
              case when v_line.kind = 'access_add' then 'access.add' else 'access.remove' end,
              left(case when v_line.kind = 'access_add' then 'Add access: ' else 'Remove access: ' end
                   || initcap(replace(v_line.resource_type, '_', ' ')) || ' – ' || v_line.resource_label, 200),
              'checklist', 'any', v_line.line_no, 500 + v_line.line_no)
      on conflict do nothing;
    elsif v_line.kind = 'purchase' then
      insert into portal.tasks
        (company_id, request_id, revision, code, label, kind, timing, line_no, product_id, quantity, sort_order)
      values (p_request.company_id, p_request.id, p_request.revision, 'procurement.confirm',
              left('Record procurement confirmation: ' || v_line.product_name || ' × ' || v_line.quantity::text, 200),
              'procurement', 'any', v_line.line_no, v_line.product_id, v_line.quantity, 500 + v_line.line_no)
      on conflict do nothing;
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- The technician checklist comes from the published form snapshot and the frozen answers.
create or replace function portal_private.tasks_generate(p_request portal.requests, p_schema jsonb, p_answers jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_section jsonb;
  v_field jsonb;
  v_task jsonb;
  v_opt jsonb;
  v_value jsonb;
  v_revoke_all boolean;
  v_forced boolean;
  v_sort integer := 0;
  v_index integer;
begin
  select coalesce((p_answers ->> (f ->> 'id'))::boolean, false) into v_revoke_all
  from jsonb_array_elements(p_schema -> 'sections') s, jsonb_array_elements(s -> 'fields') f
  where f ->> 'binding' = 'revokeAll'
  limit 1;
  v_revoke_all := coalesce(v_revoke_all, false);

  if p_request.subject_unresolved then
    insert into portal.tasks (company_id, request_id, revision, code, label, kind, sort_order)
    values (p_request.company_id, p_request.id, p_request.revision, 'identity.resolve',
            'Resolve the employee identity (restricted)', 'triage', 1)
    on conflict do nothing;
  end if;

  for v_section in select * from jsonb_array_elements(p_schema -> 'sections') loop
    for v_field in select * from jsonb_array_elements(v_section -> 'fields') loop
      continue when not (v_field ? 'task');
      v_task := v_field -> 'task';
      v_value := p_answers -> (v_field ->> 'id');
      v_forced := v_revoke_all and coalesce(v_field ->> 'group', '') = 'removal';
      if not v_forced then
        if not coalesce((v_task ->> 'always')::boolean, false)
           and not portal_private.form_answer_present(v_value) then
          continue;
        end if;
        if v_task ? 'when' and not portal_private.form_cond(v_task -> 'when', p_answers) then
          continue;
        end if;
      end if;
      v_sort := v_sort + 10;
      if coalesce((v_task ->> 'perOption')::boolean, false) then
        v_index := 0;
        for v_opt in select * from jsonb_array_elements(v_field -> 'options') loop
          v_index := v_index + 1;
          if v_forced or coalesce(v_value @> jsonb_build_array(v_opt -> 'value'), false) then
            insert into portal.tasks (company_id, request_id, revision, code, label, kind, timing, line_no, sort_order)
            values (p_request.company_id, p_request.id, p_request.revision, v_task ->> 'code',
                    left((v_task ->> 'label') || ': ' || (v_opt ->> 'label'), 200),
                    coalesce(v_task ->> 'kind', 'checklist'), coalesce(v_task ->> 'timing', 'any'),
                    v_index, v_sort)
            on conflict do nothing;
          end if;
        end loop;
      else
        insert into portal.tasks (company_id, request_id, revision, code, label, kind, timing, sort_order)
        values (p_request.company_id, p_request.id, p_request.revision, v_task ->> 'code',
                left(v_task ->> 'label', 200), coalesce(v_task ->> 'kind', 'checklist'),
                coalesce(v_task ->> 'timing', 'any'), v_sort)
        on conflict do nothing;
      end if;
    end loop;
  end loop;

  perform portal_private.tasks_for_lines(p_request);
  return (select count(*)::integer from portal.tasks t
          where t.company_id = p_request.company_id and t.request_id = p_request.id and t.revision = p_request.revision);
end;
$$;

-- ---------------------------------------------------------------------------
-- Shared intake used by submit and revise: validate, resolve time and subject, classify.
-- Returns everything the caller needs to write the request row.
-- ---------------------------------------------------------------------------
create or replace function portal_private.request_intake(
  p_ctx portal_private.ctx_t, p_kind text, p_form_id uuid, p_payload jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_company portal.companies%rowtype;
  v_form portal.forms%rowtype;
  v_version portal.form_versions%rowtype;
  v_valid jsonb;
  v_bound jsonb;
  v_immediate boolean := false;
  v_time jsonb;
  v_effective timestamptz;
  v_local text;
  v_zone text;
  v_offset text;
  v_subject uuid;
  v_unresolved boolean := false;
  v_matches integer;
  v_ref text;
  v_dest text;
  v_sensitive boolean := false;
  v_label text;
  v_item jsonb;
begin
  select * into v_company from portal.companies where id = p_ctx.company_id;
  select * into v_form from portal.forms
  where company_id = p_ctx.company_id and id = p_form_id and kind = p_kind;
  if not found or v_form.published_version is null then
    perform portal_private.fail(404, 'not_found');
  end if;
  if coalesce(p_payload ->> 'formVersion', '') !~ '^[0-9]{1,6}$'
     or (p_payload ->> 'formVersion')::integer <> v_form.published_version then
    -- The template changed while the form was open: the user must review the new version.
    perform portal_private.fail(409, 'form_version_changed');
  end if;
  select * into v_version from portal.form_versions
  where company_id = p_ctx.company_id and form_id = p_form_id and version = v_form.published_version;

  v_valid := portal_private.form_validate(p_ctx.company_id, p_kind, v_version.schema, p_payload -> 'answers');
  if jsonb_array_length(v_valid -> 'errors') > 0 then
    perform portal_private.fail(422, 'validation', (v_valid -> 'errors')::text);
  end if;
  v_bound := v_valid -> 'bound';

  if p_payload ? 'immediate' then
    if jsonb_typeof(p_payload -> 'immediate') <> 'boolean' then
      perform portal_private.fail(422, 'validation', '[{"field":"_time","code":"type"}]');
    end if;
    v_immediate := (p_payload ->> 'immediate')::boolean;
  end if;
  if v_immediate and p_kind <> 'offboard' then
    perform portal_private.fail(422, 'validation', '[{"field":"_time","code":"immediate_not_allowed"}]');
  end if;
  if v_immediate or (p_kind = 'purchase' and nullif(p_payload ->> 'effectiveLocal', '') is null) then
    -- "Immediate" always means the server's clock, never the browser's.
    v_effective := now();
    v_zone := v_company.timezone;
    v_local := to_char(v_effective at time zone v_zone, 'YYYY-MM-DD"T"HH24:MI:SS');
    v_offset := portal_private.zone_offset(v_effective, v_zone);
  else
    v_zone := coalesce(nullif(p_payload ->> 'timeZone', ''), v_company.timezone);
    v_time := portal_private.resolve_local_time(
      p_payload ->> 'effectiveLocal', v_zone, nullif(p_payload ->> 'offset', ''));
    if v_time ->> 'status' <> 'ok' then
      perform portal_private.fail(422, 'validation', jsonb_build_array(jsonb_build_object(
        'field', '_time', 'code', 'time_' || (v_time ->> 'status'),
        'offsets', coalesce(v_time -> 'offsets', '[]'::jsonb)))::text);
    end if;
    v_effective := (v_time ->> 'instant')::timestamptz;
    v_offset := v_time ->> 'offset';
    v_local := p_payload ->> 'effectiveLocal';
    if v_effective > now() + interval '2 years' or v_effective < now() - interval '31 days' then
      perform portal_private.fail(422, 'validation', '[{"field":"_time","code":"time_range"}]');
    end if;
  end if;

  -- Private subject resolution. The response never confirms whether an employee exists.
  if v_bound ? 'subject' then
    if (v_bound #> '{subject,value}') ? 'employeeId' then
      if not (portal_private.has_perm(p_ctx, 'employee.directory.read')
              or portal_private.has_perm(p_ctx, 'employee.read.work')) then
        perform portal_private.fail(422, 'validation', jsonb_build_array(jsonb_build_object(
          'field', v_bound #>> '{subject,field}', 'code', 'employee'))::text);
      end if;
      select e.id, e.given_name || ' ' || e.family_name into v_subject, v_label
      from portal.employees e
      where e.company_id = p_ctx.company_id and e.id = (v_bound #>> '{subject,value,employeeId}')::uuid
        and e.state <> 'left';
      if not found then
        perform portal_private.fail(422, 'validation', jsonb_build_array(jsonb_build_object(
          'field', v_bound #>> '{subject,field}', 'code', 'employee'))::text);
      end if;
    else
      v_ref := v_bound #>> '{subject,value,ref}';
      select count(*), (array_agg(e.id))[1] into v_matches, v_subject
      from portal.employees e
      where e.company_id = p_ctx.company_id and e.state <> 'left'
        and (e.employee_ref = v_ref or lower(e.work_email) = lower(v_ref));
      if v_matches <> 1 then
        v_subject := null;
        v_unresolved := true;
      end if;
      v_label := v_ref;
    end if;
  end if;

  -- External forwarding is blocked by default. Where a reviewed company policy allows it,
  -- it still needs its own approval from a separate person.
  if coalesce((v_bound #>> '{forwardingEnabled,value}')::boolean, false) then
    v_dest := v_bound #>> '{forwardingDestination,value}';
    if not exists (
      select 1 from portal.company_domains d
      where d.company_id = p_ctx.company_id and d.state = 'verified'
        and d.domain = portal_private.email_domain(v_dest)) then
      if not v_company.external_forwarding_allowed then
        perform portal_private.fail(422, 'validation', jsonb_build_array(jsonb_build_object(
          'field', v_bound #>> '{forwardingDestination,field}', 'code', 'forwarding_external_blocked'))::text);
      end if;
      v_sensitive := true;
    end if;
  end if;

  if p_kind = 'onboard' then
    v_label := btrim(coalesce(v_bound #>> '{givenName,value}', '') || ' ' || coalesce(v_bound #>> '{familyName,value}', ''));
  elsif p_kind = 'purchase' then
    v_item := v_bound #> '{purchase,value,0}';
    select p.name || ' × ' || (v_item ->> 'quantity')
        || case when jsonb_array_length(v_bound #> '{purchase,value}') > 1
                then ' and ' || (jsonb_array_length(v_bound #> '{purchase,value}') - 1)::text || ' more' else '' end
      into v_label
    from portal.products p where p.company_id = p_ctx.company_id and p.id = (v_item ->> 'productId')::uuid;
  end if;

  return jsonb_build_object(
    'form_version', v_version.version,
    'schema_hash', encode(v_version.schema_hash, 'hex'),
    'answers', v_valid -> 'answers',
    'bound', v_bound,
    'immediate', v_immediate,
    'effective_at', v_effective,
    'effective_local', v_local,
    'time_zone', v_zone,
    'utc_offset', v_offset,
    'urgent', p_kind = 'offboard' and (v_immediate or v_effective <= now() + interval '4 hours'),
    'subject_employee_id', v_subject,
    'subject_unresolved', v_unresolved,
    'sensitive_forwarding', v_sensitive,
    'label', left(nullif(v_label, ''), 160));
end;
$$;

create or replace function portal_private.requirements_build(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_kind text, p_sensitive boolean)
returns void
language plpgsql
set search_path = ''
as $$
begin
  insert into portal.request_requirements (company_id, request_id, revision, authority)
  values (p_company_id, p_request_id, p_revision,
          case when p_kind = 'purchase' then 'approve.purchase' else 'approve.standard' end);
  if p_sensitive then
    insert into portal.request_requirements (company_id, request_id, revision, authority)
    values (p_company_id, p_request_id, p_revision, 'approve.forwarding');
  end if;
end;
$$;

-- Urgent work alerts authorised staff at submission, whichever ticket mode applies.
create or replace function portal_private.urgent_alert(p_request portal.requests)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_minutes integer;
begin
  select c.urgent_ack_minutes into v_minutes from portal.companies c where c.id = p_request.company_id;
  insert into portal.alerts (company_id, kind, severity, object_type, object_id, dedupe_key, due_at)
  values (p_request.company_id, 'urgent_unacknowledged', 'urgent', 'request', p_request.id,
          'urgent:' || p_request.id::text, now() + make_interval(mins => v_minutes))
  on conflict (company_id, dedupe_key) do nothing;
  perform portal_private.enqueue(p_request.company_id, 'alert:' || p_request.id::text, 'alert.urgent', 'notify',
    'alert.urgent:' || p_request.id::text,
    jsonb_build_object('request_id', p_request.id, 'revision', p_request.revision), 1, p_request.id, p_request.revision);
end;
$$;

-- ---------------------------------------------------------------------------
-- Submit
-- ---------------------------------------------------------------------------
create or replace function api.request_submit(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_kind text := p_payload ->> 'kind';
  v_form_id uuid := portal_private.try_uuid(p_payload ->> 'formId');
  v_draft_id uuid := portal_private.try_uuid(p_payload ->> 'draftId');
  v_company portal.companies%rowtype;
  v_in jsonb;
  v_request portal.requests%rowtype;
  v_seq integer;
  v_result jsonb;
begin
  perform portal_private.require_perm(v_ctx, 'request.create');
  v_existing := portal_private.idem_begin(v_ctx, 'request.submit', p_key, p_payload);
  if v_existing is not null then
    -- A replay returns the committed result only while the caller can still see it.
    if not exists (select 1 from portal.requests r
                   where r.company_id = v_ctx.company_id and r.id = (v_existing ->> 'id')::uuid
                     and r.created_by = v_ctx.user_id) then
      perform portal_private.fail(404, 'not_found');
    end if;
    return v_existing;
  end if;
  if v_kind is null or v_kind not in ('onboard', 'offboard', 'change', 'purchase') then
    perform portal_private.fail(422, 'validation', '[{"field":"_form","code":"kind"}]');
  end if;
  if exists (select 1 from jsonb_object_keys(p_payload) k
             where k not in ('kind', 'formId', 'formVersion', 'immediate', 'effectiveLocal', 'timeZone',
                             'offset', 'answers', 'draftId')) then
    perform portal_private.fail(422, 'validation', '[{"field":"_form","code":"unknown_field"}]');
  end if;
  select * into v_company from portal.companies where id = v_ctx.company_id;
  v_in := portal_private.request_intake(v_ctx, v_kind, v_form_id, p_payload);

  update portal.company_counters set next_reference = next_reference + 1
  where company_id = v_ctx.company_id
  returning next_reference - 1 into v_seq;

  insert into portal.requests
    (company_id, reference, kind, form_id, created_by, state, revision, urgent, immediate,
     effective_at, effective_local, time_zone, utc_offset, subject_employee_id, subject_unresolved,
     awaiting_identity, sensitive_forwarding, subject_label)
  values
    (v_ctx.company_id, v_company.reference_prefix || '-' || lpad(v_seq::text, 4, '0'), v_kind, v_form_id,
     v_ctx.user_id, 'submitted', 1, (v_in ->> 'urgent')::boolean, (v_in ->> 'immediate')::boolean,
     (v_in ->> 'effective_at')::timestamptz, v_in ->> 'effective_local', v_in ->> 'time_zone',
     v_in ->> 'utc_offset', (v_in ->> 'subject_employee_id')::uuid, (v_in ->> 'subject_unresolved')::boolean,
     (v_in ->> 'subject_unresolved')::boolean, (v_in ->> 'sensitive_forwarding')::boolean, v_in ->> 'label')
  returning * into v_request;

  insert into portal.request_revisions
    (company_id, request_id, revision, form_version, schema_hash, answers, answers_hash, created_by)
  values
    (v_ctx.company_id, v_request.id, 1, (v_in ->> 'form_version')::integer, decode(v_in ->> 'schema_hash', 'hex'),
     v_in -> 'answers', portal_private.jsonb_digest(v_in -> 'answers'), v_ctx.user_id);
  perform portal_private.request_lines_build(v_ctx.company_id, v_request.id, 1, v_in -> 'bound');
  perform portal_private.requirements_build(v_ctx.company_id, v_request.id, 1, v_kind,
    (v_in ->> 'sensitive_forwarding')::boolean);
  insert into portal.ticket_links (company_id, request_id) values (v_ctx.company_id, v_request.id);

  perform portal_private.request_event(v_ctx.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'request.submitted', null, 'submitted', 1,
    jsonb_build_object('kind', v_kind, 'urgent', v_request.urgent));
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.submit', 'request', v_request.id, 'success',
    jsonb_build_object('kind', v_kind, 'revision', 1, 'urgent', v_request.urgent, 'immediate', v_request.immediate));

  perform portal_private.notify(v_ctx.company_id, v_request.id, 1, 'approval_needed');
  if v_company.ticket_mode = 'on_submission' then
    perform portal_private.ticket_enqueue(v_request, 'create_pending');
  end if;
  if v_request.urgent then
    perform portal_private.urgent_alert(v_request);
  end if;

  if v_draft_id is not null then
    delete from portal.drafts
    where company_id = v_ctx.company_id and id = v_draft_id and owner_id = v_ctx.user_id;
  end if;

  v_result := jsonb_build_object(
    'id', v_request.id, 'reference', v_request.reference, 'revision', 1, 'state', 'submitted',
    'urgent', v_request.urgent,
    'ticketState', (select tl.state from portal.ticket_links tl
                    where tl.company_id = v_ctx.company_id and tl.request_id = v_request.id));
  return portal_private.idem_finish(v_ctx, 'request.submit', p_key, v_result);
end;
$$;

-- ---------------------------------------------------------------------------
-- Drafts: private to their author, bound to the company and form version
-- ---------------------------------------------------------------------------
create or replace function api.draft_save(p_ctx jsonb, p_payload jsonb, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'draftId');
  v_form_id uuid := portal_private.try_uuid(p_payload ->> 'formId');
  v_answers jsonb := coalesce(p_payload -> 'answers', '{}'::jsonb);
  v_timing jsonb := coalesce(p_payload -> 'timing', '{}'::jsonb);
  v_form portal.forms%rowtype;
  v_schema jsonb;
  v_draft portal.drafts%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'draft.manage');
  select * into v_form from portal.forms where company_id = v_ctx.company_id and id = v_form_id;
  if not found or v_form.published_version is null then
    perform portal_private.fail(404, 'not_found');
  end if;
  if coalesce(p_payload ->> 'formVersion', '') !~ '^[0-9]{1,6}$'
     or (p_payload ->> 'formVersion')::integer <> v_form.published_version then
    perform portal_private.fail(409, 'form_version_changed');
  end if;
  if jsonb_typeof(v_answers) <> 'object' or length(v_answers::text) > 65536
     or jsonb_typeof(v_timing) <> 'object' or length(v_timing::text) > 600 then
    perform portal_private.fail(422, 'validation', '[{"field":"_form","code":"too_large"}]');
  end if;
  if exists (select 1 from jsonb_object_keys(v_timing) k
             where k not in ('immediate', 'effectiveLocal', 'timeZone', 'offset')) then
    perform portal_private.fail(422, 'validation', '[{"field":"_time","code":"unknown_field"}]');
  end if;
  select fv.schema into v_schema from portal.form_versions fv
  where fv.company_id = v_ctx.company_id and fv.form_id = v_form_id and fv.version = v_form.published_version;
  if exists (
    select 1 from jsonb_object_keys(v_answers) k
    where not exists (
      select 1 from jsonb_array_elements(v_schema -> 'sections') s, jsonb_array_elements(s -> 'fields') f
      where f ->> 'id' = k)) then
    perform portal_private.fail(422, 'validation', '[{"field":"_form","code":"unknown_field"}]');
  end if;

  if v_id is null then
    if (select count(*) from portal.drafts d
        where d.company_id = v_ctx.company_id and d.owner_id = v_ctx.user_id) >= 20 then
      perform portal_private.fail(409, 'conflict', 'too_many_drafts');
    end if;
    insert into portal.drafts (company_id, owner_id, kind, form_id, form_version, answers, timing)
    values (v_ctx.company_id, v_ctx.user_id, v_form.kind, v_form_id, v_form.published_version, v_answers, v_timing)
    returning * into v_draft;
  else
    update portal.drafts d set
      answers = v_answers, timing = v_timing, form_version = v_form.published_version,
      expires_at = now() + interval '30 days'
    where d.company_id = v_ctx.company_id and d.id = v_id and d.owner_id = v_ctx.user_id
      and d.form_id = v_form_id and d.row_version = p_expected_version
    returning * into v_draft;
    if not found then
      if exists (select 1 from portal.drafts d
                 where d.company_id = v_ctx.company_id and d.id = v_id and d.owner_id = v_ctx.user_id) then
        perform portal_private.fail(409, 'stale');
      end if;
      perform portal_private.fail(404, 'not_found');
    end if;
  end if;
  return jsonb_build_object('draftId', v_draft.id, 'version', v_draft.row_version, 'updatedAt', v_draft.updated_at);
end;
$$;

create or replace function api.drafts_list(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
begin
  perform portal_private.require_perm(v_ctx, 'draft.manage');
  return jsonb_build_object('drafts', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'draftId', d.id, 'kind', d.kind, 'formId', d.form_id, 'formVersion', d.form_version,
      'updatedAt', d.updated_at, 'expiresAt', d.expires_at,
      'stale', d.form_version is distinct from f.published_version) order by d.updated_at desc), '[]'::jsonb)
    from portal.drafts d
    join portal.forms f on f.company_id = d.company_id and f.id = d.form_id
    where d.company_id = v_ctx.company_id and d.owner_id = v_ctx.user_id and d.expires_at > now()));
end;
$$;

create or replace function api.draft_get(p_ctx jsonb, p_draft_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_draft portal.drafts%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'draft.manage');
  select * into v_draft from portal.drafts
  where company_id = v_ctx.company_id and id = p_draft_id and owner_id = v_ctx.user_id and expires_at > now();
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  return jsonb_build_object(
    'draftId', v_draft.id, 'kind', v_draft.kind, 'formId', v_draft.form_id, 'formVersion', v_draft.form_version,
    'answers', v_draft.answers, 'timing', v_draft.timing, 'version', v_draft.row_version,
    'updatedAt', v_draft.updated_at,
    'stale', v_draft.form_version is distinct from (
      select f.published_version from portal.forms f
      where f.company_id = v_ctx.company_id and f.id = v_draft.form_id));
end;
$$;

create or replace function api.draft_delete(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_id uuid := portal_private.try_uuid(p_payload ->> 'draftId');
begin
  perform portal_private.require_perm(v_ctx, 'draft.manage');
  delete from portal.drafts where company_id = v_ctx.company_id and id = v_id and owner_id = v_ctx.user_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  return jsonb_build_object('deleted', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Scoped queries
-- ---------------------------------------------------------------------------
create or replace function portal_private.ctx_authorities(p_ctx portal_private.ctx_t)
returns text[]
language sql
stable
set search_path = ''
as $$
  select array_remove(array[
    case when 'request.decide' = any (p_ctx.permissions) then 'approve.standard' end,
    case when 'approve.purchase' = any (p_ctx.permissions) then 'approve.purchase' end,
    case when 'approve.forwarding' = any (p_ctx.permissions) then 'approve.forwarding' end], null);
$$;

-- Own requests for requesters, the whole company queue for approvers, approved work (and
-- urgent submissions) for technicians. Company administrators and auditors see none.
create or replace function portal_private.request_visible(p_ctx portal_private.ctx_t, p_request portal.requests)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_request.company_id = p_ctx.company_id and (
    (p_request.created_by = p_ctx.user_id and 'request.read.own' = any (p_ctx.permissions))
    or 'request.read.queue' = any (p_ctx.permissions)
    or ('request.read.work' = any (p_ctx.permissions) and (
          p_request.state in ('approved', 'in_progress', 'completed', 'cancellation_review')
          or (p_request.state = 'submitted' and p_request.urgent)
          or (p_request.state = 'cancelled' and p_request.started_at is not null))));
$$;

create or replace function portal_private.request_is_staff_view(p_ctx portal_private.ctx_t)
returns boolean
language sql
stable
set search_path = ''
as $$
  select 'request.read.queue' = any (p_ctx.permissions) or 'request.read.work' = any (p_ctx.permissions);
$$;

create or replace function portal_private.request_awaiting(p_ctx portal_private.ctx_t, p_request portal.requests)
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    (p_request.state = 'submitted' and p_request.created_by <> p_ctx.user_id
       and not exists (
         select 1 from portal.decisions d
         where d.company_id = p_request.company_id and d.request_id = p_request.id
           and d.revision = p_request.revision and d.actor_id = p_ctx.user_id)
       and exists (
         select 1 from portal.request_requirements q
         where q.company_id = p_request.company_id and q.request_id = p_request.id
           and q.revision = p_request.revision and q.satisfied_by is null
           and q.authority = any (portal_private.ctx_authorities(p_ctx))))
    or (p_request.cancel_requested_at is not null
        and p_request.state in ('approved', 'cancellation_review')
        and 'request.cancel.review' = any (p_ctx.permissions)
        and p_request.cancel_requested_by <> p_ctx.user_id)
    or ('request.fulfil' = any (p_ctx.permissions) and (
          (p_request.state = 'approved' and p_request.cancel_requested_at is null)
          or (p_request.state = 'in_progress' and p_request.assignee_id = p_ctx.user_id)
          or (p_request.urgent and p_request.acknowledged_at is null
              and p_request.state in ('submitted', 'approved', 'in_progress'))));
$$;

create or replace function portal_private.request_row_json(p_ctx portal_private.ctx_t, p_request portal.requests)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_request.id, 'reference', p_request.reference, 'kind', p_request.kind,
    'state', p_request.state, 'revision', p_request.revision,
    'urgent', p_request.urgent, 'immediate', p_request.immediate,
    'effectiveAt', p_request.effective_at, 'effectiveLocal', p_request.effective_local,
    'timeZone', p_request.time_zone, 'utcOffset', p_request.utc_offset,
    'submittedAt', p_request.submitted_at, 'subjectLabel', p_request.subject_label,
    'createdByMe', p_request.created_by = p_ctx.user_id,
    'assignedToMe', p_request.assignee_id is not distinct from p_ctx.user_id,
    'awaitingMe', portal_private.request_awaiting(p_ctx, p_request),
    'cancelRequested', p_request.cancel_requested_at is not null,
    'awaitingProcurement', p_request.awaiting_procurement,
    'deliveryProblem', p_request.delivery_problem,
    'awaitingIdentity', case when portal_private.request_is_staff_view(p_ctx) then p_request.awaiting_identity end,
    'acknowledgedAt', p_request.acknowledged_at,
    'ticketState', (select tl.state from portal.ticket_links tl
                    where tl.company_id = p_request.company_id and tl.request_id = p_request.id),
    'ticketRef', (select tl.external_ref from portal.ticket_links tl
                  where tl.company_id = p_request.company_id and tl.request_id = p_request.id
                    and tl.state = 'linked'),
    'version', p_request.row_version);
$$;

create or replace function api.requests_list(p_ctx jsonb, p_filters jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
  v_scope text := coalesce(nullif(v_filters ->> 'scope', ''), 'all');
  v_state text := nullif(v_filters ->> 'state', '');
  v_kind text := nullif(v_filters ->> 'kind', '');
  v_urgent text := nullif(v_filters ->> 'urgent', '');
  v_reference text := nullif(upper(btrim(coalesce(v_filters ->> 'reference', ''))), '');
  v_limit integer := 25;
  v_offset integer := 0;
  v_rows jsonb;
  v_count integer;
begin
  if not (portal_private.has_perm(v_ctx, 'request.read.own')
          or portal_private.has_perm(v_ctx, 'request.read.queue')
          or portal_private.has_perm(v_ctx, 'request.read.work')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if v_scope not in ('all', 'mine', 'awaiting_me', 'open')
     or (v_state is not null and v_state not in ('submitted', 'approved', 'rejected', 'in_progress', 'completed',
                                                 'cancelled', 'cancellation_review'))
     or (v_kind is not null and v_kind not in ('onboard', 'offboard', 'change', 'purchase'))
     or (v_urgent is not null and v_urgent not in ('true', 'false'))
     or (v_reference is not null and v_reference !~ '^[A-Z]{2,6}-[0-9]{1,9}$')
     or coalesce(v_filters ->> 'limit', '25') !~ '^[0-9]{1,3}$'
     or coalesce(v_filters ->> 'offset', '0') !~ '^[0-9]{1,5}$' then
    perform portal_private.fail(422, 'validation', 'filters');
  end if;
  v_limit := least(greatest(coalesce((v_filters ->> 'limit')::integer, 25), 1), 50);
  v_offset := least(coalesce((v_filters ->> 'offset')::integer, 0), 5000);

  select coalesce(jsonb_agg(x.j order by x.rn), '[]'::jsonb), count(*) into v_rows, v_count
  from (
    select portal_private.request_row_json(v_ctx, r) as j,
           row_number() over (order by r.urgent desc, r.submitted_at desc, r.id) as rn
    from portal.requests r
    where r.company_id = v_ctx.company_id
      and portal_private.request_visible(v_ctx, r)
      and (v_state is null or r.state = v_state)
      and (v_kind is null or r.kind = v_kind)
      and (v_urgent is null or r.urgent = (v_urgent = 'true'))
      and (v_reference is null or r.reference = v_reference)
      and (v_scope <> 'mine' or r.created_by = v_ctx.user_id)
      and (v_scope <> 'open' or r.state in ('submitted', 'approved', 'in_progress', 'cancellation_review'))
      and (v_scope <> 'awaiting_me' or portal_private.request_awaiting(v_ctx, r))
    order by r.urgent desc, r.submitted_at desc, r.id
    limit v_limit + 1 offset v_offset) x;

  return jsonb_build_object(
    'requests', case when v_count > v_limit then v_rows - v_limit else v_rows end,
    'limit', v_limit, 'offset', v_offset, 'hasMore', v_count > v_limit);
end;
$$;

-- Actions the caller may attempt now. These are hints for the interface: every action
-- function re-checks its own guard.
create or replace function portal_private.request_can(p_ctx portal_private.ctx_t, p_request portal.requests)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'decide', p_request.state = 'submitted' and p_request.created_by <> p_ctx.user_id
      and not exists (
        select 1 from portal.decisions d
        where d.company_id = p_request.company_id and d.request_id = p_request.id
          and d.revision = p_request.revision and d.actor_id = p_ctx.user_id)
      and exists (
        select 1 from portal.request_requirements q
        where q.company_id = p_request.company_id and q.request_id = p_request.id
          and q.revision = p_request.revision and q.satisfied_by is null
          and q.authority = any (portal_private.ctx_authorities(p_ctx))),
    'acknowledge', p_request.urgent and p_request.acknowledged_at is null
      and p_request.state in ('submitted', 'approved', 'in_progress')
      and 'request.fulfil' = any (p_ctx.permissions),
    'start', p_request.state = 'approved' and p_request.cancel_requested_at is null
      and 'request.fulfil' = any (p_ctx.permissions),
    'work', p_request.state = 'in_progress' and 'request.fulfil' = any (p_ctx.permissions),
    'complete', p_request.state = 'in_progress' and 'request.fulfil' = any (p_ctx.permissions),
    'revise', p_request.state in ('submitted', 'approved') and p_request.created_by = p_ctx.user_id
      and p_request.cancel_requested_at is null and 'request.create' = any (p_ctx.permissions),
    'cancel', p_request.state in ('submitted', 'approved', 'in_progress')
      and p_request.cancel_requested_at is null
      and (p_request.created_by = p_ctx.user_id or 'request.decide' = any (p_ctx.permissions)),
    'cancelReview', p_request.cancel_requested_at is not null
      and p_request.state in ('approved', 'cancellation_review')
      and p_request.cancel_requested_by <> p_ctx.user_id
      and 'request.cancel.review' = any (p_ctx.permissions),
    'reconcileTicket', 'ticket.reconcile' = any (p_ctx.permissions),
    'upload', p_request.created_by = p_ctx.user_id and p_request.state in ('submitted', 'approved', 'in_progress')
      and 'file.upload' = any (p_ctx.permissions),
    'resolveIdentity', p_request.subject_unresolved
      and ('employee.read.work' = any (p_ctx.permissions) or 'employee.directory.read' = any (p_ctx.permissions))
      and 'request.fulfil' = any (p_ctx.permissions));
$$;

create or replace function api.request_get(p_ctx jsonb, p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_request portal.requests%rowtype;
  v_revision portal.request_revisions%rowtype;
  v_company portal.companies%rowtype;
  v_link portal.ticket_links%rowtype;
  v_staff boolean;
  v_owner boolean;
  v_alert portal.alerts%rowtype;
  v_unconfirmed boolean;
begin
  select * into v_request from portal.requests where company_id = v_ctx.company_id and id = p_request_id;
  if not found or not portal_private.request_visible(v_ctx, v_request) then
    perform portal_private.fail(404, 'not_found');
  end if;
  v_staff := portal_private.request_is_staff_view(v_ctx);
  v_owner := v_request.created_by = v_ctx.user_id;
  select * into v_company from portal.companies where id = v_ctx.company_id;
  select * into v_revision from portal.request_revisions
  where company_id = v_ctx.company_id and request_id = v_request.id and revision = v_request.revision;
  select * into v_link from portal.ticket_links
  where company_id = v_ctx.company_id and request_id = v_request.id;
  select * into v_alert from portal.alerts
  where company_id = v_ctx.company_id and dedupe_key = 'urgent:' || v_request.id::text;

  if not v_owner then
    perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
      'request.read', 'request', v_request.id, 'success', jsonb_build_object('revision', v_request.revision));
  end if;

  -- For an offboarding request, removal is unconfirmed until the cutoff tasks carry evidence.
  v_unconfirmed := v_request.kind = 'offboard'
    and v_request.state in ('submitted', 'approved', 'in_progress', 'cancellation_review')
    and (v_request.state <> 'in_progress' or exists (
      select 1 from portal.tasks t
      where t.company_id = v_ctx.company_id and t.request_id = v_request.id and t.revision = v_request.revision
        and t.timing = 'at_effective' and t.state in ('pending', 'blocked')));

  return jsonb_build_object(
    'request', portal_private.request_row_json(v_ctx, v_request) || jsonb_build_object(
      'decidedAt', v_request.decided_at, 'startedAt', v_request.started_at,
      'completedAt', v_request.completed_at, 'cancelledAt', v_request.cancelled_at,
      'createdByName', portal_private.user_name(v_request.created_by),
      'assigneeName', portal_private.user_name(v_request.assignee_id),
      'sensitiveForwarding', v_request.sensitive_forwarding,
      'subjectUnresolved', case when v_staff then v_request.subject_unresolved end,
      'acknowledgeDueAt', v_alert.due_at,
      'escalatedAt', v_alert.escalated_at,
      'accessRemovalUnconfirmed', v_unconfirmed),
    'form', jsonb_build_object(
      'id', v_request.form_id,
      'name', (select f.name from portal.forms f where f.company_id = v_ctx.company_id and f.id = v_request.form_id),
      'version', v_revision.form_version,
      'schema', (select fv.schema from portal.form_versions fv
                 where fv.company_id = v_ctx.company_id and fv.form_id = v_request.form_id
                   and fv.version = v_revision.form_version)),
    'answers', v_revision.answers,
    'revisions', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'revision', rr.revision, 'createdAt', rr.created_at, 'changeReason', rr.change_reason)
        order by rr.revision), '[]'::jsonb)
      from portal.request_revisions rr
      where rr.company_id = v_ctx.company_id and rr.request_id = v_request.id),
    'lines', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'lineNo', l.line_no, 'kind', l.kind, 'productId', l.product_id, 'productName', p.name,
        'quantity', l.quantity, 'resourceType', l.resource_type, 'resourceLabel', l.resource_label,
        'stockState', l.stock_state) order by l.line_no), '[]'::jsonb)
      from portal.request_lines l
      left join portal.products p on p.company_id = l.company_id and p.id = l.product_id
      where l.company_id = v_ctx.company_id and l.request_id = v_request.id and l.revision = v_request.revision
        and (v_staff or coalesce(l.resource_type, '') <> 'auto')),
    'requirements', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'authority', q.authority, 'satisfiedBy', portal_private.user_name(q.satisfied_by),
        'satisfiedAt', q.satisfied_at) order by q.authority), '[]'::jsonb)
      from portal.request_requirements q
      where q.company_id = v_ctx.company_id and q.request_id = v_request.id and q.revision = v_request.revision),
    'decisions', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'revision', d.revision, 'decision', d.decision, 'actor', portal_private.user_name(d.actor_id),
        'decidedAt', d.decided_at, 'reason', d.reason, 'authorities', to_jsonb(d.authorities),
        'current', d.revision = v_request.revision) order by d.decided_at), '[]'::jsonb)
      from portal.decisions d
      where d.company_id = v_ctx.company_id and d.request_id = v_request.id),
    'tasks', case when v_staff then (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', t.id, 'code', t.code, 'label', t.label, 'kind', t.kind, 'timing', t.timing,
        'lineNo', t.line_no, 'state', t.state, 'blockedReason', t.blocked_reason,
        'evidenceNote', t.evidence_note, 'evidenceRef', t.evidence_ref,
        'resolvedBy', portal_private.user_name(t.resolved_by), 'resolvedAt', t.resolved_at,
        'resolvedBySystem', t.resolved_by_system,
        'signedOffBy', portal_private.user_name(t.exception_signed_off_by),
        'version', t.row_version) order by t.sort_order, t.line_no nulls first, t.code), '[]'::jsonb)
      from portal.tasks t
      where t.company_id = v_ctx.company_id and t.request_id = v_request.id and t.revision = v_request.revision
        and (t.kind <> 'triage' or portal_private.has_perm(v_ctx, 'employee.read.work')
             or portal_private.has_perm(v_ctx, 'employee.directory.read'))) end,
    'taskSummary', (
      select jsonb_build_object(
        'total', count(*),
        'open', count(*) filter (where t.state in ('pending', 'blocked')),
        'done', count(*) filter (where t.state in ('done', 'not_applicable', 'exception')))
      from portal.tasks t
      where t.company_id = v_ctx.company_id and t.request_id = v_request.id and t.revision = v_request.revision),
    'subject', case when v_request.subject_employee_id is not null
        and (portal_private.has_perm(v_ctx, 'employee.read.work')
             or portal_private.has_perm(v_ctx, 'employee.read.minimum')
             or portal_private.has_perm(v_ctx, 'employee.directory.read')) then (
      select jsonb_build_object(
        'id', e.id, 'name', e.given_name || ' ' || e.family_name, 'employeeRef', e.employee_ref,
        'jobTitle', e.job_title, 'state', e.state)
      from portal.employees e
      where e.company_id = v_ctx.company_id and e.id = v_request.subject_employee_id) end,
    'ticket', jsonb_build_object(
      'state', coalesce(v_link.state, 'none'),
      'externalRef', case when v_link.state = 'linked' then v_link.external_ref end,
      'pendingMarker', coalesce(v_link.pending_marker, false),
      'adapter', case when v_staff then v_link.adapter end,
      'mode', v_company.ticket_mode),
    'timeline', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'at', ev.occurred_at, 'action', ev.action, 'actorKind', ev.actor_kind,
        'actor', case when ev.actor_kind in ('user', 'operator') then portal_private.user_name(ev.actor_id) end,
        'from', ev.from_state, 'to', ev.to_state, 'revision', ev.revision, 'detail', ev.detail)
        order by ev.id), '[]'::jsonb)
      from (
        select * from portal.request_events e0
        where e0.company_id = v_ctx.company_id and e0.request_id = v_request.id
        order by e0.id desc limit 200) ev),
    'files', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', f.id, 'name', f.display_name, 'sizeBytes', f.size_bytes, 'scanState', f.scan_state,
        'uploadedAt', f.created_at, 'canDownload', f.scan_state = 'clean'
          and (v_owner or portal_private.has_perm(v_ctx, 'file.read.work')
               or portal_private.has_perm(v_ctx, 'request.read.queue'))) order by f.created_at), '[]'::jsonb)
      from portal.files f
      where f.company_id = v_ctx.company_id and f.request_id = v_request.id and f.scan_state <> 'deleted'),
    'attachmentsEnabled', v_company.attachments_enabled,
    'emergencyProcedure', case when v_request.urgent or v_unconfirmed then v_company.emergency_procedure end,
    'can', portal_private.request_can(v_ctx, v_request));
end;
$$;

call portal_private.apply_function_security();
