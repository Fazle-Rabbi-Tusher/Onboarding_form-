-- =============================================================================
-- 20261214101000_forms.sql
-- Safe declarative forms: schema checking, server-side answer validation, local-time
-- resolution, starter blueprints and the form builder API.
--
-- A form schema is data only. There are no scripts, HTML or expressions: conditions are a
-- closed set of comparisons against earlier fields. The database validates answers against
-- the published version: unknown fields are rejected and hidden answers are cleared.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Conditions
-- ---------------------------------------------------------------------------
create or replace function portal_private.form_answer_present(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_value is not null and case jsonb_typeof(p_value)
    when 'null' then false
    when 'string' then length(btrim(p_value #>> '{}')) > 0
    when 'array' then jsonb_array_length(p_value) > 0
    when 'boolean' then (p_value #>> '{}')::boolean
    when 'object' then p_value <> '{}'::jsonb
    else true
  end;
$$;

create or replace function portal_private.form_cond_error(p_cond jsonb, p_known text[], p_depth integer)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_item jsonb;
  v_err text;
  v_keys text[];
begin
  if p_cond is null or jsonb_typeof(p_cond) <> 'object' or p_depth > 3 then
    return 'condition';
  end if;
  select array_agg(k order by k) into v_keys from jsonb_object_keys(p_cond) k;
  if v_keys is null then
    return 'condition';
  end if;
  if v_keys = array['all'] or v_keys = array['any'] then
    if jsonb_typeof(p_cond -> v_keys[1]) <> 'array'
       or jsonb_array_length(p_cond -> v_keys[1]) not between 1 and 8 then
      return 'condition';
    end if;
    for v_item in select * from jsonb_array_elements(p_cond -> v_keys[1]) loop
      v_err := portal_private.form_cond_error(v_item, p_known, p_depth + 1);
      if v_err is not null then
        return v_err;
      end if;
    end loop;
    return null;
  elsif v_keys = array['not'] then
    return portal_private.form_cond_error(p_cond -> 'not', p_known, p_depth + 1);
  end if;
  if cardinality(v_keys) <> 2 or not ('field' = any (v_keys)) then
    return 'condition';
  end if;
  if jsonb_typeof(p_cond -> 'field') <> 'string' or not ((p_cond ->> 'field') = any (p_known)) then
    return 'condition_field';
  end if;
  if p_cond ? 'equals' or p_cond ? 'notEquals' then
    if jsonb_typeof(coalesce(p_cond -> 'equals', p_cond -> 'notEquals')) not in ('string', 'boolean', 'number') then
      return 'condition';
    end if;
  elsif p_cond ? 'in' then
    if jsonb_typeof(p_cond -> 'in') <> 'array'
       or jsonb_array_length(p_cond -> 'in') not between 1 and 20
       or exists (select 1 from jsonb_array_elements(p_cond -> 'in') x where jsonb_typeof(x) <> 'string') then
      return 'condition';
    end if;
  elsif p_cond ? 'answered' then
    if jsonb_typeof(p_cond -> 'answered') <> 'boolean' then
      return 'condition';
    end if;
  else
    return 'condition';
  end if;
  return null;
end;
$$;

create or replace function portal_private.form_cond(p_cond jsonb, p_answers jsonb, p_depth integer default 0)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_item jsonb;
  v_value jsonb;
  v_expected jsonb;
begin
  if p_cond is null or jsonb_typeof(p_cond) <> 'object' or p_depth > 4 then
    return false;
  end if;
  if p_cond ? 'all' then
    for v_item in select * from jsonb_array_elements(p_cond -> 'all') loop
      if not portal_private.form_cond(v_item, p_answers, p_depth + 1) then
        return false;
      end if;
    end loop;
    return true;
  elsif p_cond ? 'any' then
    for v_item in select * from jsonb_array_elements(p_cond -> 'any') loop
      if portal_private.form_cond(v_item, p_answers, p_depth + 1) then
        return true;
      end if;
    end loop;
    return false;
  elsif p_cond ? 'not' then
    return not portal_private.form_cond(p_cond -> 'not', p_answers, p_depth + 1);
  end if;
  v_value := p_answers -> (p_cond ->> 'field');
  if p_cond ? 'answered' then
    return portal_private.form_answer_present(v_value) = (p_cond ->> 'answered')::boolean;
  elsif p_cond ? 'equals' or p_cond ? 'notEquals' then
    v_expected := coalesce(p_cond -> 'equals', p_cond -> 'notEquals');
    if v_value is null or jsonb_typeof(v_value) = 'null' then
      -- An unanswered checkbox is false; any other unanswered field equals nothing.
      v_value := case when jsonb_typeof(v_expected) = 'boolean' then 'false'::jsonb else null end;
    end if;
    if p_cond ? 'equals' then
      return coalesce(v_value = v_expected, false);
    end if;
    return not coalesce(v_value = v_expected, false);
  elsif p_cond ? 'in' then
    if v_value is null then
      return false;
    end if;
    if jsonb_typeof(v_value) = 'array' then
      return exists (select 1 from jsonb_array_elements(v_value) x where (p_cond -> 'in') @> jsonb_build_array(x));
    end if;
    return (p_cond -> 'in') @> jsonb_build_array(v_value);
  end if;
  return false;
end;
$$;

-- ---------------------------------------------------------------------------
-- Schema structure
-- ---------------------------------------------------------------------------
create or replace function portal_private.form_binding_ok(p_kind text, p_binding text, p_type text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case p_binding
    when 'givenName' then p_type = 'text' and p_kind = 'onboard'
    when 'familyName' then p_type = 'text' and p_kind = 'onboard'
    when 'jobTitle' then p_type = 'text' and p_kind = 'onboard'
    when 'department' then p_type = 'text' and p_kind = 'onboard'
    when 'manager' then p_type = 'text' and p_kind = 'onboard'
    when 'employeeRef' then p_type = 'text' and p_kind = 'onboard'
    when 'workEmail' then p_type = 'email' and p_kind = 'onboard'
    when 'subject' then p_type = 'employee' and p_kind in ('offboard', 'change')
    when 'software' then p_type = 'products' and p_kind in ('onboard', 'change')
    when 'licenceReturn' then p_type = 'products' and p_kind in ('offboard', 'change')
    when 'purchase' then p_type = 'products' and p_kind = 'purchase'
    when 'accessLines' then p_type = 'access' and p_kind = 'change'
    when 'revokeAll' then p_type = 'checkbox' and p_kind = 'offboard'
    when 'forwardingEnabled' then p_type = 'checkbox' and p_kind = 'offboard'
    when 'retentionHold' then p_type = 'checkbox' and p_kind = 'offboard'
    when 'forwardingDestination' then p_type = 'email' and p_kind = 'offboard'
    when 'forwardingEnd' then p_type = 'date' and p_kind = 'offboard'
    when 'lastWorkingDay' then p_type = 'date' and p_kind = 'offboard'
    when 'mailboxRetention' then p_type = 'select' and p_kind = 'offboard'
    when 'justification' then p_type in ('text', 'textarea') and p_kind in ('change', 'purchase')
    else false
  end;
$$;

-- Returns null when the schema is acceptable, otherwise a short machine code.
create or replace function portal_private.form_schema_error(p_kind text, p_schema jsonb)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_section jsonb;
  v_field jsonb;
  v_opt jsonb;
  v_task jsonb;
  v_preset jsonb;
  v_known text[] := array[]::text[];
  v_bindings text[] := array[]::text[];
  v_section_ids text[] := array[]::text[];
  v_task_codes text[] := array[]::text[];
  v_preset_ids text[] := array[]::text[];
  v_values text[];
  v_required text[];
  v_count integer := 0;
  v_id text;
  v_type text;
  v_err text;
begin
  if p_schema is null or jsonb_typeof(p_schema) <> 'object' then
    return 'schema';
  end if;
  if exists (select 1 from jsonb_object_keys(p_schema) k
             where k not in ('schemaVersion', 'title', 'intro', 'sections', 'presets')) then
    return 'schema_unknown_key';
  end if;
  if jsonb_typeof(p_schema -> 'schemaVersion') <> 'number' or (p_schema ->> 'schemaVersion') <> '1' then
    return 'schema_version';
  end if;
  if p_schema ? 'title' and (jsonb_typeof(p_schema -> 'title') <> 'string'
      or length(btrim(p_schema ->> 'title')) not between 1 and 120) then
    return 'title';
  end if;
  if p_schema ? 'intro' and (jsonb_typeof(p_schema -> 'intro') <> 'string' or length(p_schema ->> 'intro') > 600) then
    return 'intro';
  end if;
  if jsonb_typeof(p_schema -> 'sections') <> 'array'
     or jsonb_array_length(p_schema -> 'sections') not between 1 and 12 then
    return 'sections';
  end if;

  for v_section in select * from jsonb_array_elements(p_schema -> 'sections') loop
    if jsonb_typeof(v_section) <> 'object'
       or exists (select 1 from jsonb_object_keys(v_section) k
                  where k not in ('id', 'title', 'help', 'visibleWhen', 'fields')) then
      return 'section';
    end if;
    v_id := v_section ->> 'id';
    if jsonb_typeof(v_section -> 'id') <> 'string' or v_id !~ '^[a-z][A-Za-z0-9]{0,39}$' or v_id = any (v_section_ids) then
      return 'section_id';
    end if;
    v_section_ids := v_section_ids || v_id;
    if jsonb_typeof(v_section -> 'title') <> 'string' or length(btrim(v_section ->> 'title')) not between 1 and 120 then
      return 'section_title';
    end if;
    if v_section ? 'help' and (jsonb_typeof(v_section -> 'help') <> 'string' or length(v_section ->> 'help') > 600) then
      return 'section_help';
    end if;
    if v_section ? 'visibleWhen' then
      v_err := portal_private.form_cond_error(v_section -> 'visibleWhen', v_known, 0);
      if v_err is not null then
        return v_err;
      end if;
    end if;
    if jsonb_typeof(v_section -> 'fields') <> 'array'
       or jsonb_array_length(v_section -> 'fields') not between 1 and 40 then
      return 'fields';
    end if;

    for v_field in select * from jsonb_array_elements(v_section -> 'fields') loop
      v_count := v_count + 1;
      if v_count > 120 then
        return 'too_many_fields';
      end if;
      if jsonb_typeof(v_field) <> 'object'
         or exists (select 1 from jsonb_object_keys(v_field) k
                    where k not in ('id', 'type', 'label', 'help', 'required', 'requiredWhen', 'visibleWhen',
                                    'maxLength', 'options', 'binding', 'min', 'max', 'maxQuantity', 'task', 'group')) then
        return 'field';
      end if;
      v_id := v_field ->> 'id';
      if jsonb_typeof(v_field -> 'id') <> 'string' or v_id !~ '^[a-z][A-Za-z0-9]{0,39}$' or v_id = any (v_known) then
        return 'field_id';
      end if;
      v_type := v_field ->> 'type';
      if jsonb_typeof(v_field -> 'type') <> 'string'
         or v_type not in ('text', 'textarea', 'email', 'phone', 'date', 'select', 'multiselect', 'checkbox',
                           'number', 'products', 'employee', 'access', 'info') then
        return 'field_type';
      end if;
      if jsonb_typeof(v_field -> 'label') <> 'string' or length(btrim(v_field ->> 'label')) not between 1 and 240 then
        return 'field_label';
      end if;
      if v_field ? 'help' and (jsonb_typeof(v_field -> 'help') <> 'string' or length(v_field ->> 'help') > 600) then
        return 'field_help';
      end if;
      -- Employee forms never collect credentials.
      if v_type <> 'info' and lower(v_id || ' ' || (v_field ->> 'label'))
           ~ '(password|passcode|passphrase|secret|token|recovery code|verification code|security code|\mpin\M|one[- ]time code)' then
        return 'secret_field';
      end if;
      if v_field ? 'required' and jsonb_typeof(v_field -> 'required') <> 'boolean' then
        return 'field_required';
      end if;
      if v_field ? 'visibleWhen' then
        v_err := portal_private.form_cond_error(v_field -> 'visibleWhen', v_known, 0);
        if v_err is not null then
          return v_err;
        end if;
      end if;
      if v_field ? 'requiredWhen' then
        v_err := portal_private.form_cond_error(v_field -> 'requiredWhen', v_known, 0);
        if v_err is not null then
          return v_err;
        end if;
      end if;
      if v_field ? 'maxLength' and (v_type not in ('text', 'textarea')
          or jsonb_typeof(v_field -> 'maxLength') <> 'number'
          or (v_field ->> 'maxLength') !~ '^[0-9]{1,4}$'
          or (v_field ->> 'maxLength')::integer not between 1 and 4000) then
        return 'field_max_length';
      end if;
      if v_type in ('select', 'multiselect', 'access') then
        if jsonb_typeof(v_field -> 'options') <> 'array'
           or jsonb_array_length(v_field -> 'options') not between 1 and 60 then
          return 'field_options';
        end if;
        v_values := array[]::text[];
        for v_opt in select * from jsonb_array_elements(v_field -> 'options') loop
          if jsonb_typeof(v_opt) <> 'object'
             or (select count(*) from jsonb_object_keys(v_opt)) <> 2
             or jsonb_typeof(v_opt -> 'value') <> 'string' or jsonb_typeof(v_opt -> 'label') <> 'string'
             or (v_opt ->> 'value') !~ '^[a-z0-9_]{1,40}$'
             or length(btrim(v_opt ->> 'label')) not between 1 and 120
             or (v_opt ->> 'value') = any (v_values) then
            return 'field_options';
          end if;
          v_values := v_values || (v_opt ->> 'value');
        end loop;
      elsif v_field ? 'options' then
        return 'field_options';
      end if;
      if v_type = 'number' then
        if (v_field ? 'min' and (jsonb_typeof(v_field -> 'min') <> 'number' or (v_field ->> 'min') !~ '^-?[0-9]{1,9}$'))
           or (v_field ? 'max' and (jsonb_typeof(v_field -> 'max') <> 'number' or (v_field ->> 'max') !~ '^-?[0-9]{1,9}$')) then
          return 'field_range';
        end if;
      elsif v_field ? 'min' or v_field ? 'max' then
        return 'field_range';
      end if;
      if v_field ? 'maxQuantity' and (v_type <> 'products'
          or jsonb_typeof(v_field -> 'maxQuantity') <> 'number'
          or (v_field ->> 'maxQuantity') !~ '^[0-9]{1,3}$'
          or (v_field ->> 'maxQuantity')::integer not between 1 and 500) then
        return 'field_quantity';
      end if;
      if v_field ? 'group' and (jsonb_typeof(v_field -> 'group') <> 'string' or (v_field ->> 'group') <> 'removal'
          or p_kind <> 'offboard') then
        return 'field_group';
      end if;
      if v_field ? 'binding' then
        if jsonb_typeof(v_field -> 'binding') <> 'string' or (v_field ->> 'binding') = any (v_bindings) then
          return 'binding_duplicate';
        end if;
        if not portal_private.form_binding_ok(p_kind, v_field ->> 'binding', v_type) then
          return 'binding';
        end if;
        v_bindings := v_bindings || (v_field ->> 'binding');
      end if;
      if v_type = 'info' and (v_field ? 'required' or v_field ? 'requiredWhen' or v_field ? 'binding') then
        return 'field';
      end if;
      if v_field ? 'task' then
        v_task := v_field -> 'task';
        if jsonb_typeof(v_task) <> 'object'
           or exists (select 1 from jsonb_object_keys(v_task) k
                      where k not in ('code', 'label', 'timing', 'kind', 'always', 'perOption', 'when'))
           or jsonb_typeof(v_task -> 'code') <> 'string' or (v_task ->> 'code') !~ '^[a-z_.]{2,40}$'
           or (v_task ->> 'code') = any (v_task_codes)
           or (v_task ->> 'code') ~ '^(licence|procurement|identity|portal|corrective|access)\.'
           or jsonb_typeof(v_task -> 'label') <> 'string'
           or length(btrim(v_task ->> 'label')) not between 2 and 120
           or (v_task ? 'timing' and coalesce(v_task ->> 'timing', '') not in ('any', 'at_effective'))
           or (v_task ? 'kind' and coalesce(v_task ->> 'kind', '') not in ('checklist', 'handover'))
           or (v_task ? 'always' and jsonb_typeof(v_task -> 'always') <> 'boolean')
           or (v_task ? 'perOption' and (jsonb_typeof(v_task -> 'perOption') <> 'boolean' or v_type <> 'multiselect')) then
          return 'task';
        end if;
        if v_task ? 'when' then
          v_err := portal_private.form_cond_error(v_task -> 'when', v_known || v_id, 0);
          if v_err is not null then
            return v_err;
          end if;
        end if;
        v_task_codes := v_task_codes || (v_task ->> 'code');
      end if;
      v_known := v_known || v_id;
    end loop;
  end loop;

  v_required := case p_kind
    when 'onboard' then array['givenName', 'familyName']
    when 'offboard' then array['subject']
    when 'change' then array['subject']
    when 'purchase' then array['purchase', 'justification']
    else array['unsupported_kind']
  end;
  if not (v_required <@ v_bindings) then
    return 'binding_missing';
  end if;
  if ('forwardingEnabled' = any (v_bindings)) <> ('forwardingDestination' = any (v_bindings))
     or ('forwardingEnabled' = any (v_bindings)) <> ('forwardingEnd' = any (v_bindings)) then
    return 'binding_forwarding';
  end if;

  if p_schema ? 'presets' then
    if jsonb_typeof(p_schema -> 'presets') <> 'array' or jsonb_array_length(p_schema -> 'presets') > 30 then
      return 'presets';
    end if;
    for v_preset in select * from jsonb_array_elements(p_schema -> 'presets') loop
      if jsonb_typeof(v_preset) <> 'object'
         or exists (select 1 from jsonb_object_keys(v_preset) k where k not in ('id', 'label', 'values'))
         or jsonb_typeof(v_preset -> 'id') <> 'string' or (v_preset ->> 'id') !~ '^[a-z][a-z0-9_]{0,39}$'
         or (v_preset ->> 'id') = any (v_preset_ids)
         or jsonb_typeof(v_preset -> 'label') <> 'string'
         or length(btrim(v_preset ->> 'label')) not between 1 and 80
         or jsonb_typeof(v_preset -> 'values') <> 'object'
         or exists (select 1 from jsonb_object_keys(v_preset -> 'values') k where not (k = any (v_known))) then
        return 'presets';
      end if;
      v_preset_ids := v_preset_ids || (v_preset ->> 'id');
    end loop;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- Answer validation
-- ---------------------------------------------------------------------------
create or replace function portal_private.form_value(p_company_id uuid, p_field jsonb, p_value jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_type text := p_field ->> 'type';
  v_binding text := p_field ->> 'binding';
  v_text text;
  v_max integer;
  v_item jsonb;
  v_out jsonb := '[]'::jsonb;
  v_seen text[] := array[]::text[];
  v_id uuid;
  v_qty integer;
  v_key text;
begin
  if v_type in ('text', 'textarea', 'email', 'phone', 'date', 'select') then
    if jsonb_typeof(p_value) <> 'string' then
      return jsonb_build_object('error', 'type');
    end if;
    v_text := btrim(p_value #>> '{}');
  end if;

  if v_type = 'text' then
    v_max := least(coalesce((p_field ->> 'maxLength')::integer, 200), 500);
    if length(v_text) > v_max then
      return jsonb_build_object('error', 'too_long');
    end if;
    if v_text ~ '[\x01-\x1f\x7f]' then
      return jsonb_build_object('error', 'characters');
    end if;
    return jsonb_build_object('value', v_text);

  elsif v_type = 'textarea' then
    v_text := replace(v_text, E'\r\n', E'\n');
    v_max := least(coalesce((p_field ->> 'maxLength')::integer, 2000), 4000);
    if length(v_text) > v_max then
      return jsonb_build_object('error', 'too_long');
    end if;
    if v_text ~ '[\x01-\x08\x0b-\x1f\x7f]' then
      return jsonb_build_object('error', 'characters');
    end if;
    return jsonb_build_object('value', v_text);

  elsif v_type = 'email' then
    v_text := lower(v_text);
    if not portal_private.is_valid_email(v_text) then
      return jsonb_build_object('error', 'email');
    end if;
    return jsonb_build_object('value', v_text);

  elsif v_type = 'phone' then
    if v_text !~ '^\+?[0-9 ()-]{6,24}$' then
      return jsonb_build_object('error', 'phone');
    end if;
    return jsonb_build_object('value', v_text);

  elsif v_type = 'date' then
    if v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      return jsonb_build_object('error', 'date');
    end if;
    begin
      perform v_text::date;
    exception when others then
      return jsonb_build_object('error', 'date');
    end;
    return jsonb_build_object('value', v_text);

  elsif v_type = 'select' then
    if not exists (select 1 from jsonb_array_elements(p_field -> 'options') o where o ->> 'value' = v_text) then
      return jsonb_build_object('error', 'option');
    end if;
    return jsonb_build_object('value', v_text);

  elsif v_type = 'multiselect' then
    if jsonb_typeof(p_value) <> 'array' or jsonb_array_length(p_value) > 60 then
      return jsonb_build_object('error', 'type');
    end if;
    for v_item in select * from jsonb_array_elements(p_value) loop
      if jsonb_typeof(v_item) <> 'string'
         or not exists (select 1 from jsonb_array_elements(p_field -> 'options') o where o -> 'value' = v_item) then
        return jsonb_build_object('error', 'option');
      end if;
      if (v_item #>> '{}') = any (v_seen) then
        return jsonb_build_object('error', 'duplicate');
      end if;
      v_seen := v_seen || (v_item #>> '{}');
    end loop;
    return jsonb_build_object('value', p_value);

  elsif v_type = 'checkbox' then
    if jsonb_typeof(p_value) <> 'boolean' then
      return jsonb_build_object('error', 'type');
    end if;
    return jsonb_build_object('value', p_value);

  elsif v_type = 'number' then
    if jsonb_typeof(p_value) <> 'number' or (p_value #>> '{}') !~ '^-?[0-9]{1,9}$' then
      return jsonb_build_object('error', 'number');
    end if;
    v_qty := (p_value #>> '{}')::integer;
    if v_qty < coalesce((p_field ->> 'min')::integer, 0) or v_qty > coalesce((p_field ->> 'max')::integer, 1000000) then
      return jsonb_build_object('error', 'range');
    end if;
    return jsonb_build_object('value', v_qty);

  elsif v_type = 'products' then
    if jsonb_typeof(p_value) <> 'array' or jsonb_array_length(p_value) > 40 then
      return jsonb_build_object('error', 'type');
    end if;
    v_max := least(coalesce((p_field ->> 'maxQuantity')::integer, 1), 500);
    for v_item in select * from jsonb_array_elements(p_value) loop
      if jsonb_typeof(v_item) <> 'object'
         or (select count(*) from jsonb_object_keys(v_item)) <> 2
         or not (v_item ? 'productId' and v_item ? 'quantity') then
        return jsonb_build_object('error', 'type');
      end if;
      v_id := portal_private.try_uuid(v_item ->> 'productId');
      if v_id is null or jsonb_typeof(v_item -> 'productId') <> 'string' then
        return jsonb_build_object('error', 'product');
      end if;
      if jsonb_typeof(v_item -> 'quantity') <> 'number' or (v_item ->> 'quantity') !~ '^[0-9]{1,3}$' then
        return jsonb_build_object('error', 'quantity');
      end if;
      v_qty := (v_item ->> 'quantity')::integer;
      if v_qty < 1 or v_qty > v_max then
        return jsonb_build_object('error', 'quantity');
      end if;
      if v_id::text = any (v_seen) then
        return jsonb_build_object('error', 'duplicate');
      end if;
      v_seen := v_seen || v_id::text;
      -- Every product reference is checked against this company's catalogue.
      if not exists (
        select 1 from portal.products p
        where p.company_id = p_company_id and p.id = v_id and p.active
          and (p.requestable or coalesce(v_binding, '') in ('licenceReturn', 'purchase'))) then
        return jsonb_build_object('error', 'product');
      end if;
      v_out := v_out || jsonb_build_array(jsonb_build_object('productId', v_id, 'quantity', v_qty));
    end loop;
    return jsonb_build_object('value', v_out);

  elsif v_type = 'employee' then
    if jsonb_typeof(p_value) <> 'object' or (select count(*) from jsonb_object_keys(p_value)) <> 1 then
      return jsonb_build_object('error', 'type');
    end if;
    if p_value ? 'employeeId' then
      v_id := portal_private.try_uuid(p_value ->> 'employeeId');
      if v_id is null or jsonb_typeof(p_value -> 'employeeId') <> 'string' then
        return jsonb_build_object('error', 'employee');
      end if;
      return jsonb_build_object('value', jsonb_build_object('employeeId', v_id));
    elsif p_value ? 'ref' and jsonb_typeof(p_value -> 'ref') = 'string' then
      v_text := btrim(p_value ->> 'ref');
      if length(v_text) not between 1 and 120 or v_text ~ '[\x01-\x1f\x7f]' then
        return jsonb_build_object('error', 'employee');
      end if;
      return jsonb_build_object('value', jsonb_build_object('ref', v_text));
    end if;
    return jsonb_build_object('error', 'type');

  elsif v_type = 'access' then
    if jsonb_typeof(p_value) <> 'array' or jsonb_array_length(p_value) > 40 then
      return jsonb_build_object('error', 'type');
    end if;
    for v_item in select * from jsonb_array_elements(p_value) loop
      if jsonb_typeof(v_item) <> 'object'
         or (select count(*) from jsonb_object_keys(v_item)) <> 3
         or jsonb_typeof(v_item -> 'action') <> 'string'
         or jsonb_typeof(v_item -> 'resourceType') <> 'string'
         or jsonb_typeof(v_item -> 'label') <> 'string' then
        return jsonb_build_object('error', 'type');
      end if;
      if (v_item ->> 'action') not in ('add', 'remove') then
        return jsonb_build_object('error', 'action');
      end if;
      if not exists (select 1 from jsonb_array_elements(p_field -> 'options') o
                     where o ->> 'value' = v_item ->> 'resourceType') then
        return jsonb_build_object('error', 'option');
      end if;
      v_text := btrim(v_item ->> 'label');
      if length(v_text) not between 1 and 160 or v_text ~ '[\x01-\x1f\x7f]' then
        return jsonb_build_object('error', 'label');
      end if;
      -- The same resource cannot be added and removed, or listed twice, in one request.
      v_key := (v_item ->> 'resourceType') || chr(31) || lower(v_text);
      if v_key = any (v_seen) then
        return jsonb_build_object('error', 'incompatible_actions');
      end if;
      v_seen := v_seen || v_key;
      v_out := v_out || jsonb_build_array(jsonb_build_object(
        'action', v_item ->> 'action', 'resourceType', v_item ->> 'resourceType', 'label', v_text));
    end loop;
    return jsonb_build_object('value', v_out);
  end if;
  return jsonb_build_object('error', 'type');
end;
$$;

-- Validates answers against a schema. Returns the cleaned answers (hidden and empty answers
-- removed, strings normalised), the semantic bindings and any field errors.
create or replace function portal_private.form_validate(
  p_company_id uuid, p_kind text, p_schema jsonb, p_answers jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_section jsonb;
  v_field jsonb;
  v_clean jsonb := '{}'::jsonb;
  v_bound jsonb := '{}'::jsonb;
  v_errors jsonb := '[]'::jsonb;
  v_all_ids text[] := array[]::text[];
  v_section_visible boolean;
  v_visible boolean;
  v_required boolean;
  v_value jsonb;
  v_result jsonb;
  v_id text;
  v_key text;
  v_software jsonb;
  v_returns jsonb;
begin
  if p_answers is null or jsonb_typeof(p_answers) <> 'object' then
    return jsonb_build_object('answers', '{}'::jsonb, 'bound', '{}'::jsonb,
      'errors', jsonb_build_array(jsonb_build_object('field', '_form', 'code', 'type')));
  end if;

  for v_section in select * from jsonb_array_elements(p_schema -> 'sections') loop
    v_section_visible := not (v_section ? 'visibleWhen')
      or portal_private.form_cond(v_section -> 'visibleWhen', v_clean);
    for v_field in select * from jsonb_array_elements(v_section -> 'fields') loop
      v_id := v_field ->> 'id';
      v_all_ids := v_all_ids || v_id;
      if (v_field ->> 'type') = 'info' then
        continue;
      end if;
      v_visible := v_section_visible
        and (not (v_field ? 'visibleWhen') or portal_private.form_cond(v_field -> 'visibleWhen', v_clean));
      if not v_visible then
        -- Hidden answers are discarded so a stale hidden selection can never take effect.
        continue;
      end if;
      v_value := p_answers -> v_id;
      v_required := coalesce((v_field ->> 'required')::boolean, false)
        or (v_field ? 'requiredWhen' and portal_private.form_cond(v_field -> 'requiredWhen', v_clean));
      if not portal_private.form_answer_present(v_value) then
        if v_required then
          v_errors := v_errors || jsonb_build_array(jsonb_build_object('field', v_id, 'code', 'required'));
        end if;
        continue;
      end if;
      v_result := portal_private.form_value(p_company_id, v_field, v_value);
      if v_result ? 'error' then
        v_errors := v_errors || jsonb_build_array(jsonb_build_object('field', v_id, 'code', v_result ->> 'error'));
        continue;
      end if;
      v_clean := v_clean || jsonb_build_object(v_id, v_result -> 'value');
      if v_field ? 'binding' then
        v_bound := v_bound || jsonb_build_object(v_field ->> 'binding',
          jsonb_build_object('field', v_id, 'value', v_result -> 'value'));
      end if;
    end loop;
  end loop;

  for v_key in select jsonb_object_keys(p_answers) loop
    if not (v_key = any (v_all_ids)) then
      v_errors := v_errors || jsonb_build_array(jsonb_build_object('field', '_form', 'code', 'unknown_field'));
      exit;
    end if;
  end loop;

  -- Rules that hold whatever the company's template says.
  if coalesce((v_bound #>> '{forwardingEnabled,value}')::boolean, false) then
    if not (v_bound ? 'forwardingDestination') then
      v_errors := v_errors || jsonb_build_array(jsonb_build_object('field', '_form', 'code', 'forwarding_destination_required'));
    end if;
    if not (v_bound ? 'forwardingEnd') then
      v_errors := v_errors || jsonb_build_array(jsonb_build_object('field', '_form', 'code', 'forwarding_end_required'));
    elsif (v_bound #>> '{forwardingEnd,value}')::date < current_date
       or (v_bound #>> '{forwardingEnd,value}')::date > current_date + 366 then
      v_errors := v_errors || jsonb_build_array(jsonb_build_object(
        'field', v_bound #>> '{forwardingEnd,field}', 'code', 'forwarding_end_range'));
    end if;
  end if;
  if coalesce((v_bound #>> '{retentionHold,value}')::boolean, false)
     and coalesce(v_bound #>> '{mailboxRetention,value}', '') like 'delete%' then
    v_errors := v_errors || jsonb_build_array(jsonb_build_object(
      'field', v_bound #>> '{mailboxRetention,field}', 'code', 'retention_conflict'));
  end if;
  v_software := coalesce(v_bound #> '{software,value}', '[]'::jsonb);
  v_returns := coalesce(v_bound #> '{licenceReturn,value}', '[]'::jsonb);
  if exists (
    select 1 from jsonb_array_elements(v_software) s, jsonb_array_elements(v_returns) r
    where s ->> 'productId' = r ->> 'productId') then
    v_errors := v_errors || jsonb_build_array(jsonb_build_object(
      'field', v_bound #>> '{licenceReturn,field}', 'code', 'incompatible_actions'));
  end if;
  if p_kind = 'change'
     and jsonb_array_length(v_software) = 0 and jsonb_array_length(v_returns) = 0
     and jsonb_array_length(coalesce(v_bound #> '{accessLines,value}', '[]'::jsonb)) = 0 then
    v_errors := v_errors || jsonb_build_array(jsonb_build_object('field', '_form', 'code', 'no_changes'));
  end if;

  return jsonb_build_object(
    'answers', v_clean,
    'bound', v_bound,
    'errors', (select coalesce(jsonb_agg(e), '[]'::jsonb) from (
      select e from jsonb_array_elements(v_errors) e limit 40) x));
end;
$$;

-- ---------------------------------------------------------------------------
-- Local time resolution. Instants are stored in UTC with the submitted local time, the
-- IANA zone and the chosen offset. Nonexistent daylight-saving times are rejected and
-- ambiguous ones need an explicit offset.
-- ---------------------------------------------------------------------------
create or replace function portal_private.format_offset(p_offset interval)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when p_offset < interval '0' then '-' else '+' end
    || lpad((abs(extract(epoch from p_offset))::integer / 3600)::text, 2, '0') || ':'
    || lpad(((abs(extract(epoch from p_offset))::integer % 3600) / 60)::text, 2, '0');
$$;

create or replace function portal_private.zone_offset(p_instant timestamptz, p_zone text)
returns text
language sql
stable
set search_path = ''
as $$
  select portal_private.format_offset((p_instant at time zone p_zone) - (p_instant at time zone 'UTC'));
$$;

create or replace function portal_private.resolve_local_time(p_local text, p_zone text, p_offset text)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_naive timestamp;
  v_base timestamptz;
  v_cand timestamptz;
  v_shift interval;
  v_candidates timestamptz[] := array[]::timestamptz[];
  v_offsets text[] := array[]::text[];
  i integer;
begin
  if p_local is null or p_local !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$'
     or not portal_private.is_valid_timezone(p_zone)
     or (p_offset is not null and p_offset !~ '^[+-][0-9]{2}:[0-9]{2}$') then
    return jsonb_build_object('status', 'invalid');
  end if;
  begin
    v_naive := replace(p_local, 'T', ' ')::timestamp;
  exception when others then
    return jsonb_build_object('status', 'invalid');
  end;
  v_base := v_naive at time zone p_zone;
  foreach v_shift in array array['-2 hours', '-1 hour', '-30 minutes', '0 minutes', '30 minutes', '1 hour', '2 hours']::interval[] loop
    v_cand := v_base + v_shift;
    if (v_cand at time zone p_zone) = v_naive and not (v_cand = any (v_candidates)) then
      v_candidates := v_candidates || v_cand;
      v_offsets := v_offsets || portal_private.zone_offset(v_cand, p_zone);
    end if;
  end loop;
  if cardinality(v_candidates) = 0 then
    return jsonb_build_object('status', 'nonexistent');
  end if;
  if cardinality(v_candidates) = 1 then
    if p_offset is not null and p_offset <> v_offsets[1] then
      return jsonb_build_object('status', 'offset_mismatch', 'offsets', to_jsonb(v_offsets));
    end if;
    return jsonb_build_object('status', 'ok', 'instant', v_candidates[1], 'offset', v_offsets[1]);
  end if;
  if p_offset is null then
    return jsonb_build_object('status', 'ambiguous', 'offsets', to_jsonb(v_offsets));
  end if;
  for i in 1 .. cardinality(v_candidates) loop
    if v_offsets[i] = p_offset then
      return jsonb_build_object('status', 'ok', 'instant', v_candidates[i], 'offset', p_offset);
    end if;
  end loop;
  return jsonb_build_object('status', 'offset_mismatch', 'offsets', to_jsonb(v_offsets));
end;
$$;

create or replace function api.time_resolve(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_zone text;
begin
  select coalesce(nullif(p_payload ->> 'timeZone', ''), c.timezone) into v_zone
  from portal.companies c where c.id = v_ctx.company_id;
  return portal_private.resolve_local_time(p_payload ->> 'effectiveLocal', v_zone, nullif(p_payload ->> 'offset', ''))
    || jsonb_build_object('timeZone', v_zone, 'serverTime', now());
end;
$$;

-- ---------------------------------------------------------------------------
-- Form builder and reader API
-- ---------------------------------------------------------------------------
create or replace function api.forms_list(p_ctx jsonb)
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
  v_manage := portal_private.has_perm(v_ctx, 'form.manage');
  if not (v_manage or portal_private.has_perm(v_ctx, 'request.create')
          or portal_private.has_perm(v_ctx, 'request.read.queue')
          or portal_private.has_perm(v_ctx, 'request.read.work')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  return jsonb_build_object(
    'forms', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', f.id, 'kind', f.kind, 'name', f.name, 'publishedVersion', f.published_version,
        'publishedAt', (select fv.published_at from portal.form_versions fv
                        where fv.company_id = f.company_id and fv.form_id = f.id and fv.version = f.published_version),
        'draftVersion', case when v_manage then (
          select fv.version from portal.form_versions fv
          where fv.company_id = f.company_id and fv.form_id = f.id and fv.state = 'draft') end,
        'versions', case when v_manage then (
          select coalesce(jsonb_agg(jsonb_build_object(
            'version', fv.version, 'state', fv.state, 'note', fv.note, 'publishedAt', fv.published_at)
            order by fv.version desc), '[]'::jsonb)
          from portal.form_versions fv where fv.company_id = f.company_id and fv.form_id = f.id) end)
        order by array_position(array['onboard', 'offboard', 'change', 'purchase'], f.kind)), '[]'::jsonb)
      from portal.forms f
      where f.company_id = v_ctx.company_id and (v_manage or f.published_version is not null)),
    'canManage', v_manage,
    'missingKinds', case when v_manage then (
      select coalesce(jsonb_agg(k), '[]'::jsonb)
      from unnest(array['onboard', 'offboard', 'change', 'purchase']) k
      where not exists (select 1 from portal.forms f where f.company_id = v_ctx.company_id and f.kind = k)) end);
end;
$$;

create or replace function api.form_get(p_ctx jsonb, p_form_id uuid, p_version integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_form portal.forms%rowtype;
  v_version portal.form_versions%rowtype;
  v_manage boolean;
  v_stock boolean;
begin
  v_manage := portal_private.has_perm(v_ctx, 'form.manage');
  if not (v_manage or portal_private.has_perm(v_ctx, 'request.create')) then
    perform portal_private.fail(403, 'forbidden');
  end if;
  select * into v_form from portal.forms where company_id = v_ctx.company_id and id = p_form_id;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if p_version is not null and p_version is distinct from v_form.published_version and not v_manage then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_version from portal.form_versions
  where company_id = v_ctx.company_id and form_id = p_form_id
    and version = coalesce(p_version, v_form.published_version);
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  v_stock := portal_private.has_perm(v_ctx, 'stock.read.aggregate');
  return jsonb_build_object(
    'form', jsonb_build_object(
      'id', v_form.id, 'kind', v_form.kind, 'name', v_form.name,
      'version', v_version.version, 'state', v_version.state, 'publishedVersion', v_form.published_version,
      'schema', v_version.schema, 'schemaHash', encode(v_version.schema_hash, 'hex'),
      'note', v_version.note, 'rowVersion', v_version.row_version),
    'timeZone', (select c.timezone from portal.companies c where c.id = v_ctx.company_id),
    'externalForwardingAllowed', (select c.external_forwarding_allowed from portal.companies c where c.id = v_ctx.company_id),
    'canSearchEmployees', portal_private.has_perm(v_ctx, 'employee.directory.read')
      or portal_private.has_perm(v_ctx, 'employee.read.work'),
    'catalogue', case when portal_private.has_perm(v_ctx, 'catalogue.read') then (
      select coalesce(jsonb_agg(jsonb_build_object(
          'id', p.id, 'name', p.name, 'vendor', p.vendor, 'category', p.category, 'model', p.model,
          'requestable', p.requestable)
        || case when v_stock then jsonb_build_object('availability', (
             select jsonb_build_object('status', sv ->> 'status', 'available', sv -> 'available')
             from portal_private.stock_view(v_ctx.company_id, p, false) sv)) else '{}'::jsonb end
        order by p.vendor, p.name), '[]'::jsonb)
      from portal.products p where p.company_id = v_ctx.company_id and p.active) else '[]'::jsonb end);
end;
$$;

-- Create the four standard forms from the reviewed starter blueprints. Each arrives as a
-- draft: nothing is published until someone previews it and publishes with step-up.
create or replace function api.forms_install_blueprints(p_ctx jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_bp portal_private.form_blueprints%rowtype;
  v_form_id uuid;
  v_created integer := 0;
begin
  perform portal_private.require_perm(v_ctx, 'form.manage');
  for v_bp in select * from portal_private.form_blueprints order by kind loop
    if not exists (select 1 from portal.forms f where f.company_id = v_ctx.company_id and f.kind = v_bp.kind) then
      insert into portal.forms (company_id, kind, name, created_by)
      values (v_ctx.company_id, v_bp.kind, v_bp.name, v_ctx.user_id)
      returning id into v_form_id;
      insert into portal.form_versions (company_id, form_id, version, state, schema, schema_hash, note, created_by)
      values (v_ctx.company_id, v_form_id, 1, 'draft', v_bp.schema,
              portal_private.jsonb_digest(v_bp.schema), 'Starter template', v_ctx.user_id);
      v_created := v_created + 1;
    end if;
  end loop;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'form.install_blueprints', 'company', v_ctx.company_id, 'success', jsonb_build_object('count', v_created));
  return jsonb_build_object('created', v_created);
end;
$$;

create or replace function api.form_draft_save(p_ctx jsonb, p_payload jsonb, p_expected_version integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_form_id uuid := portal_private.try_uuid(p_payload ->> 'formId');
  v_schema jsonb := p_payload -> 'schema';
  v_note text := nullif(btrim(coalesce(p_payload ->> 'note', '')), '');
  v_name text := nullif(btrim(coalesce(p_payload ->> 'name', '')), '');
  v_form portal.forms%rowtype;
  v_draft portal.form_versions%rowtype;
  v_err text;
  v_next integer;
begin
  perform portal_private.require_perm(v_ctx, 'form.manage');
  select * into v_form from portal.forms where company_id = v_ctx.company_id and id = v_form_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if length(coalesce(v_schema::text, '')) > 200000 then
    perform portal_private.fail(422, 'validation', 'schema_too_large');
  end if;
  v_err := portal_private.form_schema_error(v_form.kind, v_schema);
  if v_err is not null then
    perform portal_private.fail(422, 'validation', v_err);
  end if;
  if v_note is not null and (length(v_note) > 200 or v_note ~ '[\x01-\x1f\x7f]') then
    perform portal_private.fail(422, 'validation', 'note');
  end if;
  if v_name is not null then
    if length(v_name) not between 2 and 120 or v_name ~ '[\x01-\x1f\x7f]' then
      perform portal_private.fail(422, 'validation', 'name');
    end if;
    update portal.forms set name = v_name where company_id = v_ctx.company_id and id = v_form_id;
  end if;

  select * into v_draft from portal.form_versions
  where company_id = v_ctx.company_id and form_id = v_form_id and state = 'draft' for update;
  if found then
    if p_expected_version is null or v_draft.row_version <> p_expected_version then
      perform portal_private.fail(409, 'stale');
    end if;
    update portal.form_versions set
      schema = v_schema, schema_hash = portal_private.jsonb_digest(v_schema), note = v_note
    where company_id = v_ctx.company_id and form_id = v_form_id and version = v_draft.version
    returning * into v_draft;
  else
    select coalesce(max(fv.version), 0) + 1 into v_next
    from portal.form_versions fv where fv.company_id = v_ctx.company_id and fv.form_id = v_form_id;
    insert into portal.form_versions (company_id, form_id, version, state, schema, schema_hash, note, created_by)
    values (v_ctx.company_id, v_form_id, v_next, 'draft', v_schema,
            portal_private.jsonb_digest(v_schema), v_note, v_ctx.user_id)
    returning * into v_draft;
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'form.draft_save', 'form', v_form_id, 'success', jsonb_build_object('version', v_draft.version));
  return jsonb_build_object('formId', v_form_id, 'version', v_draft.version, 'state', 'draft',
    'rowVersion', v_draft.row_version);
end;
$$;

-- Publishing freezes the draft as the next immutable version. Rolling back is publishing a
-- new version copied from an earlier one, so history is never rewritten.
create or replace function api.form_publish(p_ctx jsonb, p_key text, p_payload jsonb, p_proof text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_existing jsonb;
  v_form_id uuid := portal_private.try_uuid(p_payload ->> 'formId');
  v_version integer := portal_private.int_field(p_payload, 'version', 100000);
  v_form portal.forms%rowtype;
  v_draft portal.form_versions%rowtype;
  v_err text;
  v_preset jsonb;
  v_result jsonb;
begin
  perform portal_private.require_perm(v_ctx, 'form.manage');
  v_existing := portal_private.idem_begin(v_ctx, 'form.publish', p_key, p_payload);
  if v_existing is not null then
    return v_existing;
  end if;
  select * into v_form from portal.forms where company_id = v_ctx.company_id and id = v_form_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_draft from portal.form_versions
  where company_id = v_ctx.company_id and form_id = v_form_id and version = v_version for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if v_draft.state <> 'draft' then
    perform portal_private.fail(409, 'conflict', 'state_changed');
  end if;
  v_err := portal_private.form_schema_error(v_form.kind, v_draft.schema);
  if v_err is not null then
    perform portal_private.fail(422, 'validation', v_err);
  end if;
  -- Preset values are checked against this company's catalogue at publication.
  for v_preset in select * from jsonb_array_elements(coalesce(v_draft.schema -> 'presets', '[]'::jsonb)) loop
    if jsonb_array_length((portal_private.form_validate(v_ctx.company_id, v_form.kind, v_draft.schema,
         v_preset -> 'values') -> 'errors')) > 0
       and exists (
         select 1 from jsonb_array_elements(portal_private.form_validate(
           v_ctx.company_id, v_form.kind, v_draft.schema, v_preset -> 'values') -> 'errors') e
         where e ->> 'code' not in ('required', 'no_changes', 'forwarding_destination_required', 'forwarding_end_required')) then
      perform portal_private.fail(422, 'validation', 'preset_values');
    end if;
  end loop;
  perform portal_private.consume_proof(v_ctx, p_proof, 'form.publish', v_form_id, v_version,
    portal_private.jsonb_digest(jsonb_build_object('schemaHash', encode(v_draft.schema_hash, 'hex'))));

  update portal.form_versions set state = 'retired'
  where company_id = v_ctx.company_id and form_id = v_form_id and state = 'published';
  update portal.form_versions set state = 'published', published_by = v_ctx.user_id, published_at = now()
  where company_id = v_ctx.company_id and form_id = v_form_id and version = v_version;
  update portal.forms set published_version = v_version
  where company_id = v_ctx.company_id and id = v_form_id;

  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'form.publish', 'form', v_form_id, 'success', jsonb_build_object('version', v_version, 'kind', v_form.kind));
  v_result := jsonb_build_object('formId', v_form_id, 'publishedVersion', v_version);
  return portal_private.idem_finish(v_ctx, 'form.publish', p_key, v_result);
end;
$$;

create or replace function api.form_rollback_draft(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_form_id uuid := portal_private.try_uuid(p_payload ->> 'formId');
  v_from integer := portal_private.int_field(p_payload, 'fromVersion', 100000);
  v_source portal.form_versions%rowtype;
  v_next integer;
begin
  perform portal_private.require_perm(v_ctx, 'form.manage');
  perform 1 from portal.forms where company_id = v_ctx.company_id and id = v_form_id for update;
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  select * into v_source from portal.form_versions
  where company_id = v_ctx.company_id and form_id = v_form_id and version = v_from and state <> 'draft';
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  if exists (select 1 from portal.form_versions fv
             where fv.company_id = v_ctx.company_id and fv.form_id = v_form_id and fv.state = 'draft') then
    perform portal_private.fail(409, 'conflict', 'draft_exists');
  end if;
  select coalesce(max(fv.version), 0) + 1 into v_next
  from portal.form_versions fv where fv.company_id = v_ctx.company_id and fv.form_id = v_form_id;
  insert into portal.form_versions (company_id, form_id, version, state, schema, schema_hash, note, created_by)
  values (v_ctx.company_id, v_form_id, v_next, 'draft', v_source.schema, v_source.schema_hash,
          'Copy of version ' || v_from::text, v_ctx.user_id);
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'form.rollback_draft', 'form', v_form_id, 'success', jsonb_build_object('version', v_next));
  return jsonb_build_object('formId', v_form_id, 'version', v_next, 'state', 'draft');
end;
$$;

create or replace function api.form_draft_discard(p_ctx jsonb, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx portal_private.ctx_t := portal_private.company_ctx(p_ctx);
  v_form_id uuid := portal_private.try_uuid(p_payload ->> 'formId');
begin
  perform portal_private.require_perm(v_ctx, 'form.manage');
  delete from portal.form_versions
  where company_id = v_ctx.company_id and form_id = v_form_id and state = 'draft';
  if not found then
    perform portal_private.fail(404, 'not_found');
  end if;
  perform portal_private.audit_write(v_ctx.company_id, v_ctx.user_id, portal_private.actor_kind(v_ctx),
    'form.draft_discard', 'form', v_form_id, 'success', '{}'::jsonb);
  return jsonb_build_object('formId', v_form_id, 'discarded', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Starter blueprints. Company 101 gets its forms by cloning these: configuration, not schema.
-- ---------------------------------------------------------------------------
insert into portal_private.form_blueprints (kind, name, schema) values
('onboard', 'New starter', $json${
  "schemaVersion": 1,
  "title": "New starter",
  "intro": "Tell us who is starting and what they need. IC Technology actions the request after it is approved.",
  "sections": [
    {"id": "person", "title": "Employee details", "help": "Who is joining and what they will do. This shapes their account.", "fields": [
      {"id": "firstName", "type": "text", "label": "First name", "required": true, "maxLength": 80, "binding": "givenName"},
      {"id": "lastName", "type": "text", "label": "Last name", "required": true, "maxLength": 80, "binding": "familyName"},
      {"id": "preferredName", "type": "text", "label": "Preferred name", "help": "Shown in the directory and email display name if different from the first name.", "maxLength": 80},
      {"id": "jobTitle", "type": "text", "label": "Job title", "required": true, "maxLength": 120, "binding": "jobTitle"},
      {"id": "department", "type": "text", "label": "Department", "maxLength": 120, "binding": "department"},
      {"id": "location", "type": "text", "label": "Office or site", "maxLength": 120},
      {"id": "employmentType", "type": "select", "label": "Employment type", "options": [
        {"value": "full_time", "label": "Full time"},
        {"value": "part_time", "label": "Part time"},
        {"value": "casual", "label": "Casual"},
        {"value": "contractor", "label": "Contractor"},
        {"value": "temporary", "label": "Temporary"}]},
      {"id": "accountSetup", "type": "info", "label": "IC Technology creates the account and mailbox and confirms sign-in details with the manager by phone.", "task": {"code": "account.create", "label": "Create account and mailbox", "always": true}}
    ]},
    {"id": "contact", "title": "Contact details", "help": "How to reach the new starter. Skip anything you do not have yet.", "fields": [
      {"id": "requestedEmail", "type": "email", "label": "Requested work email", "help": "Leave blank to use the company standard.", "binding": "workEmail"},
      {"id": "mobile", "type": "phone", "label": "Mobile number", "help": "Only if it is needed for a work phone or the directory."},
      {"id": "officePhone", "type": "phone", "label": "Office phone or extension", "help": "Only if a desk number is needed."}
    ]},
    {"id": "reporting", "title": "Manager and business", "help": "Helpful context for approvals and routing. Skip any field you do not have.", "fields": [
      {"id": "manager", "type": "text", "label": "Reporting manager", "maxLength": 120, "binding": "manager"},
      {"id": "managerEmail", "type": "email", "label": "Reporting manager's email"},
      {"id": "businessUnit", "type": "text", "label": "Business unit", "maxLength": 120}
    ]},
    {"id": "collaboration", "title": "Email and collaboration", "fields": [
      {"id": "distributionLists", "type": "textarea", "label": "Distribution lists", "help": "One per line.", "maxLength": 1000, "task": {"code": "mail.distribution_lists", "label": "Add to distribution lists"}},
      {"id": "teams", "type": "textarea", "label": "Microsoft Teams", "help": "One per line.", "maxLength": 1000, "task": {"code": "teams.membership", "label": "Add to Teams"}},
      {"id": "sharepoint", "type": "textarea", "label": "SharePoint sites and folders", "maxLength": 1000, "task": {"code": "sharepoint.grant", "label": "Grant SharePoint access"}},
      {"id": "sharedMailboxes", "type": "textarea", "label": "Shared mailboxes", "maxLength": 1000, "task": {"code": "mail.shared_mailboxes", "label": "Grant shared mailbox access"}}
    ]},
    {"id": "network", "title": "Network and software", "fields": [
      {"id": "vpn", "type": "checkbox", "label": "VPN access required", "task": {"code": "network.vpn", "label": "Set up VPN access"}},
      {"id": "software", "type": "products", "label": "Apps and editions", "help": "A seat is held for each licensed product when the request is approved. If no seat is free, raise a licence purchase request.", "binding": "software", "maxQuantity": 1},
      {"id": "otherAccess", "type": "textarea", "label": "Other access", "maxLength": 1000, "task": {"code": "other.arrange", "label": "Arrange other access"}}
    ]},
    {"id": "equipment", "title": "Equipment", "fields": [
      {"id": "computer", "type": "select", "label": "Computer", "options": [
        {"value": "none", "label": "Not required"},
        {"value": "laptop", "label": "New laptop"},
        {"value": "desktop", "label": "New desktop"},
        {"value": "existing", "label": "Reuse an existing computer"}],
       "task": {"code": "equipment.computer", "label": "Prepare computer", "when": {"field": "computer", "in": ["laptop", "desktop", "existing"]}}},
      {"id": "peripherals", "type": "multiselect", "label": "Peripherals", "options": [
        {"value": "monitor", "label": "Monitor"},
        {"value": "dock", "label": "Docking station"},
        {"value": "keyboard_mouse", "label": "Keyboard and mouse"},
        {"value": "headset", "label": "Headset"},
        {"value": "desk_phone", "label": "Desk phone"}],
       "task": {"code": "equipment.peripherals", "label": "Supply", "perOption": true}},
      {"id": "printers", "type": "textarea", "label": "Printers", "maxLength": 500, "task": {"code": "equipment.printers", "label": "Set up printers"}},
      {"id": "extraHardware", "type": "textarea", "label": "Other hardware", "maxLength": 500, "task": {"code": "equipment.other", "label": "Supply other hardware"}},
      {"id": "deliveryAddress", "type": "textarea", "label": "Delivery address for equipment", "help": "A work address where possible. Leave blank to deliver to the office.", "maxLength": 300},
      {"id": "requiredBy", "type": "date", "label": "Equipment required by"}
    ]},
    {"id": "notes", "title": "Anything else", "fields": [
      {"id": "notes", "type": "textarea", "label": "Notes for IC Technology", "help": "Never include sign-in credentials here.", "maxLength": 2000}
    ]}
  ]
}$json$::jsonb),
('offboard', 'Leaver', $json${
  "schemaVersion": 1,
  "title": "Leaver",
  "intro": "Submitting this form records the request. It does not disconnect anyone. For an urgent cutoff also phone IC Technology.",
  "sections": [
    {"id": "leaver", "title": "Who is leaving", "fields": [
      {"id": "employee", "type": "employee", "label": "Employee reference or work email", "help": "Enter the exact employee number or work email address.", "required": true, "binding": "subject"},
      {"id": "lastWorkingDay", "type": "date", "label": "Last working day", "required": true, "binding": "lastWorkingDay"}
    ]},
    {"id": "account", "title": "Account and sessions", "fields": [
      {"id": "blockSignIn", "type": "info", "label": "At the cutoff IC Technology blocks sign-in to the account.", "task": {"code": "account.block_sign_in", "label": "Block sign-in to the account", "always": true, "timing": "at_effective"}},
      {"id": "revokeSessions", "type": "info", "label": "Active sessions and remembered devices are signed out.", "task": {"code": "account.revoke_sessions", "label": "Revoke active sessions", "always": true, "timing": "at_effective"}}
    ]},
    {"id": "access", "title": "Access removal", "fields": [
      {"id": "revokeAll", "type": "checkbox", "label": "Revoke all access", "help": "Removes every access type in your company's checklist. Mailbox, handover and equipment decisions below still apply.", "binding": "revokeAll"},
      {"id": "networkVpn", "type": "checkbox", "label": "Network and VPN", "group": "removal", "visibleWhen": {"field": "revokeAll", "notEquals": true}, "task": {"code": "network.vpn", "label": "Remove network and VPN access", "timing": "at_effective"}},
      {"id": "groups", "type": "checkbox", "label": "Security and distribution groups", "group": "removal", "visibleWhen": {"field": "revokeAll", "notEquals": true}, "task": {"code": "groups.remove", "label": "Remove from security and distribution groups", "timing": "at_effective"}},
      {"id": "teams", "type": "checkbox", "label": "Microsoft Teams", "group": "removal", "visibleWhen": {"field": "revokeAll", "notEquals": true}, "task": {"code": "teams.remove", "label": "Remove from Teams", "timing": "at_effective"}},
      {"id": "sharepoint", "type": "checkbox", "label": "SharePoint sites", "group": "removal", "visibleWhen": {"field": "revokeAll", "notEquals": true}, "task": {"code": "sharepoint.remove", "label": "Remove SharePoint access", "timing": "at_effective"}},
      {"id": "printers", "type": "checkbox", "label": "Printers", "group": "removal", "visibleWhen": {"field": "revokeAll", "notEquals": true}, "task": {"code": "printers.remove", "label": "Remove printer access"}},
      {"id": "apps", "type": "products", "label": "Apps and licences to remove", "group": "removal", "visibleWhen": {"field": "revokeAll", "notEquals": true}, "binding": "licenceReturn", "maxQuantity": 1},
      {"id": "otherAccessToRevoke", "type": "textarea", "label": "Other access to revoke", "help": "Anything outside the list above, such as a vendor portal or building system.", "maxLength": 1000, "task": {"code": "other.revoke", "label": "Revoke other access", "timing": "at_effective"}}
    ]},
    {"id": "mailbox", "title": "Mailbox and files", "fields": [
      {"id": "oneDriveHandover", "type": "text", "label": "Who should receive the OneDrive files", "maxLength": 160, "task": {"code": "files.onedrive_handover", "label": "Hand over OneDrive files", "kind": "handover"}},
      {"id": "mailboxRetention", "type": "select", "label": "Mailbox", "required": true, "binding": "mailboxRetention", "options": [
        {"value": "convert_shared", "label": "Convert to a shared mailbox"},
        {"value": "retain_30_days", "label": "Keep for 30 days, then review"},
        {"value": "retain_hold", "label": "Retain under a legal or HR hold"},
        {"value": "delete_after_handover", "label": "Delete after handover"}],
       "task": {"code": "mailbox.retention", "label": "Apply the mailbox decision"}},
      {"id": "retentionHold", "type": "checkbox", "label": "A legal or HR retention hold applies", "binding": "retentionHold"},
      {"id": "forwardingEnabled", "type": "checkbox", "label": "Forward new email", "help": "Forwarding outside your company is blocked unless an approved policy allows it.", "binding": "forwardingEnabled"},
      {"id": "forwardingDestination", "type": "email", "label": "Forward to", "binding": "forwardingDestination", "visibleWhen": {"field": "forwardingEnabled", "equals": true}, "requiredWhen": {"field": "forwardingEnabled", "equals": true}, "task": {"code": "mailbox.forwarding", "label": "Configure approved forwarding with its end date"}},
      {"id": "forwardingEnd", "type": "date", "label": "Forwarding end date", "binding": "forwardingEnd", "visibleWhen": {"field": "forwardingEnabled", "equals": true}, "requiredWhen": {"field": "forwardingEnabled", "equals": true}}
    ]},
    {"id": "licences", "title": "Licences and equipment", "fields": [
      {"id": "licenceReview", "type": "info", "label": "Disabling an account does not release its licences. Each release is confirmed with the vendor before a seat is counted as free.", "task": {"code": "review.licences_held", "label": "Review licences held and confirm each release", "always": true}},
      {"id": "equipmentToReturn", "type": "textarea", "label": "Equipment to return", "help": "For example laptop, phone, access card, keys.", "maxLength": 500},
      {"id": "equipmentOwner", "type": "text", "label": "Who will collect equipment", "maxLength": 160, "task": {"code": "equipment.return", "label": "Confirm equipment returned"}}
    ]},
    {"id": "notes", "title": "Anything else", "fields": [
      {"id": "notes", "type": "textarea", "label": "Notes for IC Technology", "help": "Never include sign-in credentials here.", "maxLength": 2000}
    ]}
  ]
}$json$::jsonb),
('change', 'Access change', $json${
  "schemaVersion": 1,
  "title": "Access change",
  "intro": "Add or remove access for a current employee. Each line is actioned after approval.",
  "sections": [
    {"id": "who", "title": "Employee", "fields": [
      {"id": "employee", "type": "employee", "label": "Employee reference or work email", "help": "Enter the exact employee number or work email address.", "required": true, "binding": "subject"}
    ]},
    {"id": "changes", "title": "Changes", "fields": [
      {"id": "accessLines", "type": "access", "label": "Access to add or remove", "binding": "accessLines", "options": [
        {"value": "shared_mailbox", "label": "Shared mailbox"},
        {"value": "distribution_list", "label": "Distribution list"},
        {"value": "teams", "label": "Teams"},
        {"value": "sharepoint", "label": "SharePoint site or folder"},
        {"value": "security_group", "label": "Security group"},
        {"value": "vpn", "label": "VPN"},
        {"value": "printer", "label": "Printer"},
        {"value": "application", "label": "Application"},
        {"value": "other", "label": "Other"}]},
      {"id": "addSoftware", "type": "products", "label": "Software licences to add", "binding": "software", "maxQuantity": 1},
      {"id": "removeSoftware", "type": "products", "label": "Software licences to remove", "binding": "licenceReturn", "maxQuantity": 1},
      {"id": "scope", "type": "text", "label": "Scope", "help": "For example read only, contribute or full access.", "maxLength": 200}
    ]},
    {"id": "why", "title": "Reason and ownership", "fields": [
      {"id": "justification", "type": "textarea", "label": "Business justification", "required": true, "maxLength": 1000, "binding": "justification"},
      {"id": "endDate", "type": "date", "label": "End date", "help": "Leave blank for ongoing access."},
      {"id": "accessOwner", "type": "text", "label": "Access owner", "help": "The person responsible for this resource.", "maxLength": 160}
    ]}
  ]
}$json$::jsonb),
('purchase', 'Licence purchase', $json${
  "schemaVersion": 1,
  "title": "Licence purchase",
  "intro": "An approved purchase does not add seats. Seats are added only after supply is verified.",
  "sections": [
    {"id": "what", "title": "What to buy", "fields": [
      {"id": "items", "type": "products", "label": "Products and quantities", "required": true, "binding": "purchase", "maxQuantity": 500},
      {"id": "justification", "type": "textarea", "label": "Justification", "required": true, "maxLength": 1000, "binding": "justification"},
      {"id": "linkedRequest", "type": "text", "label": "Linked request reference", "help": "For example the request that is waiting for a seat.", "maxLength": 20}
    ]},
    {"id": "budget", "title": "Budget", "fields": [
      {"id": "cost", "type": "number", "label": "Estimated total cost in whole dollars, if known", "min": 0, "max": 1000000},
      {"id": "currency", "type": "select", "label": "Currency", "options": [
        {"value": "aud", "label": "AUD"}, {"value": "nzd", "label": "NZD"}, {"value": "usd", "label": "USD"}]},
      {"id": "costCentre", "type": "text", "label": "Cost centre", "maxLength": 80},
      {"id": "budgetApprover", "type": "text", "label": "Budget approver", "maxLength": 120}
    ]}
  ]
}$json$::jsonb);

do $$
declare
  v_bp portal_private.form_blueprints%rowtype;
  v_err text;
begin
  for v_bp in select * from portal_private.form_blueprints loop
    v_err := portal_private.form_schema_error(v_bp.kind, v_bp.schema);
    if v_err is not null then
      raise exception 'blueprint % is not a valid form schema: %', v_bp.kind, v_err;
    end if;
  end loop;
end;
$$;

call portal_private.apply_function_security();
