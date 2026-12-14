-- =============================================================================
-- 20261214101200_workflow_actions.sql
-- The request state machine. Every transition locks the request row first, re-checks its
-- guard under that lock, and commits the state change, stock effect, audit event and outbox
-- events together. A conflicting transition gets a refreshable 409.
--
--   submitted -> approved | rejected | cancelled (owner withdraws)
--   approved  -> in_progress | cancelled (after independent review) | submitted (new revision)
--   in_progress -> completed | cancellation_review
--   cancellation_review -> cancelled | in_progress
--
-- The portal records and routes work for people. Nothing here disables an account, removes
-- a licence at a vendor or changes a mailbox: those are tasks a technician performs and
-- then evidences.
-- =============================================================================

create or replace function portal_private.bound_values(p_schema jsonb, p_answers jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(f ->> 'binding', p_answers -> (f ->> 'id')), '{}'::jsonb)
  from jsonb_array_elements(p_schema -> 'sections') s, jsonb_array_elements(s -> 'fields') f
  where f ? 'binding' and p_answers ? (f ->> 'id');
$$;

create or replace function portal_private.request_lock(p_ctx portal_private.ctx_t, p_request_id uuid)
returns portal.requests
language plpgsql
set search_path = ''
as $$
declare
  v_request portal.requests%rowtype;
begin
  select * into v_request from portal.requests
  where company_id = p_ctx.company_id and id = p_request_id for update;
  if not found or not portal_private.request_visible(p_ctx, v_request) then
    perform portal_private.fail(404, 'not_found');
  end if;
  return v_request;
end;
$$;

create or replace function portal_private.request_result(p_ctx portal_private.ctx_t, p_request_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', r.id, 'reference', r.reference, 'state', r.state, 'revision', r.revision, 'version', r.row_version,
    'ticketState', (select tl.state from portal.ticket_links tl
                    where tl.company_id = r.company_id and tl.request_id = r.id))
  from portal.requests r where r.company_id = p_ctx.company_id and r.id = p_request_id;
$$;

-- Reserve eligible stock or flag shortages, and mark expected returns. Lines are visited in
-- product order so that concurrent approvals lock stock rows in the same order.
create or replace function portal_private.request_apply_stock(
  p_request portal.requests, p_actor uuid, p_actor_kind text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_line portal.request_lines%rowtype;
  v_state text;
begin
  for v_line in
    select * from portal.request_lines l
    where l.company_id = p_request.company_id and l.request_id = p_request.id and l.revision = p_request.revision
      and l.product_id is not null and l.kind in ('software', 'licence_return')
    order by l.product_id, l.line_no
  loop
    v_state := null;
    if v_line.kind = 'software' and v_line.stock_state in ('pending', 'short', 'unverified') then
      v_state := portal_private.stock_reserve_line(p_request.company_id, p_request.id, p_request.revision,
        v_line.line_no, v_line.product_id, v_line.quantity, p_actor, p_actor_kind);
    elsif v_line.kind = 'licence_return' and v_line.stock_state in ('pending', 'unowned') then
      v_state := portal_private.stock_mark_return(p_request.company_id, p_request.id, v_line.line_no,
        v_line.product_id, p_request.subject_employee_id, p_actor, p_actor_kind);
    end if;
    if v_state is not null and v_state <> v_line.stock_state then
      update portal.request_lines set stock_state = v_state, updated_at = now()
      where company_id = v_line.company_id and request_id = v_line.request_id
        and revision = v_line.revision and line_no = v_line.line_no;
    end if;
    -- An unresolved stock item is isolated for follow-up; it never blocks the rest.
    if v_state in ('unverified', 'unowned') then
      insert into portal.reconciliation_items (company_id, kind, request_id, product_id, dedupe_key)
      values (p_request.company_id, 'stock_ambiguous', p_request.id, v_line.product_id,
              'stock:' || p_request.id::text || ':' || p_request.revision::text || ':' || v_line.line_no::text)
      on conflict (company_id, dedupe_key) do nothing;
    end if;
  end loop;

  update portal.tasks t set state = 'pending', blocked_reason = null
  from portal.request_lines l
  where t.company_id = p_request.company_id and t.request_id = p_request.id and t.revision = p_request.revision
    and t.kind = 'licence_assign' and t.state = 'blocked' and t.blocked_reason = 'awaiting_stock'
    and l.company_id = t.company_id and l.request_id = t.request_id and l.revision = t.revision
    and l.line_no = t.line_no and l.stock_state in ('reserved', 'not_tracked');

  update portal.requests r set awaiting_procurement =
    (r.kind = 'purchase' and exists (
        select 1 from portal.tasks t
        where t.company_id = r.company_id and t.request_id = r.id and t.revision = r.revision
          and t.kind = 'procurement' and t.state in ('pending', 'blocked')))
    or exists (
        select 1 from portal.request_lines l
        where l.company_id = r.company_id and l.request_id = r.id and l.revision = r.revision
          and l.stock_state = 'short')
  where r.company_id = p_request.company_id and r.id = p_request.id;
end;
$$;

-- Portal access for a leaver is ours to revoke directly: it is an internal function, not a
-- change to a client system. Runs once the cutoff has passed.
create or replace function portal_private.portal_cutoff(p_request portal.requests, p_actor uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_email text;
  v_user uuid;
begin
  if p_request.kind <> 'offboard' or p_request.subject_employee_id is null or p_request.effective_at > now() then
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
  perform portal_private.lock_company(p_request.company_id);
  if (select count(*) from portal.memberships m
      join portal.membership_roles r on r.company_id = m.company_id and r.user_id = m.user_id
      where m.company_id = p_request.company_id and m.state = 'active' and r.role = 'company_admin'
        and m.user_id <> v_user) = 0
     and exists (select 1 from portal.membership_roles r
                 where r.company_id = p_request.company_id and r.user_id = v_user and r.role = 'company_admin') then
    -- Never strand a company without an administrator: raise it instead.
    insert into portal.alerts (company_id, kind, severity, object_type, object_id, dedupe_key)
    values (p_request.company_id, 'cutoff_overdue', 'urgent', 'request', p_request.id,
            'portal_cutoff_last_admin:' || p_request.id::text)
    on conflict (company_id, dedupe_key) do nothing;
    return false;
  end if;
  update portal.memberships set state = 'disabled', disabled_at = now(), disabled_by = p_actor
  where company_id = p_request.company_id and user_id = v_user;
  perform portal_private.bump_security_epoch(v_user, 'offboarded');
  update portal.invitations set state = 'revoked', token_digest = null, revoked_by = p_actor, revoked_at = now()
  where company_id = p_request.company_id and email_norm = v_email
    and state in ('pending_review', 'pending_identity', 'pending', 'sent');
  perform portal_private.request_event(p_request.company_id, p_request.id, p_actor, 'system',
    'portal.access_revoked', null, null, p_request.revision);
  perform portal_private.audit_write(p_request.company_id, p_actor, 'system', 'member.disable', 'membership',
    v_user, 'success', jsonb_build_object('reason_code', 'offboarded'));
  return true;
end;
$$;

-- Everything that happens on the final independent approval, in one transaction.
create or replace function portal_private.request_finalise_approval(
  p_ctx portal_private.ctx_t, p_request portal.requests)
returns portal.requests
language plpgsql
set search_path = ''
as $$
declare
  v_request portal.requests%rowtype := p_request;
  v_revision portal.request_revisions%rowtype;
  v_schema jsonb;
  v_bound jsonb;
  v_employee uuid;
  v_actor_kind text := portal_private.actor_kind(p_ctx);
begin
  select * into v_revision from portal.request_revisions
  where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision;
  select fv.schema into v_schema from portal.form_versions fv
  where fv.company_id = v_request.company_id and fv.form_id = v_request.form_id
    and fv.version = v_revision.form_version;
  v_bound := portal_private.bound_values(v_schema, v_revision.answers);

  if v_request.kind = 'onboard' then
    begin
      if v_request.subject_employee_id is null then
        insert into portal.employees
          (company_id, employee_ref, work_email, given_name, family_name, job_title, department, state, source_request_id)
        values
          (v_request.company_id, coalesce(nullif(v_bound ->> 'employeeRef', ''), v_request.reference),
           nullif(v_bound ->> 'workEmail', ''), v_bound ->> 'givenName', v_bound ->> 'familyName',
           left(v_bound ->> 'jobTitle', 120), left(v_bound ->> 'department', 120), 'pending_start', v_request.id)
        returning id into v_employee;
        update portal.requests set subject_employee_id = v_employee, subject_unresolved = false, awaiting_identity = false
        where company_id = v_request.company_id and id = v_request.id
        returning * into v_request;
      else
        update portal.employees set
          work_email = nullif(v_bound ->> 'workEmail', ''), given_name = v_bound ->> 'givenName',
          family_name = v_bound ->> 'familyName', job_title = left(v_bound ->> 'jobTitle', 120),
          department = left(v_bound ->> 'department', 120)
        where company_id = v_request.company_id and id = v_request.subject_employee_id
          and state = 'pending_start';
      end if;
    exception when unique_violation then
      -- The requested identity collides with an existing record: a person decides.
      update portal.requests set subject_unresolved = true, awaiting_identity = true
      where company_id = v_request.company_id and id = v_request.id
      returning * into v_request;
    end;
  end if;

  if v_request.kind = 'offboard' and coalesce((v_bound ->> 'revokeAll')::boolean, false) then
    perform portal_private.offboard_auto_lines(v_request);
  end if;

  update portal.requests set state = 'approved', decided_at = now()
  where company_id = v_request.company_id and id = v_request.id
  returning * into v_request;

  perform portal_private.request_apply_stock(v_request, p_ctx.user_id, v_actor_kind);
  perform portal_private.tasks_generate(v_request, v_schema, v_revision.answers);

  if v_request.kind = 'offboard' and v_request.subject_employee_id is not null and exists (
    select 1 from portal.employees e
    join portal_private.profiles p on p.email_norm = lower(e.work_email)
    join portal.memberships m on m.company_id = e.company_id and m.user_id = p.user_id and m.state <> 'disabled'
    where e.company_id = v_request.company_id and e.id = v_request.subject_employee_id) then
    insert into portal.tasks (company_id, request_id, revision, code, label, kind, timing, sort_order)
    values (v_request.company_id, v_request.id, v_request.revision, 'portal.access',
            'Revoke the leaver''s access to this portal', 'checklist', 'at_effective', 5)
    on conflict do nothing;
    if portal_private.portal_cutoff(v_request, p_ctx.user_id) then
      update portal.tasks set
        state = 'done', evidence_note = 'Revoked by the portal at approval', resolved_by = p_ctx.user_id, resolved_at = now()
      where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision
        and code = 'portal.access';
    end if;
  end if;

  -- Stock and task effects may have changed the flags: recompute once tasks exist.
  update portal.requests r set awaiting_procurement =
    (r.kind = 'purchase' and exists (
        select 1 from portal.tasks t
        where t.company_id = r.company_id and t.request_id = r.id and t.revision = r.revision
          and t.kind = 'procurement' and t.state in ('pending', 'blocked')))
    or exists (
        select 1 from portal.request_lines l
        where l.company_id = r.company_id and l.request_id = r.id and l.revision = r.revision
          and l.stock_state = 'short')
  where r.company_id = v_request.company_id and r.id = v_request.id
  returning * into v_request;

  -- The same ticket is updated if one was opened at submission; otherwise it is created now.
  perform portal_private.ticket_enqueue(v_request, 'approved');
  perform portal_private.ticket_enqueue(v_request, 'create');
  perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'request_approved');
  perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'work_ready');
  return v_request;
end;
$$;

-- ---------------------------------------------------------------------------
-- Decide
-- ---------------------------------------------------------------------------
create or replace function api.request_decide(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_id uuid := portal_private.try_uuid(p_payload ->> 'requestId');
  v_revision integer := portal_private.int_field(p_payload, 'revision', 100000);
  v_decision text := p_payload ->> 'decision';
  v_reason text := nullif(btrim(coalesce(p_payload ->> 'reason', '')), '');
  v_auth text[];
  v_open text[];
  v_take text[];
  v_request portal.requests%rowtype;
  v_proof_id uuid;
  v_final boolean := false;
  v_result jsonb;
begin
  v_auth := portal_private.ctx_authorities(v_ctx);
  if cardinality(v_auth) = 0 then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_existing := portal_private.idem_begin(v_ctx, 'request.decide', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_decision is null or v_decision not in ('approve', 'reject') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  if v_reason is not null and (length(v_reason) > 500 or v_reason ~ '[\x01-\x08\x0b-\x1f\x7f]') then
    perform portal_private.fail(422, 'validation', 'reason');
  end if;
  if v_decision = 'reject' and length(coalesce(v_reason, '')) < 3 then
    perform portal_private.fail(422, 'validation', 'reason');
  end if;

  v_request := portal_private.request_lock(v_ctx, v_id);
  if v_request.state <> 'submitted' or v_request.revision is distinct from v_revision then
    -- Decisions are bound to one exact revision. A changed request needs a fresh look.
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_request.created_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  if exists (
    select 1 from portal.employees e
    join portal_private.profiles p on p.user_id = v_ctx.user_id
    where e.company_id = v_request.company_id and e.id = v_request.subject_employee_id
      and lower(e.work_email) = p.email_norm) then
    -- Nobody approves a request about themselves, whatever roles they hold.
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;

  select coalesce(array_agg(q.authority order by q.authority), array[]::text[]) into v_open
  from portal.request_requirements q
  where q.company_id = v_request.company_id and q.request_id = v_request.id
    and q.revision = v_request.revision and q.satisfied_by is null and q.authority = any (v_auth);
  if cardinality(v_open) = 0 then
    perform portal_private.fail(403, 'forbidden');
  end if;
  -- Sensitive forwarding needs its own approver: one person cannot give both approvals.
  if 'approve.forwarding' = any (v_open) then
    v_take := array['approve.forwarding'];
  else
    v_take := v_open;
    if exists (
      select 1 from portal.request_requirements q
      where q.company_id = v_request.company_id and q.request_id = v_request.id
        and q.revision = v_request.revision and q.authority = 'approve.forwarding'
        and q.satisfied_by = v_ctx.user_id) then
      perform portal_private.fail(403, 'forbidden', 'independent_review_required');
    end if;
  end if;

  v_proof_id := portal_private.consume_proof(v_ctx, p_proof, 'request.decide', v_request.id, v_request.revision,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));
  begin
    insert into portal.decisions (company_id, request_id, revision, actor_id, decision, authorities, reason, proof_id)
    values (v_request.company_id, v_request.id, v_request.revision, v_ctx.user_id, v_decision,
            case when v_decision = 'approve' then v_take else v_open end, v_reason, v_proof_id);
  exception when unique_violation then
    perform portal_private.fail(409, 'conflict', 'already_decided');
  end;

  if v_decision = 'reject' then
    update portal.requests set state = 'rejected', decided_at = now()
    where company_id = v_request.company_id and id = v_request.id
    returning * into v_request;
    update portal.request_lines set stock_state = 'none', updated_at = now()
    where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision
      and stock_state = 'pending';
    update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now()
    where company_id = v_request.company_id and dedupe_key = 'urgent:' || v_request.id::text and state <> 'resolved';
    perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
      portal_private.actor_kind(v_ctx), 'request.rejected', 'submitted', 'rejected', v_request.revision);
    perform portal_private.ticket_enqueue(v_request, 'rejected');
    perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'request_rejected');
  else
    update portal.request_requirements set satisfied_by = v_ctx.user_id, satisfied_at = now()
    where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision
      and satisfied_by is null and authority = any (v_take);
    v_final := not exists (
      select 1 from portal.request_requirements q
      where q.company_id = v_request.company_id and q.request_id = v_request.id
        and q.revision = v_request.revision and q.satisfied_by is null);
    if v_final then
      v_request := portal_private.request_finalise_approval(v_ctx, v_request);
      perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
        portal_private.actor_kind(v_ctx), 'request.approved', 'submitted', 'approved', v_request.revision);
    else
      perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
        portal_private.actor_kind(v_ctx), 'request.approval_recorded', 'submitted', 'submitted', v_request.revision);
    end if;
  end if;

  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.decide', 'request', v_request.id, 'success',
    jsonb_build_object('decision', v_decision, 'revision', v_request.revision, 'state', v_request.state));
  v_result := portal_private.request_result(v_ctx, v_request.id) || jsonb_build_object('final', v_final);
  return portal_private.idem_finish(v_ctx, 'request.decide', p_key, v_result);
end;
$$;

-- ---------------------------------------------------------------------------
-- Acknowledge an urgent request
-- ---------------------------------------------------------------------------
create or replace function api.request_acknowledge(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_request portal.requests%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'request.fulfil');
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if not v_request.urgent then
    perform portal_private.fail(409, 'conflict', 'not_urgent');
  end if;
  if v_request.acknowledged_at is null then
    update portal.requests set acknowledged_at = now(), acknowledged_by = v_ctx.user_id
    where company_id = v_request.company_id and id = v_request.id;
    update portal.alerts set state = 'acknowledged', acknowledged_by = v_ctx.user_id, acknowledged_at = now()
    where company_id = v_request.company_id and dedupe_key = 'urgent:' || v_request.id::text and state = 'open';
    perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
      portal_private.actor_kind(v_ctx), 'request.acknowledged', v_request.state, v_request.state, v_request.revision);
    perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
      'request.acknowledge', 'request', v_request.id, 'success', '{}'::jsonb);
  end if;
  return portal_private.request_result(v_ctx, v_request.id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Start
-- ---------------------------------------------------------------------------
create or replace function api.request_start(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_request portal.requests%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'request.fulfil');
  v_existing := portal_private.idem_begin(v_ctx, 'request.start', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if v_request.state <> 'approved' or v_request.cancel_requested_at is not null then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  update portal.requests set state = 'in_progress', started_at = now(), assignee_id = v_ctx.user_id,
    acknowledged_at = coalesce(acknowledged_at, now()), acknowledged_by = coalesce(acknowledged_by, v_ctx.user_id)
  where company_id = v_request.company_id and id = v_request.id
  returning * into v_request;
  update portal.alerts set state = 'acknowledged', acknowledged_by = v_ctx.user_id, acknowledged_at = now()
  where company_id = v_request.company_id and dedupe_key = 'urgent:' || v_request.id::text and state = 'open';
  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'request.started', 'approved', 'in_progress', v_request.revision);
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.start', 'request', v_request.id, 'success', jsonb_build_object('revision', v_request.revision));
  perform portal_private.ticket_enqueue(v_request, 'in_progress');
  return portal_private.idem_finish(v_ctx, 'request.start', p_key, portal_private.request_result(v_ctx, v_request.id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Verify a task with evidence
-- ---------------------------------------------------------------------------
create or replace function api.request_verify_task(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_task_id uuid := portal_private.try_uuid(p_payload ->> 'taskId');
  v_outcome text := p_payload ->> 'outcome';
  v_note text := nullif(btrim(coalesce(p_payload ->> 'note', '')), '');
  v_ref text := nullif(btrim(coalesce(p_payload ->> 'evidenceRef', '')), '');
  v_expected integer := portal_private.int_field(p_payload, 'expectedVersion', 9999999);
  v_employee uuid := portal_private.try_uuid(p_payload ->> 'employeeId');
  v_request portal.requests%rowtype;
  v_task portal.tasks%rowtype;
  v_line portal.request_lines%rowtype;
  v_actor_kind text;
  v_result jsonb;
begin
  perform portal_private.require_perm(v_ctx, 'request.fulfil');
  v_actor_kind := portal_private.actor_kind(v_ctx);
  v_existing := portal_private.idem_begin(v_ctx, 'request.verify_task', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_outcome is null or v_outcome not in ('done', 'not_applicable', 'exception') then
    perform portal_private.fail(422, 'validation', 'outcome');
  end if;
  if v_note is not null and (length(v_note) > 500 or v_note ~ '[\x01-\x08\x0b-\x1f\x7f]') then
    perform portal_private.fail(422, 'validation', 'note');
  end if;
  if v_ref is not null and v_ref !~ '^[A-Za-z0-9 _.:#/-]{1,80}$' then
    perform portal_private.fail(422, 'validation', 'evidenceRef');
  end if;
  if v_outcome in ('not_applicable', 'exception') and v_note is null then
    perform portal_private.fail(422, 'validation', 'note');
  end if;

  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  select * into v_task from portal.tasks
  where company_id = v_request.company_id and id = v_task_id and request_id = v_request.id for update;
  if not found or v_task.revision <> v_request.revision then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_task.row_version is distinct from v_expected or v_task.state not in ('pending', 'blocked') then
    perform portal_private.fail(409, 'stale');
  end if;
  if not (v_request.state = 'in_progress'
          or (v_request.state = 'cancellation_review' and v_task.kind = 'corrective')) then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_task.state = 'blocked' and v_task.blocked_reason = 'cancellation_review' then
    perform portal_private.fail(409, 'conflict', 'paused_for_cancellation');
  end if;
  if v_request.subject_unresolved and v_task.kind <> 'triage' then
    -- Nothing is fulfilled against an unconfirmed identity.
    perform portal_private.fail(409, 'conflict', 'awaiting_identity');
  end if;
  if v_outcome = 'done' and v_task.timing = 'at_effective' and now() < v_request.effective_at then
    -- Preparation is allowed before the cutoff; the actual change is not.
    perform portal_private.fail(409, 'conflict', 'before_effective_time');
  end if;
  if v_outcome = 'done' and v_note is null and v_ref is null
     and (v_task.kind in ('licence_assign', 'licence_release', 'handover', 'procurement', 'corrective')
          or v_task.timing = 'at_effective') and v_task.code <> 'portal.access' then
    perform portal_private.fail(422, 'validation', 'evidence_required');
  end if;
  if v_task.line_no is not null and v_task.kind in ('licence_assign', 'licence_release') then
    select * into v_line from portal.request_lines
    where company_id = v_request.company_id and request_id = v_request.id
      and revision = v_request.revision and line_no = v_task.line_no;
  end if;

  if v_task.kind = 'triage' then
    if v_outcome <> 'done' then
      perform portal_private.fail(422, 'validation', 'outcome');
    end if;
    if not (portal_private.has_perm(v_ctx, 'employee.read.work')
            or portal_private.has_perm(v_ctx, 'employee.directory.read')) then
      perform portal_private.fail(403, 'forbidden');
    end if;
    if not exists (select 1 from portal.employees e
                   where e.company_id = v_request.company_id and e.id = v_employee
                     and (e.state <> 'left' or v_request.kind = 'onboard')) then
      perform portal_private.fail(422, 'validation', 'employeeId');
    end if;
    update portal.requests set subject_employee_id = v_employee, subject_unresolved = false, awaiting_identity = false
    where company_id = v_request.company_id and id = v_request.id
    returning * into v_request;
    perform portal_private.offboard_auto_lines_if_revoke_all(v_request);
    perform portal_private.request_apply_stock(v_request, v_ctx.user_id, v_actor_kind);
    perform portal_private.tasks_for_lines(v_request);

  elsif v_task.kind = 'licence_assign' then
    if v_outcome = 'done' then
      if v_line.stock_state = 'reserved' then
        perform portal_private.stock_convert_line(v_request.company_id, v_request.id, v_request.revision,
          v_task.line_no, v_request.subject_employee_id, null, v_ctx.user_id, v_actor_kind);
      elsif v_line.stock_state <> 'not_tracked' then
        perform portal_private.fail(409, 'conflict', 'awaiting_stock');
      end if;
    elsif v_line.stock_state = 'reserved' then
      -- The seat was held but not used: it goes back to free stock.
      perform portal_private.stock_release_line(v_request.company_id, v_request.id, v_request.revision,
        v_task.line_no, v_ctx.user_id, v_actor_kind, 'Assignment not required');
    end if;

  elsif v_task.kind = 'licence_release' then
    if v_outcome = 'done' then
      if v_line.stock_state = 'pending_return' then
        perform portal_private.stock_confirm_release(v_request.company_id, v_request.id, v_request.revision,
          v_task.line_no, v_ctx.user_id, v_actor_kind);
      elsif v_line.stock_state <> 'not_tracked' then
        -- Ownership is not verified, so usage is not decremented on a guess.
        perform portal_private.fail(409, 'conflict', 'ownership_unresolved');
      end if;
    elsif v_line.stock_state = 'pending_return' then
      perform portal_private.stock_cancel_return_line(v_request.company_id, v_request.id, v_request.revision,
        v_task.line_no, v_ctx.user_id, v_actor_kind, 'Release not required');
    end if;

  elsif v_task.code = 'portal.access' and v_outcome = 'done' then
    perform portal_private.portal_cutoff(v_request, v_ctx.user_id);
    v_note := coalesce(v_note, 'Revoked by the portal');
  end if;

  update portal.tasks set
    state = v_outcome, blocked_reason = null, evidence_note = v_note, evidence_ref = v_ref,
    resolved_by = v_ctx.user_id, resolved_at = now()
  where company_id = v_request.company_id and id = v_task.id;

  update portal.requests r set awaiting_procurement =
    (r.kind = 'purchase' and exists (
        select 1 from portal.tasks t
        where t.company_id = r.company_id and t.request_id = r.id and t.revision = r.revision
          and t.kind = 'procurement' and t.state in ('pending', 'blocked')))
    or exists (
        select 1 from portal.request_lines l
        where l.company_id = r.company_id and l.request_id = r.id and l.revision = r.revision
          and l.stock_state = 'short')
  where r.company_id = v_request.company_id and r.id = v_request.id;

  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id, v_actor_kind,
    'task.' || v_outcome, v_request.state, v_request.state, v_request.revision,
    jsonb_build_object('task', v_task.code, 'line_no', v_task.line_no));
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, v_actor_kind,
    'request.task_verify', 'request', v_request.id, 'success',
    jsonb_build_object('task', v_task.code, 'outcome', v_outcome, 'line_no', v_task.line_no));
  v_result := portal_private.request_result(v_ctx, v_request.id)
    || jsonb_build_object('taskId', v_task.id, 'taskState', v_outcome);
  return portal_private.idem_finish(v_ctx, 'request.verify_task', p_key, v_result);
end;
$$;

create or replace function portal_private.offboard_auto_lines_if_revoke_all(p_request portal.requests)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_revision portal.request_revisions%rowtype;
  v_schema jsonb;
begin
  if p_request.kind <> 'offboard' then
    return;
  end if;
  select * into v_revision from portal.request_revisions
  where company_id = p_request.company_id and request_id = p_request.id and revision = p_request.revision;
  select fv.schema into v_schema from portal.form_versions fv
  where fv.company_id = p_request.company_id and fv.form_id = p_request.form_id
    and fv.version = v_revision.form_version;
  if coalesce((portal_private.bound_values(v_schema, v_revision.answers) ->> 'revokeAll')::boolean, false) then
    perform portal_private.offboard_auto_lines(p_request);
  end if;
end;
$$;

create or replace function portal_private.stock_release_line(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_line_no integer,
  p_actor uuid, p_actor_kind text, p_reason text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_res portal.reservations%rowtype;
  v_stock portal.stock%rowtype;
  v_before jsonb;
  v_remaining integer;
begin
  select r.* into v_res from portal.reservations r
  where r.company_id = p_company_id and r.request_id = p_request_id and r.revision = p_revision
    and r.line_no = p_line_no;
  if not found or v_res.state <> 'active' then
    return;
  end if;
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = v_res.product_id for update;
  select * into v_res from portal.reservations where company_id = p_company_id and id = v_res.id for update;
  if v_res.state <> 'active' then
    return;
  end if;
  v_remaining := v_res.quantity - v_res.converted;
  v_before := portal_private.stock_snap(v_stock);
  update portal.stock set reserved = greatest(0, reserved - v_remaining), version = version + 1, updated_at = now()
  where company_id = p_company_id and product_id = v_res.product_id
  returning * into v_stock;
  update portal.reservations set state = 'released', closed_at = now()
  where company_id = p_company_id and id = v_res.id;
  update portal.request_lines set stock_state = 'released', updated_at = now()
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  perform portal_private.stock_move(v_before, v_stock, 'release_reservation', v_remaining, p_request_id, p_line_no,
    p_actor, p_actor_kind, p_reason);
end;
$$;

create or replace function portal_private.stock_cancel_return_line(
  p_company_id uuid, p_request_id uuid, p_revision integer, p_line_no integer,
  p_actor uuid, p_actor_kind text, p_reason text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_line portal.request_lines%rowtype;
  v_asg portal.assignments%rowtype;
  v_stock portal.stock%rowtype;
  v_before jsonb;
begin
  select * into v_line from portal.request_lines
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  if not found or v_line.product_id is null then
    return;
  end if;
  select * into v_stock from portal.stock
  where company_id = p_company_id and product_id = v_line.product_id for update;
  select * into v_asg from portal.assignments
  where company_id = p_company_id and product_id = v_line.product_id
    and return_request_id = p_request_id and state = 'pending_return'
  for update;
  if not found then
    return;
  end if;
  v_before := portal_private.stock_snap(v_stock);
  update portal.assignments set state = 'active', return_request_id = null
  where company_id = p_company_id and id = v_asg.id;
  update portal.stock set pending_return = greatest(0, pending_return - 1), version = version + 1, updated_at = now()
  where company_id = p_company_id and product_id = v_line.product_id
  returning * into v_stock;
  update portal.request_lines set stock_state = 'none', updated_at = now()
  where company_id = p_company_id and request_id = p_request_id and revision = p_revision and line_no = p_line_no;
  perform portal_private.stock_move(v_before, v_stock, 'cancel_return', 1, p_request_id, p_line_no,
    p_actor, p_actor_kind, p_reason);
end;
$$;

-- An exception is never self-certified: a second authorised person signs it off.
create or replace function api.request_task_signoff(p_ctx jsonb, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_task_id uuid := portal_private.try_uuid(p_payload ->> 'taskId');
  v_request portal.requests%rowtype;
  v_task portal.tasks%rowtype;
begin
  if not (portal_private.has_perm(v_ctx, 'request.decide') or portal_private.has_perm(v_ctx, 'request.fulfil')
          or portal_private.has_perm(v_ctx, 'request.cancel.review')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  select * into v_task from portal.tasks
  where company_id = v_request.company_id and id = v_task_id and request_id = v_request.id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if not (v_task.state = 'exception' or (v_task.kind = 'corrective' and v_task.state = 'done'))
     or v_task.exception_signed_off_by is not null then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_task.resolved_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'request.task_signoff', v_task.id, null,
    portal_private.jsonb_digest(jsonb_build_object('taskId', v_task.id)));
  update portal.tasks set exception_signed_off_by = v_ctx.user_id
  where company_id = v_request.company_id and id = v_task.id;
  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'task.signed_off', v_request.state, v_request.state, v_request.revision,
    jsonb_build_object('task', v_task.code, 'line_no', v_task.line_no));
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.task_signoff', 'request', v_request.id, 'success', jsonb_build_object('task', v_task.code));
  return portal_private.request_result(v_ctx, v_request.id);
end;
$$;

-- Try again to reserve lines that were short or unverified, after stock was reconciled or
-- supply was verified. Never reserves more than is free.
create or replace function api.request_stock_retry(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_request portal.requests%rowtype;
begin
  if not (portal_private.has_perm(v_ctx, 'request.fulfil') or portal_private.has_perm(v_ctx, 'request.decide')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if v_request.state not in ('approved', 'in_progress') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  perform portal_private.request_apply_stock(v_request, v_ctx.user_id, portal_private.actor_kind(v_ctx));
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.stock_retry', 'request', v_request.id, 'success', '{}'::jsonb);
  return portal_private.request_result(v_ctx, v_request.id) || jsonb_build_object('lines', (
    select coalesce(jsonb_agg(jsonb_build_object('lineNo', l.line_no, 'stockState', l.stock_state) order by l.line_no), '[]'::jsonb)
    from portal.request_lines l
    where l.company_id = v_request.company_id and l.request_id = v_request.id and l.revision = v_request.revision));
end;
$$;

-- ---------------------------------------------------------------------------
-- Revise: a material edit is a new revision. Earlier decisions do not carry over.
-- ---------------------------------------------------------------------------
create or replace function api.request_revise(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_expected integer := portal_private.int_field(p_payload, 'expectedRevision', 100000);
  v_reason text := nullif(btrim(coalesce(p_payload ->> 'changeReason', '')), '');
  v_request portal.requests%rowtype;
  v_from text;
  v_in jsonb;
  v_next integer;
  v_was_urgent boolean;
begin
  perform portal_private.require_perm(v_ctx, 'request.create');
  v_existing := portal_private.idem_begin(v_ctx, 'request.revise', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_reason is not null and (length(v_reason) > 300 or v_reason ~ '[\x01-\x1f\x7f]') then
    perform portal_private.fail(422, 'validation', '[{"field":"_form","code":"change_reason"}]');
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if v_request.created_by <> v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if v_request.state not in ('submitted', 'approved') or v_request.cancel_requested_at is not null
     or v_request.revision is distinct from v_expected then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  v_from := v_request.state;
  v_was_urgent := v_request.urgent;
  v_in := portal_private.request_intake(v_ctx, v_request.kind, v_request.form_id, p_payload);
  v_next := v_request.revision + 1;

  -- Reconcile the superseded revision: unused holds go back, pending work stops.
  perform portal_private.stock_release_request(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'Superseded by revision ' || v_next::text);
  update portal.tasks set
    state = 'not_applicable', blocked_reason = null,
    evidence_note = 'Superseded by revision ' || v_next::text, resolved_by = v_ctx.user_id, resolved_at = now()
  where company_id = v_request.company_id and request_id = v_request.id and state in ('pending', 'blocked');

  insert into portal.request_revisions
    (company_id, request_id, revision, form_version, schema_hash, answers, answers_hash, created_by, change_reason)
  values
    (v_request.company_id, v_request.id, v_next, (v_in ->> 'form_version')::integer,
     decode(v_in ->> 'schema_hash', 'hex'), v_in -> 'answers', portal_private.jsonb_digest(v_in -> 'answers'),
     v_ctx.user_id, v_reason);
  perform portal_private.request_lines_build(v_request.company_id, v_request.id, v_next, v_in -> 'bound');
  perform portal_private.requirements_build(v_request.company_id, v_request.id, v_next, v_request.kind,
    (v_in ->> 'sensitive_forwarding')::boolean);

  update portal.requests set
    state = 'submitted', revision = v_next, decided_at = null,
    urgent = (v_in ->> 'urgent')::boolean, immediate = (v_in ->> 'immediate')::boolean,
    effective_at = (v_in ->> 'effective_at')::timestamptz, effective_local = v_in ->> 'effective_local',
    time_zone = v_in ->> 'time_zone', utc_offset = v_in ->> 'utc_offset',
    subject_employee_id = case when kind = 'onboard' then subject_employee_id
                               else (v_in ->> 'subject_employee_id')::uuid end,
    subject_unresolved = (v_in ->> 'subject_unresolved')::boolean,
    awaiting_identity = (v_in ->> 'subject_unresolved')::boolean,
    sensitive_forwarding = (v_in ->> 'sensitive_forwarding')::boolean,
    awaiting_procurement = false,
    subject_label = v_in ->> 'label'
  where company_id = v_request.company_id and id = v_request.id
  returning * into v_request;

  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'request.revised', v_from, 'submitted', v_next);
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.revise', 'request', v_request.id, 'success', jsonb_build_object('revision', v_next, 'from', v_from));
  perform portal_private.notify(v_request.company_id, v_request.id, v_next, 'approval_needed');
  perform portal_private.ticket_enqueue(v_request, 'revised');
  if v_request.urgent and not v_was_urgent then
    perform portal_private.urgent_alert(v_request);
  end if;
  return portal_private.idem_finish(v_ctx, 'request.revise', p_key, portal_private.request_result(v_ctx, v_request.id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Cancel
-- ---------------------------------------------------------------------------
create or replace function portal_private.request_close_cancelled(
  p_ctx portal_private.ctx_t, p_request portal.requests, p_from text)
returns portal.requests
language plpgsql
set search_path = ''
as $$
declare
  v_request portal.requests%rowtype;
begin
  -- Only unused reservations are released. Completed real-world actions are never undone here.
  perform portal_private.stock_release_request(p_request.company_id, p_request.id, p_ctx.user_id,
    portal_private.actor_kind(p_ctx), 'Request cancelled');
  update portal.tasks set
    state = 'not_applicable', blocked_reason = null, evidence_note = 'Request cancelled',
    resolved_by = p_ctx.user_id, resolved_at = now()
  where company_id = p_request.company_id and request_id = p_request.id and state in ('pending', 'blocked');
  update portal.requests set state = 'cancelled', cancelled_at = now(), awaiting_procurement = false
  where company_id = p_request.company_id and id = p_request.id
  returning * into v_request;
  if v_request.kind = 'onboard' and v_request.subject_employee_id is not null then
    update portal.employees set state = 'left'
    where company_id = v_request.company_id and id = v_request.subject_employee_id and state = 'pending_start';
  end if;
  update portal.alerts set state = 'resolved', resolved_by = p_ctx.user_id, resolved_at = now()
  where company_id = v_request.company_id and dedupe_key = 'urgent:' || v_request.id::text and state <> 'resolved';
  perform portal_private.request_event(v_request.company_id, v_request.id, p_ctx.user_id,
    portal_private.actor_kind(p_ctx), 'request.cancelled', p_from, 'cancelled', v_request.revision);
  perform portal_private.ticket_enqueue(v_request, 'cancelled');
  perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'request_cancelled');
  return v_request;
end;
$$;

create or replace function api.request_cancel(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_reason text := coalesce(p_payload ->> 'reasonCode', 'no_longer_required');
  v_request portal.requests%rowtype;
  v_from text;
  v_n integer := 0;
  v_task portal.tasks%rowtype;
begin
  v_existing := portal_private.idem_begin(v_ctx, 'request.cancel', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_reason not in ('no_longer_required', 'entered_in_error', 'details_changed', 'duplicate', 'other') then
    perform portal_private.fail(422, 'validation', 'reasonCode');
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if not (v_request.created_by = v_ctx.user_id or portal_private.has_perm(v_ctx, 'request.decide')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  if v_request.cancel_requested_at is not null
     or v_request.state not in ('submitted', 'approved', 'in_progress') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  v_from := v_request.state;

  if v_request.state = 'submitted' then
    -- Before approval the owner can simply withdraw. Anyone else should decide instead.
    if v_request.created_by <> v_ctx.user_id then
      perform portal_private.fail(409, 'conflict', 'use_decision');
    end if;
    v_request := portal_private.request_close_cancelled(v_ctx, v_request, v_from);
  elsif v_request.state = 'approved' then
    update portal.requests set cancel_requested_at = now(), cancel_requested_by = v_ctx.user_id
    where company_id = v_request.company_id and id = v_request.id
    returning * into v_request;
    perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
      portal_private.actor_kind(v_ctx), 'request.cancel_requested', v_from, v_from, v_request.revision,
      jsonb_build_object('reason_code', v_reason));
    perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'cancel_review_needed');
  else
    -- Work has started. Pause what has not been done and list what has, for review.
    update portal.requests set state = 'cancellation_review', cancel_requested_at = now(), cancel_requested_by = v_ctx.user_id
    where company_id = v_request.company_id and id = v_request.id
    returning * into v_request;
    update portal.tasks set state = 'blocked', blocked_reason = 'cancellation_review'
    where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision
      and state = 'pending';
    for v_task in
      select * from portal.tasks t
      where t.company_id = v_request.company_id and t.request_id = v_request.id and t.revision = v_request.revision
        and t.state = 'done' and t.kind <> 'corrective'
        and (t.kind in ('licence_assign', 'licence_release', 'handover') or t.timing = 'at_effective')
      order by t.sort_order, t.line_no nulls first
    loop
      v_n := v_n + 1;
      insert into portal.tasks (company_id, request_id, revision, code, label, kind, line_no, sort_order)
      values (v_request.company_id, v_request.id, v_request.revision, 'corrective.review',
              left('Review completed action: ' || v_task.label, 200), 'corrective', v_n, 900 + v_n)
      on conflict do nothing;
    end loop;
    perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
      portal_private.actor_kind(v_ctx), 'request.cancel_requested', v_from, 'cancellation_review', v_request.revision,
      jsonb_build_object('reason_code', v_reason, 'count', v_n));
    perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'cancel_review_needed');
    perform portal_private.ticket_enqueue(v_request, 'cancel_review');
  end if;

  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.cancel', 'request', v_request.id, 'success',
    jsonb_build_object('from', v_from, 'to', v_request.state, 'reason_code', v_reason));
  return portal_private.idem_finish(v_ctx, 'request.cancel', p_key, portal_private.request_result(v_ctx, v_request.id));
end;
$$;

create or replace function api.request_cancel_review(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_decision text := p_payload ->> 'decision';
  v_request portal.requests%rowtype;
  v_from text;
begin
  perform portal_private.require_perm(v_ctx, 'request.cancel.review');
  v_existing := portal_private.idem_begin(v_ctx, 'request.cancel_review', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  if v_decision is null or v_decision not in ('confirm', 'decline') then
    perform portal_private.fail(422, 'validation', 'decision');
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if v_request.cancel_requested_at is null or v_request.state not in ('approved', 'cancellation_review') then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_request.cancel_requested_by = v_ctx.user_id then
    perform portal_private.fail(403, 'forbidden', 'independent_review_required');
  end if;
  v_from := v_request.state;
  if v_decision = 'confirm' and v_request.state = 'cancellation_review' and exists (
    select 1 from portal.tasks t
    where t.company_id = v_request.company_id and t.request_id = v_request.id and t.revision = v_request.revision
      and t.kind = 'corrective'
      and (t.state in ('pending', 'blocked')
           or (t.state in ('done', 'exception') and t.exception_signed_off_by is null))) then
    -- Completed actions must be reconciled and signed off before the request can close.
    perform portal_private.fail(409, 'conflict', 'corrective_work_open');
  end if;
  perform portal_private.consume_proof(v_ctx, p_proof, 'request.cancel_review', v_request.id, v_request.revision,
    portal_private.jsonb_digest(jsonb_build_object('decision', v_decision)));

  if v_decision = 'confirm' then
    v_request := portal_private.request_close_cancelled(v_ctx, v_request, v_from);
  else
    update portal.requests set
      state = case when state = 'cancellation_review' then 'in_progress' else state end,
      cancel_requested_at = null, cancel_requested_by = null
    where company_id = v_request.company_id and id = v_request.id
    returning * into v_request;
    update portal.tasks set state = 'pending', blocked_reason = null
    where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision
      and state = 'blocked' and blocked_reason = 'cancellation_review';
    update portal.tasks set
      state = 'not_applicable', evidence_note = 'Cancellation declined', resolved_by = v_ctx.user_id, resolved_at = now()
    where company_id = v_request.company_id and request_id = v_request.id and revision = v_request.revision
      and kind = 'corrective' and state in ('pending', 'blocked');
    perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
      portal_private.actor_kind(v_ctx), 'request.cancel_declined', v_from, v_request.state, v_request.revision);
  end if;
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.cancel_review', 'request', v_request.id, 'success',
    jsonb_build_object('decision', v_decision, 'from', v_from, 'to', v_request.state));
  return portal_private.idem_finish(v_ctx, 'request.cancel_review', p_key,
    portal_private.request_result(v_ctx, v_request.id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Complete. A linked ticket alone never completes work: the checklist does.
-- ---------------------------------------------------------------------------
create or replace function api.request_complete(p_ctx jsonb, p_key text, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_request portal.requests%rowtype;
begin
  perform portal_private.require_perm(v_ctx, 'request.fulfil');
  v_existing := portal_private.idem_begin(v_ctx, 'request.complete', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  v_request := portal_private.request_lock(v_ctx, portal_private.try_uuid(p_payload ->> 'requestId'));
  if v_request.state <> 'in_progress' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  if v_request.subject_unresolved then
    perform portal_private.fail(409, 'conflict', 'awaiting_identity');
  end if;
  if exists (
    select 1 from portal.tasks t
    where t.company_id = v_request.company_id and t.request_id = v_request.id and t.revision = v_request.revision
      and t.state in ('pending', 'blocked')) then
    perform portal_private.fail(409, 'conflict', 'tasks_open');
  end if;
  if exists (
    select 1 from portal.tasks t
    where t.company_id = v_request.company_id and t.request_id = v_request.id and t.revision = v_request.revision
      and t.state = 'exception' and t.exception_signed_off_by is null) then
    perform portal_private.fail(409, 'conflict', 'exception_not_signed_off');
  end if;
  if exists (
    select 1 from portal.request_lines l
    where l.company_id = v_request.company_id and l.request_id = v_request.id and l.revision = v_request.revision
      and l.stock_state in ('reserved', 'pending_return')) then
    perform portal_private.fail(409, 'conflict', 'licence_actions_open');
  end if;

  update portal.requests set state = 'completed', completed_at = now(), awaiting_procurement = false
  where company_id = v_request.company_id and id = v_request.id
  returning * into v_request;
  if v_request.subject_employee_id is not null then
    update portal.employees set state = case when v_request.kind = 'onboard' then 'active' else 'left' end
    where company_id = v_request.company_id and id = v_request.subject_employee_id
      and v_request.kind in ('onboard', 'offboard');
  end if;
  update portal.alerts set state = 'resolved', resolved_by = v_ctx.user_id, resolved_at = now()
  where company_id = v_request.company_id and dedupe_key = 'urgent:' || v_request.id::text and state <> 'resolved';
  perform portal_private.request_event(v_request.company_id, v_request.id, v_ctx.user_id,
    portal_private.actor_kind(v_ctx), 'request.completed', 'in_progress', 'completed', v_request.revision);
  perform portal_private.audit_write(v_request.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'request.complete', 'request', v_request.id, 'success', jsonb_build_object('revision', v_request.revision));
  perform portal_private.ticket_enqueue(v_request, 'completed');
  perform portal_private.notify(v_request.company_id, v_request.id, v_request.revision, 'request_completed');
  return portal_private.idem_finish(v_ctx, 'request.complete', p_key, portal_private.request_result(v_ctx, v_request.id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Dashboard: only projections the caller's permissions allow
-- ---------------------------------------------------------------------------
create or replace function api.dashboard(p_ctx jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_reads boolean;
  v_staff boolean;
  v_create boolean;
  v_stock boolean;
  v_out jsonb;
begin
  v_create := portal_private.has_perm(v_ctx, 'request.create');
  v_staff := portal_private.request_is_staff_view(v_ctx);
  v_reads := v_staff or portal_private.has_perm(v_ctx, 'request.read.own');
  v_stock := portal_private.has_perm(v_ctx, 'stock.read.aggregate');

  v_out := jsonb_build_object(
    'serverTime', now(),
    'actions', case when v_create then (
      select coalesce(jsonb_agg(jsonb_build_object('kind', f.kind, 'formId', f.id, 'name', f.name)
        order by array_position(array['onboard', 'offboard', 'change', 'purchase'], f.kind)), '[]'::jsonb)
      from portal.forms f where f.company_id = v_ctx.company_id and f.published_version is not null)
      else '[]'::jsonb end);

  if v_reads then
    v_out := v_out || jsonb_build_object(
      'counts', (
        select jsonb_build_object(
          'open', count(*) filter (where r.state in ('submitted', 'approved', 'in_progress', 'cancellation_review')),
          'awaitingMe', count(*) filter (where portal_private.request_awaiting(v_ctx, r)),
          'urgentOpen', count(*) filter (where r.urgent and r.state in ('submitted', 'approved', 'in_progress')))
        from portal.requests r
        where r.company_id = v_ctx.company_id and portal_private.request_visible(v_ctx, r)
          and r.submitted_at > now() - interval '400 days'),
      'recent', (
        select coalesce(jsonb_agg(x.j order by x.rn), '[]'::jsonb)
        from (
          select portal_private.request_row_json(v_ctx, r) as j,
                 row_number() over (order by r.submitted_at desc, r.id) as rn
          from portal.requests r
          where r.company_id = v_ctx.company_id and portal_private.request_visible(v_ctx, r)
          order by r.submitted_at desc, r.id
          limit 8) x));
  end if;

  if v_staff then
    v_out := v_out || jsonb_build_object(
      'upcomingCutoffs', (
        select coalesce(jsonb_agg(x.j order by x.effective_at), '[]'::jsonb)
        from (
          select portal_private.request_row_json(v_ctx, r) as j, r.effective_at
          from portal.requests r
          where r.company_id = v_ctx.company_id and r.kind = 'offboard'
            and r.state in ('submitted', 'approved', 'in_progress')
            and r.effective_at < now() + interval '14 days'
            and portal_private.request_visible(v_ctx, r)
          order by r.effective_at
          limit 10) x),
      'alerts', (
        select coalesce(jsonb_agg(jsonb_build_object(
          'id', a.id, 'kind', a.kind, 'severity', a.severity, 'state', a.state, 'objectType', a.object_type,
          'objectId', a.object_id, 'dueAt', a.due_at, 'createdAt', a.created_at) order by a.created_at desc), '[]'::jsonb)
        from (
          select * from portal.alerts a0
          where a0.company_id = v_ctx.company_id and a0.state <> 'resolved'
          order by a0.created_at desc limit 20) a));
  end if;

  if v_stock then
    v_out := v_out || jsonb_build_object('inventory', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'productId', x.id, 'name', x.name, 'status', x.sv ->> 'status', 'available', x.sv -> 'available',
        'shortDemand', x.sv -> 'shortDemand') order by x.name), '[]'::jsonb)
      from (
        select p.id, p.name, portal_private.stock_view(v_ctx.company_id, p, false) as sv
        from portal.products p
        where p.company_id = v_ctx.company_id and p.active and p.model = 'seat') x
      where x.sv ->> 'status' <> 'verified'
         or (x.sv ->> 'shortDemand')::integer > 0
         or (x.sv ->> 'available')::integer = 0));
  end if;

  if portal_private.has_perm(v_ctx, 'draft.manage') then
    v_out := v_out || jsonb_build_object('draftCount', (
      select count(*) from portal.drafts d
      where d.company_id = v_ctx.company_id and d.owner_id = v_ctx.user_id and d.expires_at > now()));
  end if;
  return v_out;
end;
$$;

call portal_private.apply_function_security();
