-- Run as the migration owner after the versioned migrations. Remove the
-- blanket privileges installed by the old entrypoint, including future grants.
alter default privileges in schema public revoke all on tables from divina_app;
alter default privileges in schema public revoke all on sequences from divina_app;
revoke all on all tables in schema public from divina_app;
revoke all on all sequences in schema public from divina_app;
grant usage on schema public to divina_app;

-- Machine and human authentication use these columns behind tenant RLS.
grant select (id, org_id, token_hash, scopes, project_ids, revoked_at, expires_at, created_by)
  on api_tokens to divina_app;
-- Token Settings lists safe metadata, issues new hashes and records revocation.
-- Existing hashes and scopes are immutable to the runtime.
grant select (name, kind, prefix, created_at, last_used_at) on api_tokens to divina_app;
grant insert (id, org_id, name, kind, prefix, token_hash, scopes, project_ids, expires_at, created_by_token)
  on api_tokens to divina_app;
grant update (revoked_at, revoked_by_token, last_used_at) on api_tokens to divina_app;
grant select (org_id, token_id, key, request_hash) on token_idempotency to divina_app;
grant insert (org_id, token_id, key, request_hash, created_token_id) on token_idempotency to divina_app;
grant select (org_id, user_id, secret_hash, revoked_at, expires_at, id, created_at, rotated_at, source, issuer_token_id)
  on approval_sessions to divina_app;
-- Sessions are minted by issue_token_session (owner-run, re-checks the token). The runtime may
-- only rotate a secret and record revocation; it cannot create identities or extend a session.
grant update (secret_hash, revoked_at, rotated_at) on approval_sessions to divina_app;
grant execute on function public.issue_token_session(uuid, uuid, bytea, int) to divina_app;
grant select (org_id, user_id, role) on memberships to divina_app;
grant select (id, slug) on orgs to divina_app;
grant select (id, org_id, slug, repo_url, impact_exposure, impact_count_floor, promise_limit) on projects to divina_app;
grant select (org_id, id) on groups to divina_app;
grant select (org_id, group_id, user_id) on group_members to divina_app;
grant select (org_id, owner, group_id) on owner_routes to divina_app;

-- Promises, sync and imports.
grant select on promises, promise_revisions, promise_anchors, idempotency_keys,
  sync_baselines, sync_baseline_entries, sync_baseline_members, source_documents, imports, import_candidates, import_unconverted to divina_app;
grant select (org_id, promise_id, rev, source_document_id, locator) on promise_sources to divina_app;
grant insert on promises, promise_revisions, promise_anchors, idempotency_keys,
  sync_baselines, sync_baseline_entries, sync_baseline_members, promise_sources, source_documents, imports, import_candidates, import_unconverted to divina_app;
grant update (current_rev) on promises to divina_app;
grant update (response) on idempotency_keys to divina_app;
grant update (title, body, sha256, uri, version, updated_at, visibility) on source_documents to divina_app;
grant update (status, stats, error_code, finished_at) on imports to divina_app;
grant update (state, proposed, edited_by, resolved_by_actor, resolved_at, resulting_promise_id, reject_reason)
  on import_candidates to divina_app;
-- Durable extraction jobs. Workers discover due orgs through an owner-run function that returns org ids only, then
-- claim, heartbeat and finish jobs in tenant-scoped transactions.
grant select, insert on extraction_jobs to divina_app;
grant update (state, attempts, run_after, lease_token, lease_owner, lease_expires_at, heartbeat_at, last_error_code,
  updated_at, finished_at) on extraction_jobs to divina_app;
grant execute on function public.extraction_job_orgs() to divina_app;

-- Account sync and finding ingest.
grant select (org_id, id, external_ref, display_name, attributes) on accounts to divina_app;
grant select (org_id, account_id, promise_id, kind, value, source_document_id) on promise_account_scope to divina_app;
grant select on findings, finding_matches, check_idempotency_keys to divina_app;
grant insert (org_id, external_ref, display_name, attributes) on accounts to divina_app;
grant insert on findings, finding_matches, check_idempotency_keys to divina_app;
grant update (display_name, attributes, synced_at) on accounts to divina_app;
grant update (response) on check_idempotency_keys to divina_app;

-- Impact preview budgeting and bounded maintenance of replay state.
grant select (org_id, token_id, promise_id, hour, used) on impact_preview_budget to divina_app;
grant insert (org_id, token_id, promise_id, hour, used) on impact_preview_budget to divina_app;
grant update (used) on impact_preview_budget to divina_app;
grant execute on function public.prune_server_replay_state() to divina_app;

-- Approvals, routing and delivery. Maintenance discovers due tenants; each
-- expiry or delivery still uses a tenant-scoped transaction.
grant select on approvals, approval_decisions, project_owner_routes, approval_webhook_secrets,
  approval_idempotency_keys, approval_webhook_jobs, approval_webhook_attempts to divina_app;
grant insert on approvals, approval_decisions, project_owner_routes, approval_webhook_secrets,
  approval_idempotency_keys, approval_webhook_jobs, approval_webhook_attempts to divina_app;
grant update (status, outcome, decider_role, resolved_at, exception_expires_at, exception_expired_at)
  on approvals to divina_app;
grant update (group_id, required_decisions, webhook_url) on project_owner_routes to divina_app;
grant delete on project_owner_routes to divina_app;
grant update (secret) on approval_webhook_secrets to divina_app;
grant update (response) on approval_idempotency_keys to divina_app;
grant update (state, due_at) on approval_webhook_jobs to divina_app;
grant execute on function public.approval_maintenance_orgs() to divina_app;

-- Sync can append an audit event. Audit export and verification read the
-- event and checkpoint; their other writes are performed by owner triggers.
grant select, insert on audit_events to divina_app;
grant select on audit_heads to divina_app;
grant usage on sequence audit_events_seq_seq to divina_app;

-- Weekly reports run tenant-scoped after discovering only organizations with due work.
grant select, insert on weekly_report_schedules, weekly_report_runs to divina_app;
grant update (enabled, day, hour, timezone, webhook_url, recipients, secret, next_due_at)
  on weekly_report_schedules to divina_app;
grant update (state, attempted_at, finished_at, result, http_status) on weekly_report_runs to divina_app;
grant execute on function public.weekly_report_maintenance_orgs(timestamptz) to divina_app;
-- Connectors. Credentials are sealed by the application; the runtime writes the sealed bytes but never edits
-- tenant, project or type after creation. Audit rows come from an owner trigger and a narrow function.
grant select on connectors, connector_runs to divina_app;
grant insert (id, org_id, project_id, connector_type, name, config, credentials_sealed, enabled, created_by)
  on connectors to divina_app;
grant update (name, config, credentials_sealed, enabled, updated_at, sync_cursor, sync_started_at, sync_page_size,
  last_sync_at, last_status, last_error_code)
  on connectors to divina_app;
grant delete on connectors to divina_app;
grant insert (id, connector_id, org_id, project_id, started_at, status) on connector_runs to divina_app;
grant update (finished_at, status, items_seen, items_new, error_code) on connector_runs to divina_app;
grant execute on function public.audit_connector_checked(uuid, text, boolean, text) to divina_app;
grant execute on function public.due_connectors(integer) to divina_app;
grant select on support_tickets to divina_app;
grant insert (org_id, project_id, connector_id, external_id, tags, created_at, subject_masked, body_masked, requester_ref)
  on support_tickets to divina_app;
grant update (tags, subject_masked, body_masked, requester_ref) on support_tickets to divina_app;
