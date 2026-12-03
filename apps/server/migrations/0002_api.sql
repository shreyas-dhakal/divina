-- Preserve the optional Markdown field separately from the enforcement default.
alter table promise_revisions add column enforce_specified boolean not null default true;

create table idempotency_keys (
  org_id        uuid not null references orgs(id),
  project_id    uuid not null references projects(id),
  token_id      uuid not null references api_tokens(id),
  key           text not null,
  request_hash  bytea not null,
  response      jsonb,
  primary key (project_id, token_id, key)
);

alter table idempotency_keys enable row level security;
alter table idempotency_keys force row level security;
create policy tenant_isolation on idempotency_keys
  using (org_id = current_org()) with check (org_id = current_org());
