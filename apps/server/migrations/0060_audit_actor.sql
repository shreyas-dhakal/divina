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
