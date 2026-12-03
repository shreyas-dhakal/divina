-- Token management (web Settings > Tokens): record which token created or revoked a token.
-- The api_tokens table already has org_id and the tenant_isolation policy from 0001.
alter table api_tokens
  add column created_by_token uuid references api_tokens(id),
  add column revoked_by_token uuid references api_tokens(id);
