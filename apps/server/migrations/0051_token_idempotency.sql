-- Idempotency for POST /v1/orgs/{org}/tokens. The secret is shown once, so a replay of the
-- same key never returns it again; it answers 409 instead.
create table token_idempotency (
  org_id            uuid not null references orgs(id),
  token_id          uuid not null references api_tokens(id),
  key               text not null,
  request_hash      bytea not null,
  created_token_id  uuid not null references api_tokens(id),
  primary key (token_id, key)
);

alter table token_idempotency enable row level security;
alter table token_idempotency force row level security;
create policy tenant_isolation on token_idempotency
  using (org_id = current_org()) with check (org_id = current_org());
