-- IC Technology client portal: the whole database.
--
-- Client companies are identified by their email domains. Anyone whose address is on one of
-- a company's domains can sign in with an emailed code and raise requests for that company.
-- IC Technology staff (addresses on the staff domains in the server configuration) manage
-- companies, domains and licence counts. Each request is emailed to the helpdesk.
--
-- The browser never reaches the database. The API (netlify/gateway) connects as the login
-- role portal_app, which can use the tables below and nothing else.

create schema portal;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'portal_app') then
    create role portal_app nologin noinherit;
  end if;
end;
$$;

grant usage on schema portal to portal_app;

-- Nothing is served through the Supabase REST API.
revoke all on schema public from anon, authenticated;

create table portal.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  created_at timestamptz not null default now()
);
create unique index companies_name_key on portal.companies (lower(name));

-- One domain belongs to one company. Stored lower case, without a leading @.
create table portal.company_domains (
  domain text primary key check (domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' and char_length(domain) <= 190),
  company_id uuid not null references portal.companies (id) on delete cascade,
  created_at timestamptz not null default now()
);
create index company_domains_company on portal.company_domains (company_id);

-- A company's licence pool for one product. `used` moves when requests are submitted;
-- IC Technology staff can set both numbers at any time.
create table portal.licences (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references portal.companies (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  total integer not null default 0 check (total between 0 and 1000000),
  used integer not null default 0 check (used between 0 and 1000000),
  updated_at timestamptz not null default now()
);
create unique index licences_company_name_key on portal.licences (company_id, lower(name));

-- Every change to a licence count, by a request or by a person editing it.
create table portal.licence_events (
  id bigint generated always as identity primary key,
  licence_id uuid references portal.licences (id) on delete set null,
  company_id uuid not null references portal.companies (id) on delete cascade,
  licence_name text not null,
  request_id uuid,
  actor text not null,
  total_before integer,
  total_after integer,
  used_before integer,
  used_after integer,
  note text,
  at timestamptz not null default now()
);
create index licence_events_company on portal.licence_events (company_id, at desc);

create table portal.requests (
  id uuid primary key default gen_random_uuid(),
  number bigint generated always as identity unique,
  company_id uuid not null references portal.companies (id) on delete restrict,
  kind text not null check (kind in ('onboard', 'offboard', 'change', 'purchase')),
  subject text not null check (char_length(subject) between 1 and 200),
  answers jsonb not null check (jsonb_typeof(answers) = 'object'),
  -- The seat changes this request made: [{licenceId, name, change, usedAfter, totalAfter}]
  licence_changes jsonb not null default '[]'::jsonb,
  -- Licence names as they were when the request was raised: {licenceId: name}
  licence_names jsonb not null default '{}'::jsonb,
  requested_by text not null,
  created_at timestamptz not null default now(),
  email_status text not null default 'pending' check (email_status in ('pending', 'sent', 'failed')),
  email_attempts integer not null default 0,
  email_sent_at timestamptz,
  email_error text
);
create index requests_company on portal.requests (company_id, created_at desc);

-- Emailed sign-in codes. Only a keyed hash of each code is kept.
create table portal.sign_in_codes (
  id bigint generated always as identity primary key,
  email text not null,
  code_hash bytea not null,
  client_hash bytea not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts integer not null default 0,
  used_at timestamptz
);
create index sign_in_codes_email on portal.sign_in_codes (email, created_at desc);
create index sign_in_codes_client on portal.sign_in_codes (client_hash, created_at desc);

-- Signed-in browsers. The cookie holds a random handle; only its SHA-256 digest is kept.
create table portal.sessions (
  handle_digest bytea primary key,
  email text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sessions_email on portal.sessions (email);

grant select, insert, update, delete on all tables in schema portal to portal_app;
grant usage, select on all sequences in schema portal to portal_app;
