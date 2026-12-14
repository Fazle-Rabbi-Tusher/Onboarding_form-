-- =============================================================================
-- supabase/seed.sql   LOCAL DEVELOPMENT AND TESTS ONLY
--
-- Loaded by `supabase start` / `supabase db reset` on the local stack. It is never part of
-- a migration and must never be pushed to a hosted project (`--include-seed` is not used
-- anywhere in this repository).
--
-- It creates a separate `portal_fixture` schema with helpers that build synthetic
-- companies and people. Everything is fictional: `.example` addresses, reserved
-- telephone ranges, invented names. The helpers refuse to run when the database holds
-- anything that is not synthetic.
-- =============================================================================

create schema if not exists portal_fixture;
revoke all on schema portal_fixture from public, anon, authenticated, service_role;

create or replace function portal_fixture.assert_synthetic()
returns void
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from portal_private.profiles p where p.email_norm !~ '\.example$') then
    raise exception 'fixtures refused: this database holds non-synthetic identities';
  end if;
  if exists (select 1 from portal.company_domains d where d.domain !~ '\.example$') then
    raise exception 'fixtures refused: this database holds non-synthetic companies';
  end if;
end;
$$;

-- A portal profile for an identity-provider user that already exists.
create or replace function portal_fixture.profile(p_user uuid, p_email text, p_name text)
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  perform portal_fixture.assert_synthetic();
  if p_email !~ '\.example$' then
    raise exception 'fixture identities must use a .example address';
  end if;
  insert into portal_private.profiles (user_id, email_norm, display_name)
  values (p_user, lower(p_email), p_name)
  on conflict (user_id) do nothing;
  insert into portal_private.user_security (user_id) values (p_user) on conflict (user_id) do nothing;
  return p_user;
end;
$$;

-- An approved authenticator binding. A null reviewer records the bootstrap channel.
create or replace function portal_fixture.binding(p_user uuid, p_factor uuid, p_reviewer uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_factor is null then
    return;
  end if;
  update portal_private.factor_bindings set state = 'revoked', revoked_at = now(), revoked_reason = 'fixture'
  where user_id = p_user and state in ('approved', 'pending_review') and factor_id <> p_factor;
  insert into portal_private.factor_bindings
    (user_id, factor_id, state, reviewed_by, reviewed_at, review_channel, review_reference)
  values (p_user, p_factor, 'approved', p_reviewer, now(),
          case when p_reviewer is null then 'bootstrap' else 'in_person' end, 'FIXTURE')
  on conflict (factor_id) do nothing;
end;
$$;

create or replace function portal_fixture.operator(p_user uuid, p_permissions text[] default null)
returns void
language plpgsql
set search_path = ''
as $$
begin
  insert into portal_private.operators (user_id) values (p_user) on conflict (user_id) do nothing;
  insert into portal_private.operator_permissions (user_id, permission)
  select p_user, cp.permission from portal_private.control_permissions cp
  where p_permissions is null or cp.permission = any (p_permissions)
  on conflict (user_id, permission) do nothing;
end;
$$;

create or replace function portal_fixture.member(
  p_company uuid, p_user uuid, p_roles text[], p_authorities text[], p_granted_by uuid, p_reviewed_by uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_role text;
  v_authority text;
begin
  insert into portal.memberships (company_id, user_id, state, created_by, activated_at, activated_by)
  values (p_company, p_user, 'active', p_granted_by, now(), p_reviewed_by)
  on conflict (company_id, user_id) do update set state = 'active', disabled_at = null, disabled_by = null;
  foreach v_role in array p_roles loop
    insert into portal.membership_roles (company_id, user_id, role, granted_by, reviewed_by)
    values (p_company, p_user, v_role, p_granted_by, p_reviewed_by)
    on conflict do nothing;
  end loop;
  foreach v_authority in array coalesce(p_authorities, array[]::text[]) loop
    insert into portal.membership_authorities (company_id, user_id, authority, granted_by, reviewed_by)
    values (p_company, p_user, v_authority, p_granted_by, p_reviewed_by)
    on conflict do nothing;
  end loop;
end;
$$;

create or replace function portal_fixture.product(
  p_company uuid, p_vendor text, p_sku text, p_name text, p_category text, p_model text,
  p_assignable integer default null, p_used integer default null, p_requestable boolean default true)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into portal.products (company_id, vendor, sku, name, category, model, requestable)
  values (p_company, p_vendor, p_sku, p_name, p_category, p_model, p_requestable)
  returning id into v_id;
  insert into portal.stock
    (company_id, product_id, contracted, assignable, used, usage_state, last_verified_at, verified_source)
  values
    (p_company, v_id, p_assignable, p_assignable, p_used,
     case when p_used is null then 'unknown' else 'verified' end,
     case when p_used is null then null else now() end,
     case when p_used is null then null else 'manual' end);
  return v_id;
end;
$$;

create or replace function portal_fixture.employee(
  p_company uuid, p_ref text, p_given text, p_family text, p_email text, p_title text, p_department text)
returns uuid
language sql
set search_path = ''
as $$
  insert into portal.employees (company_id, employee_ref, given_name, family_name, work_email, job_title, department)
  values (p_company, p_ref, p_given, p_family, p_email, p_title, p_department)
  returning id;
$$;

-- Names the holder of a seat that the opening count already includes.
create or replace function portal_fixture.holder(p_company uuid, p_product uuid, p_employee uuid)
returns void
language sql
set search_path = ''
as $$
  insert into portal.assignments (company_id, product_id, employee_id, origin)
  values (p_company, p_product, p_employee, 'existing');
$$;

-- Publishes the four starter forms for a company, exactly as an operator would after review.
create or replace function portal_fixture.publish_forms(p_company uuid, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_bp portal_private.form_blueprints%rowtype;
  v_form uuid;
begin
  for v_bp in select * from portal_private.form_blueprints order by kind loop
    if exists (select 1 from portal.forms f where f.company_id = p_company and f.kind = v_bp.kind) then
      continue;
    end if;
    insert into portal.forms (company_id, kind, name, created_by, published_version)
    values (p_company, v_bp.kind, v_bp.name, p_actor, 1)
    returning id into v_form;
    insert into portal.form_versions
      (company_id, form_id, version, state, schema, schema_hash, note, created_by, published_by, published_at)
    values (p_company, v_form, 1, 'published', v_bp.schema, portal_private.jsonb_digest(v_bp.schema),
            'Starter template', p_actor, p_actor, now());
  end loop;
end;
$$;

-- Publishes a new version of one form with a changed schema.
create or replace function portal_fixture.republish(p_company uuid, p_kind text, p_schema jsonb, p_actor uuid, p_note text)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_form uuid;
  v_next integer;
  v_err text;
begin
  v_err := portal_private.form_schema_error(p_kind, p_schema);
  if v_err is not null then
    raise exception 'fixture form schema for % is invalid: %', p_kind, v_err;
  end if;
  select f.id into v_form from portal.forms f where f.company_id = p_company and f.kind = p_kind;
  select coalesce(max(fv.version), 0) + 1 into v_next
  from portal.form_versions fv where fv.company_id = p_company and fv.form_id = v_form;
  update portal.form_versions set state = 'retired'
  where company_id = p_company and form_id = v_form and state = 'published';
  insert into portal.form_versions
    (company_id, form_id, version, state, schema, schema_hash, note, created_by, published_by, published_at)
  values (p_company, v_form, v_next, 'published', p_schema, portal_private.jsonb_digest(p_schema), p_note,
          p_actor, p_actor, now());
  update portal.forms set published_version = v_next where company_id = p_company and id = v_form;
  return v_next;
end;
$$;

-- A complete client: verified domain, contacts, retention, approved mock mapping and forms.
-- p_spec keys: name, domain, timeZone, prefix, ticketMode, state ('active' | 'setup').
create or replace function portal_fixture.company(p_spec jsonb, p_op1 uuid, p_op2 uuid)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
  v_state text := coalesce(p_spec ->> 'state', 'active');
  v_domain text := p_spec ->> 'domain';
  v_destination jsonb;
begin
  perform portal_fixture.assert_synthetic();
  if v_domain !~ '\.example$' then
    raise exception 'fixture companies must use a .example domain';
  end if;
  insert into portal.companies (display_name, state, timezone, reference_prefix, ticket_mode, emergency_procedure, created_by)
  values (
    p_spec ->> 'name', v_state, coalesce(p_spec ->> 'timeZone', 'Australia/Sydney'),
    coalesce(p_spec ->> 'prefix', 'ICT'), coalesce(p_spec ->> 'ticketMode', 'on_approval'),
    case when v_state = 'active' then
      'Phone the IC Technology service desk on 02 5550 0199 and quote your request reference. '
      || 'Do not rely on this portal alone for an urgent cutoff.' end,
    p_op1)
  returning id into v_id;
  insert into portal.company_counters (company_id) values (v_id);

  if v_state <> 'active' then
    insert into portal.company_domains (company_id, domain, state, added_by)
    values (v_id, v_domain, 'pending', p_op1);
    return v_id;
  end if;

  insert into portal.company_domains (company_id, domain, state, added_by, verified_by, verified_at, verification_method)
  values (v_id, v_domain, 'verified', p_op1, p_op2, now(), 'contract_record');

  insert into portal.company_contacts (company_id, kind, contact_name, email, phone, added_by, verified_by, verified_at)
  values
    (v_id, 'authorised', 'Authorised contact', 'authorised.contact@' || v_domain, '+61 2 5550 0110', p_op1, p_op2, now()),
    (v_id, 'escalation', 'IT escalation', 'it.escalation@' || v_domain, '+61 2 5550 0111', p_op1, p_op2, now()),
    (v_id, 'fallback', 'Office manager', 'office.manager@' || v_domain, '+61 2 5550 0112', p_op1, p_op2, now()),
    (v_id, 'emergency', 'After hours', null, '+61 491 570 156', p_op1, p_op2, now());

  insert into portal.retention_settings (company_id, category, retain_days, set_by)
  select v_id, d.key, (d.value #>> '{}')::integer, p_op1
  from jsonb_each(portal_private.retention_defaults()) d;

  v_destination := jsonb_build_object('queue', lower(regexp_replace(p_spec ->> 'name', '[^A-Za-z0-9]+', '-', 'g')));
  insert into portal.integration_mappings
    (company_id, version, adapter, destination, destination_digest, state, proposed_by, reviewed_by, reviewed_at)
  values (v_id, 1, 'mock', v_destination, portal_private.jsonb_digest(v_destination), 'approved', p_op1, p_op2, now());

  perform portal_fixture.publish_forms(v_id, p_op1);
  return v_id;
end;
$$;

-- Test and load helper: an already-active portal session for a user, as if they had just
-- completed email code and authenticator sign-in. Returns the provider session id to place
-- in the test JWT. Exists only on the local stack.
create or replace function portal_fixture.session(
  p_user uuid, p_company uuid, p_kind text default 'member', p_provider_session uuid default null,
  p_grant uuid default null)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_provider uuid := coalesce(p_provider_session, gen_random_uuid());
  v_factor uuid;
  v_epoch integer;
begin
  perform portal_fixture.assert_synthetic();
  select fb.factor_id into v_factor from portal_private.factor_bindings fb
  where fb.user_id = p_user and fb.state = 'approved';
  select us.security_epoch into v_epoch from portal_private.user_security us where us.user_id = p_user;
  if v_factor is null or v_epoch is null then
    raise exception 'fixture user has no approved authenticator binding';
  end if;
  insert into portal_private.sessions
    (handle_digest, stage, email_norm, user_id, provider_user_id, provider_session_id, factor_id,
     security_epoch, active_company_id, context_kind, context_version, support_grant_id, step_up_at,
     signed_in_at, idle_expires_at, absolute_expires_at, client_label)
  select
    extensions.digest(gen_random_uuid()::text, 'sha256'), 'active', p.email_norm, p_user, p_user, v_provider, v_factor,
    v_epoch, p_company, case when p_company is null then null else p_kind end, 1, p_grant, now(),
    now(), now() + interval '15 minutes', now() + interval '8 hours', 'fixture'
  from portal_private.profiles p where p.user_id = p_user;
  return v_provider;
end;
$$;

-- The standard local data set. p_users maps a short key to {"id": uuid, "factorId": uuid|null}.
-- Keys: op1 op2 tech tech2 acacia_requester acacia_requester2 acacia_approver acacia_approver2
--       acacia_admin acacia_auditor banksia_requester banksia_approver banksia_admin
create or replace function portal_fixture.seed(p_users jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  u record;
  v_op1 uuid;
  v_op2 uuid;
  v_tech uuid;
  v_tech2 uuid;
  v_acacia uuid;
  v_banksia uuid;
  v_corymbia uuid;
  v_bluebeam uuid;
  v_m365 uuid;
  v_acrobat uuid;
  v_codetwo uuid;
  v_vpn uuid;
  v_maya uuid;
  v_liam uuid;
  v_robin uuid;
  v_schema jsonb;
  v_people constant jsonb := '{
    "op1": ["olivia.operator@ictechnology.example", "Olivia Operator"],
    "op2": ["oscar.operator@ictechnology.example", "Oscar Operator"],
    "tech": ["taylor.technician@ictechnology.example", "Taylor Technician"],
    "tech2": ["toby.technician@ictechnology.example", "Toby Technician"],
    "acacia_requester": ["riley.requester@acacia.example", "Riley Requester"],
    "acacia_requester2": ["robin.requester@acacia.example", "Robin Requester"],
    "acacia_approver": ["avery.approver@acacia.example", "Avery Approver"],
    "acacia_approver2": ["ashton.approver@acacia.example", "Ashton Approver"],
    "acacia_admin": ["alex.admin@acacia.example", "Alex Admin"],
    "acacia_auditor": ["audrey.auditor@acacia.example", "Audrey Auditor"],
    "banksia_requester": ["blake.requester@banksia.example", "Blake Requester"],
    "banksia_approver": ["bailey.approver@banksia.example", "Bailey Approver"],
    "banksia_admin": ["brooke.admin@banksia.example", "Brooke Admin"]
  }';
begin
  perform portal_fixture.assert_synthetic();
  if exists (select 1 from portal.companies) then
    raise exception 'fixtures are already loaded: reset the local database first';
  end if;
  for u in select k.key, k.value from jsonb_each(v_people) k loop
    if not (p_users ? u.key) then
      raise exception 'fixture user % is missing', u.key;
    end if;
    perform portal_fixture.profile((p_users -> u.key ->> 'id')::uuid, u.value ->> 0, u.value ->> 1);
  end loop;
  v_op1 := (p_users #>> '{op1,id}')::uuid;
  v_op2 := (p_users #>> '{op2,id}')::uuid;
  v_tech := (p_users #>> '{tech,id}')::uuid;
  v_tech2 := (p_users #>> '{tech2,id}')::uuid;

  perform portal_fixture.operator(v_op1);
  perform portal_fixture.operator(v_op2);
  for u in select k.key, k.value from jsonb_each(p_users) k where v_people ? k.key loop
    perform portal_fixture.binding((u.value ->> 'id')::uuid, (u.value ->> 'factorId')::uuid,
      case when u.key in ('op1', 'op2') then null when u.key = 'tech' then v_op1 else v_op2 end);
  end loop;

  -- Acacia Architects -------------------------------------------------------------
  v_acacia := portal_fixture.company(jsonb_build_object(
    'name', 'Acacia Architects', 'domain', 'acacia.example', 'timeZone', 'Australia/Sydney', 'prefix', 'ICT'),
    v_op1, v_op2);
  perform portal_fixture.member(v_acacia, (p_users #>> '{acacia_requester,id}')::uuid, array['requester'], null, v_op1, v_op2);
  perform portal_fixture.member(v_acacia, (p_users #>> '{acacia_requester2,id}')::uuid, array['requester'], null, v_op1, v_op2);
  perform portal_fixture.member(v_acacia, (p_users #>> '{acacia_approver,id}')::uuid, array['approver'],
    array['approve.purchase'], v_op1, v_op2);
  perform portal_fixture.member(v_acacia, (p_users #>> '{acacia_approver2,id}')::uuid, array['approver'],
    array['approve.forwarding'], v_op1, v_op2);
  perform portal_fixture.member(v_acacia, (p_users #>> '{acacia_admin,id}')::uuid, array['company_admin'], null, v_op1, v_op2);
  perform portal_fixture.member(v_acacia, (p_users #>> '{acacia_auditor,id}')::uuid, array['auditor'],
    array['audit.export'], v_op1, v_op2);
  perform portal_fixture.member(v_acacia, v_tech, array['technician'], array['stock.reconcile'], v_op1, v_op2);
  perform portal_fixture.member(v_acacia, v_tech2, array['technician'], null, v_op1, v_op2);

  v_bluebeam := portal_fixture.product(v_acacia, 'Bluebeam', 'BB-COMPLETE', 'Bluebeam Complete', 'bluebeam', 'seat', 100, 92);
  v_m365 := portal_fixture.product(v_acacia, 'Microsoft', 'M365-BP', 'Microsoft 365 Business Premium', 'microsoft365', 'seat', 60, 55);
  v_acrobat := portal_fixture.product(v_acacia, 'Adobe', 'ACRO-PRO', 'Adobe Acrobat Pro', 'adobe', 'seat', 10, 10);
  v_codetwo := portal_fixture.product(v_acacia, 'CodeTwo', 'CT-SIG', 'CodeTwo Email Signatures', 'codetwo', 'seat', 60, 58);
  perform portal_fixture.product(v_acacia, 'Autodesk', 'AEC-COLL', 'Autodesk AEC Collection', 'autodesk', 'seat', 25, null);
  v_vpn := portal_fixture.product(v_acacia, 'IC Technology', 'VPN', 'Remote access VPN', 'custom', 'unlimited');

  v_maya := portal_fixture.employee(v_acacia, 'E1001', 'Maya', 'Thornton', 'maya.thornton@acacia.example', 'Senior Architect', 'Design');
  v_liam := portal_fixture.employee(v_acacia, 'E1002', 'Liam', 'Castellano', 'liam.castellano@acacia.example', 'Project Lead', 'Delivery');
  perform portal_fixture.employee(v_acacia, 'E1003', 'Priya', 'Raman', 'priya.raman@acacia.example', 'Graduate Architect', 'Design');
  perform portal_fixture.employee(v_acacia, 'E1004', 'Noah', 'Fitzgerald', 'noah.fitzgerald@acacia.example', 'Drafter', 'Documentation');
  perform portal_fixture.employee(v_acacia, 'E1005', 'Zara', 'Whitlock', 'zara.whitlock@acacia.example', 'Office Manager', 'Operations');
  -- Robin is both an employee and a portal user: a leaver whose portal access must also end.
  v_robin := portal_fixture.employee(v_acacia, 'E1006', 'Robin', 'Requester', 'robin.requester@acacia.example', 'Studio Coordinator', 'Operations');
  perform portal_fixture.holder(v_acacia, v_bluebeam, v_maya);
  perform portal_fixture.holder(v_acacia, v_m365, v_maya);
  perform portal_fixture.holder(v_acacia, v_bluebeam, v_liam);
  perform portal_fixture.holder(v_acacia, v_m365, v_robin);
  perform portal_fixture.holder(v_acacia, v_bluebeam, v_robin);

  -- Acacia's own onboarding form: position profiles pre-select what each role normally gets.
  select fv.schema into v_schema
  from portal.forms f
  join portal.form_versions fv on fv.company_id = f.company_id and fv.form_id = f.id and fv.version = f.published_version
  where f.company_id = v_acacia and f.kind = 'onboard';
  v_schema := v_schema || jsonb_build_object('presets', jsonb_build_array(
    jsonb_build_object('id', 'architect', 'label', 'Architect', 'values', jsonb_build_object(
      'department', 'Design', 'vpn', true, 'computer', 'laptop',
      'peripherals', jsonb_build_array('monitor', 'dock', 'keyboard_mouse'),
      'software', jsonb_build_array(
        jsonb_build_object('productId', v_m365, 'quantity', 1),
        jsonb_build_object('productId', v_bluebeam, 'quantity', 1),
        jsonb_build_object('productId', v_codetwo, 'quantity', 1)))),
    jsonb_build_object('id', 'office', 'label', 'Office and administration', 'values', jsonb_build_object(
      'department', 'Operations', 'computer', 'desktop',
      'peripherals', jsonb_build_array('monitor', 'keyboard_mouse', 'headset'),
      'software', jsonb_build_array(
        jsonb_build_object('productId', v_m365, 'quantity', 1),
        jsonb_build_object('productId', v_codetwo, 'quantity', 1))))));
  perform portal_fixture.republish(v_acacia, 'onboard', v_schema, v_op1, 'Position profiles added');

  -- Banksia Builders: different apps, different form, tickets raised on submission ----
  v_banksia := portal_fixture.company(jsonb_build_object(
    'name', 'Banksia Builders', 'domain', 'banksia.example', 'timeZone', 'Australia/Perth', 'prefix', 'BNK',
    'ticketMode', 'on_submission'), v_op1, v_op2);
  perform portal_fixture.member(v_banksia, (p_users #>> '{banksia_requester,id}')::uuid, array['requester'], null, v_op1, v_op2);
  perform portal_fixture.member(v_banksia, (p_users #>> '{banksia_approver,id}')::uuid, array['approver'],
    array['approve.purchase'], v_op1, v_op2);
  perform portal_fixture.member(v_banksia, (p_users #>> '{banksia_admin,id}')::uuid, array['company_admin'], null, v_op1, v_op2);
  perform portal_fixture.member(v_banksia, v_tech, array['technician'], array['stock.reconcile'], v_op1, v_op2);

  perform portal_fixture.product(v_banksia, 'Microsoft', 'M365-BS', 'Microsoft 365 Business Standard', 'microsoft365', 'seat', 40, 31);
  perform portal_fixture.product(v_banksia, 'MYOB', 'MYOB-ADV', 'MYOB Advanced', 'custom', 'seat', 12, 11);
  perform portal_fixture.product(v_banksia, 'Bluebeam', 'BB-CORE', 'Bluebeam Core', 'bluebeam', 'seat', 20, 20);
  perform portal_fixture.product(v_banksia, 'Procore', 'PROCORE-USER', 'Procore', 'custom', 'unlimited');
  perform portal_fixture.product(v_banksia, 'Telco', 'SITE-TABLET', 'Site tablet data plan', 'custom', 'usage');
  perform portal_fixture.employee(v_banksia, 'B2001', 'Jack', 'Brennan', 'jack.brennan@banksia.example', 'Site Supervisor', 'Construction');
  perform portal_fixture.employee(v_banksia, 'B2002', 'Ella', 'Marchetti', 'ella.marchetti@banksia.example', 'Estimator', 'Commercial');
  perform portal_fixture.employee(v_banksia, 'B2003', 'Tom', 'Okafor', 'tom.okafor@banksia.example', 'Contracts Administrator', 'Commercial');

  select fv.schema into v_schema
  from portal.forms f
  join portal.form_versions fv on fv.company_id = f.company_id and fv.form_id = f.id and fv.version = f.published_version
  where f.company_id = v_banksia and f.kind = 'onboard';
  v_schema := jsonb_set(v_schema, '{sections}', (v_schema -> 'sections') || jsonb_build_array(jsonb_build_object(
    'id', 'site', 'title', 'Site access',
    'help', 'Banksia Builders only: arrangements for people who work on site.',
    'fields', jsonb_build_array(
      jsonb_build_object('id', 'siteBased', 'type', 'checkbox', 'label', 'Works on construction sites'),
      jsonb_build_object('id', 'siteInduction', 'type', 'checkbox', 'label', 'Book a site induction',
        'visibleWhen', jsonb_build_object('field', 'siteBased', 'equals', true),
        'task', jsonb_build_object('code', 'site.induction', 'label', 'Book site induction')),
      jsonb_build_object('id', 'procoreProjects', 'type', 'textarea', 'label', 'Procore projects', 'maxLength', 600,
        'help', 'One project per line.',
        'visibleWhen', jsonb_build_object('field', 'siteBased', 'equals', true),
        'task', jsonb_build_object('code', 'procore.projects', 'label', 'Add to Procore projects'))))));
  perform portal_fixture.republish(v_banksia, 'onboard', v_schema, v_op1, 'Site access section added');

  -- A third client that is still being set up, to show the checklist ------------------
  v_corymbia := portal_fixture.company(jsonb_build_object(
    'name', 'Corymbia Consulting', 'domain', 'corymbia.example', 'timeZone', 'Australia/Brisbane',
    'prefix', 'COR', 'state', 'setup'), v_op1, v_op2);

  return jsonb_build_object('acacia', v_acacia, 'banksia', v_banksia, 'corymbia', v_corymbia,
    'bluebeam', v_bluebeam, 'm365', v_m365, 'acrobat', v_acrobat, 'vpn', v_vpn);
end;
$$;

-- Load fixture: many small clients served by the same technician. Adding one more client is
-- one more call: configuration only, no schema change.
create or replace function portal_fixture.bulk_companies(
  p_from integer, p_to integer, p_requester uuid, p_approver uuid, p_technician uuid, p_op1 uuid, p_op2 uuid)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  i integer;
  v_id uuid;
begin
  for i in p_from .. p_to loop
    v_id := portal_fixture.company(jsonb_build_object(
      'name', 'Fixture Client ' || lpad(i::text, 3, '0'),
      'domain', 'client' || lpad(i::text, 3, '0') || '.example',
      'prefix', 'FX' || chr(65 + (i / 26) % 26) || chr(65 + i % 26)), p_op1, p_op2);
    perform portal_fixture.member(v_id, p_requester, array['requester'], null, p_op1, p_op2);
    perform portal_fixture.member(v_id, p_approver, array['approver'], array['approve.purchase'], p_op1, p_op2);
    perform portal_fixture.member(v_id, p_technician, array['technician'], array['stock.reconcile'], p_op1, p_op2);
    perform portal_fixture.product(v_id, 'Microsoft', 'M365-BP', 'Microsoft 365 Business Premium', 'microsoft365', 'seat', 50, 40);
    perform portal_fixture.product(v_id, 'IC Technology', 'VPN', 'Remote access VPN', 'custom', 'unlimited');
    perform portal_fixture.employee(v_id, 'F' || lpad(i::text, 4, '0'), 'Sam', 'Example' || i::text,
      'sam.example@client' || lpad(i::text, 3, '0') || '.example', 'Analyst', 'General');
  end loop;
  return p_to - p_from + 1;
end;
$$;
