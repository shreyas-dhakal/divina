-- Keep the existing canonical encoding and chain; only new anchor events change.
create or replace function audit_admin_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text := nullif(current_setting('app.audit_actor', true), '');
  row_data jsonb := case when TG_OP = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  tenant uuid := (row_data->>'org_id')::uuid;
  verb text;
  subject text;
  object_id text;
  details jsonb;
begin
  case TG_TABLE_NAME
    when 'api_tokens' then
      if TG_OP = 'UPDATE' and (to_jsonb(new) - 'last_used_at') = (to_jsonb(old) - 'last_used_at') then
        return null;
      end if;
      verb := case when TG_OP = 'INSERT' then 'token.issued' when TG_OP = 'DELETE' then 'token.deleted'
        when old.revoked_at is null and new.revoked_at is not null then 'token.revoked' else 'token.updated' end;
      if TG_OP = 'INSERT' then
        actor := coalesce(actor, 'token:' || (row_data->>'created_by_token'), 'user:' || (row_data->>'created_by'));
      elsif verb = 'token.revoked' then
        actor := coalesce(actor, 'token:' || (row_data->>'revoked_by_token'));
      end if;
      subject := 'token';
      object_id := row_data->>'id';
      details := jsonb_build_object('kind', row_data->'kind', 'scopes', row_data->'scopes',
        'projects', row_data->'project_ids', 'expiresAt', row_data->'expires_at', 'revokedAt', row_data->'revoked_at');
    when 'promises' then
      if TG_OP = 'UPDATE' and new.status = old.status and new.slug = old.slug then return null; end if;
      verb := case when TG_OP = 'INSERT' then 'promise.created' when TG_OP = 'DELETE' then 'promise.deleted'
        when new.status = 'retired' and old.status <> 'retired' then 'promise.retired' else 'promise.updated' end;
      subject := 'promise';
      object_id := row_data->>'id';
      details := jsonb_build_object('slug', row_data->'slug', 'status', row_data->'status');
    when 'promise_revisions' then
      verb := case TG_OP when 'INSERT' then 'promise.revised' when 'DELETE' then 'promise.revision_deleted' else 'promise.revision_updated' end;
      subject := 'promise';
      object_id := row_data->>'promise_id';
      actor := coalesce(actor, case when TG_OP = 'INSERT' then row_data->>'created_by' end);
      details := jsonb_build_object('rev', row_data->'rev', 'approvalId', row_data->'approval_id',
        'contentHash', row_data->'content_hash');
    when 'promise_anchors' then
      verb := case TG_OP when 'DELETE' then 'anchors.deleted' else 'anchors.revised' end;
      subject := 'promise';
      object_id := row_data->>'promise_id';
      details := jsonb_build_object('projectId', row_data->'project_id', 'rev', row_data->'rev',
        'repoSha', row_data->'repo_sha', 'confirmed', row_data->'confirmed', 'confirmedBy', row_data->'confirmed_by');
  end case;
  perform append_audit_event(tenant, coalesce(actor, 'system:operator'), verb, subject, object_id, details);
  return null;
end $$;

alter table projects add column promise_limit int not null default 1000 check (promise_limit > 0);

alter table idempotency_keys add column created_at timestamptz not null default statement_timestamp();
alter table check_idempotency_keys add column created_at timestamptz not null default statement_timestamp();
alter table approval_idempotency_keys add column created_at timestamptz not null default statement_timestamp();
create index replay_key_retention on idempotency_keys (created_at) where key not like ' sync-base:%';
create index sync_base_retention on idempotency_keys (created_at) where key like ' sync-base:%';
create index finding_replay_retention on check_idempotency_keys (created_at);
create index approval_replay_retention on approval_idempotency_keys (created_at);

alter table projects add column impact_count_floor int not null default 5 check (impact_count_floor >= 0);

create table impact_preview_budget (
  org_id uuid not null references orgs(id),
  token_id uuid not null references api_tokens(id) on delete cascade,
  promise_id uuid not null references promises(id),
  hour timestamptz not null,
  used int not null check (used between 1 and 20),
  primary key (org_id, token_id, promise_id, hour)
);
alter table impact_preview_budget enable row level security;
alter table impact_preview_budget force row level security;
create policy tenant_isolation on impact_preview_budget
  using (org_id = current_org()) with check (org_id = current_org());
create index impact_preview_budget_retention on impact_preview_budget (hour);

-- No caller-supplied tenant or cut-off. Like approval maintenance discovery, this
-- executes as the migration owner, with the runtime granted only EXECUTE.
create function prune_server_replay_state() returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from idempotency_keys where ctid in (
    select ctid from idempotency_keys where key not like ' sync-base:%'
      and created_at < statement_timestamp() - interval '30 days'
    order by created_at limit 1000 for update skip locked
  );
  delete from idempotency_keys where ctid in (
    select ctid from idempotency_keys where key like ' sync-base:%'
      and created_at < statement_timestamp() - interval '90 days'
    order by created_at limit 1000 for update skip locked
  );
  delete from check_idempotency_keys where ctid in (
    select ctid from check_idempotency_keys where created_at < statement_timestamp() - interval '30 days'
    order by created_at limit 1000 for update skip locked
  );
  delete from approval_idempotency_keys where ctid in (
    select ctid from approval_idempotency_keys where created_at < statement_timestamp() - interval '30 days'
    order by created_at limit 1000 for update skip locked
  );
  delete from impact_preview_budget where ctid in (
    select ctid from impact_preview_budget where hour < statement_timestamp() - interval '1 day'
    order by hour limit 1000 for update skip locked
  );
end $$;
revoke all on function prune_server_replay_state() from public;

create function audit_import_candidate_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text := coalesce(nullif(current_setting('app.audit_actor', true), ''), 'system:operator');
  verb text;
begin
  if new.state <> old.state and new.state in ('confirmed', 'rejected') then
    verb := 'candidate.' || new.state;
  elsif new.state = 'proposed' and new.proposed is distinct from old.proposed then
    verb := 'candidate.edited';
  else
    return null;
  end if;
  perform append_audit_event(new.org_id, actor, verb, 'import_candidate', new.id::text,
    jsonb_strip_nulls(jsonb_build_object('projectId', new.project_id, 'importId', new.import_id,
      'resultingPromiseId', new.resulting_promise_id)));
  return null;
end $$;
create trigger audit_import_candidate after update on import_candidates
  for each row execute function audit_import_candidate_change();

-- The wrapping key is held by the application, outside PostgreSQL. Old cleartext
-- keys must be replaced through the configuration endpoint after migration.
delete from approval_webhook_secrets;
alter table approval_webhook_secrets drop constraint approval_webhook_secrets_secret_check;
alter table approval_webhook_secrets add constraint approval_webhook_secrets_encrypted_check
  check (octet_length(secret) = 61 and get_byte(secret, 0) = 1);
