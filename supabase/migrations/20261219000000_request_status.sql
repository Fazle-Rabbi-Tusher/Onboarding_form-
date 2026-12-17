-- Whether ICTechnology has finished a request. Engineers mark it done (or reopen it) in the
-- portal; the company's people see the status but cannot change it.

alter table portal.requests
  add column status text not null default 'open' check (status in ('open', 'done')),
  add column completed_at timestamptz,
  add column completed_by text,
  add constraint requests_completion check ((status = 'done') = (completed_at is not null) and (completed_at is null) = (completed_by is null));

create index requests_status on portal.requests (status, created_at desc);
