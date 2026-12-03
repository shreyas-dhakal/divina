-- Sync bases are reusable across tokens in a project. The leading space in the
-- key distinguishes internal base snapshots from client idempotency keys.
create index idempotency_keys_sync_base_lookup
  on idempotency_keys (project_id, key) where key like ' sync-base:%';
