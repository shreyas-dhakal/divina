-- M1 already created the account, finding and match tables with forced RLS.
alter table projects add column impact_exposure text not null default 'link-only'
  check (impact_exposure in ('link-only', 'counts'));

alter table findings
  add column repo text,
  add column ref text,
  add column verdict text,
  add column severity text not null default 'info' check (severity in ('ok', 'info', 'review', 'block'));

create index findings_project_page on findings (org_id, project_id, created_at desc, id desc);
create index finding_matches_org_promise on finding_matches (org_id, promise_id, finding_id);

create table check_idempotency_keys (
  org_id uuid not null references orgs(id),
  token_id uuid not null references api_tokens(id),
  operation text not null,
  key text not null,
  request_hash bytea not null,
  response jsonb,
  primary key (org_id, token_id, operation, key)
);

alter table check_idempotency_keys enable row level security;
alter table check_idempotency_keys force row level security;
create policy tenant_isolation on check_idempotency_keys
  using (org_id = current_org()) with check (org_id = current_org());
