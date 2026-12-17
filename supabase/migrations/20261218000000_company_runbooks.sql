-- How ICTechnology looks after each company, kept by staff and never shown to client people:
--   * setup notes and the Microsoft 365 tenant used to look people up (through CIPP);
--   * which backup products the company uses, what they cover and for whom;
--   * staff notes on individual people, including which backups cover them;
--   * the company's onboarding and offboarding steps;
-- and, for each request, its own copy of those steps to tick off and the person's Microsoft 365
-- details as last looked up.

alter table portal.companies
  add column setup_notes text not null default '' check (char_length(setup_notes) <= 8000),
  -- Tenant ID or a domain of the tenant; when empty, the company's first email domain is used.
  add column m365_tenant text check (m365_tenant is null or m365_tenant ~ '^[a-z0-9.-]{3,190}$');

-- Backup products ICTechnology works with, such as Acronis Cyber Protect. Staff add more.
create table portal.backup_products (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  created_at timestamptz not null default now()
);
create unique index backup_products_name_key on portal.backup_products (lower(name));
insert into portal.backup_products (name) values ('Acronis Cyber Protect');

-- A product a company uses. `covers` lists what it backs up; `all_users` says whether every
-- person is covered (otherwise only the people marked in person_backups).
create table portal.company_backups (
  company_id uuid not null references portal.companies (id) on delete cascade,
  product_id uuid not null references portal.backup_products (id) on delete restrict,
  covers text[] not null default '{}' check (covers <@ array['mailbox', 'onedrive', 'sharepoint', 'teams', 'endpoint']::text[]),
  all_users boolean not null default true,
  notes text not null default '' check (char_length(notes) <= 2000),
  updated_at timestamptz not null default now(),
  primary key (company_id, product_id)
);

-- Staff notes on one person at a company, by work email.
create table portal.people (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references portal.companies (id) on delete cascade,
  email text not null check (char_length(email) between 3 and 254 and email = lower(email)),
  notes text not null default '' check (char_length(notes) <= 4000),
  updated_by text not null,
  updated_at timestamptz not null default now()
);
create unique index people_company_email_key on portal.people (company_id, email);

-- Which of the company's backup products cover this person (when it does not cover everyone).
create table portal.person_backups (
  person_id uuid not null references portal.people (id) on delete cascade,
  product_id uuid not null references portal.backup_products (id) on delete cascade,
  primary key (person_id, product_id)
);

-- A company's own steps for one kind of request; with none, the portal's default steps apply.
create table portal.checklists (
  company_id uuid not null references portal.companies (id) on delete cascade,
  kind text not null check (kind in ('onboard', 'offboard')),
  steps jsonb not null check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) between 1 and 60),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (company_id, kind)
);

-- Each request's own copy of the steps, made when it is raised.
create table portal.request_steps (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references portal.requests (id) on delete cascade,
  position integer not null,
  text text not null check (char_length(text) between 1 and 500),
  done_at timestamptz,
  done_by text,
  unique (request_id, position)
);

-- The person's Microsoft 365 details for a request, as last looked up.
create table portal.request_lookups (
  request_id uuid primary key references portal.requests (id) on delete cascade,
  source text not null check (source in ('cipp', 'sample')),
  taken_at timestamptz not null default now(),
  taken_by text not null,
  data jsonb,
  error text
);

grant select, insert, update, delete on portal.backup_products, portal.company_backups, portal.people, portal.person_backups,
  portal.checklists, portal.request_steps, portal.request_lookups to portal_app;
