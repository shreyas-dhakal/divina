-- Keep M2's repo_edit/import_review rows compatible with the original schema.
alter table approvals
  add column project_id uuid references projects(id),
  add column promise_rev int,
  add column pr_url text,
  add column requester_user_id uuid references users(id),
  add column source_citation text,
  add column impact_counts jsonb,
  add column route_owner text,
  add column outcome text check (outcome in ('approve', 'reject', 'exception')),
  add column decider_role text check (decider_role in ('admin', 'approver')),
  add column exception_expires_at timestamptz,
  add column exception_expired_at timestamptz,
  add constraint approval_project_details check (project_id is null
    or (promise_id is not null and promise_rev is not null and pr_url is not null
      and expires_at is not null and required_decisions in (1, 2)
      and length(summary) between 1 and 2000
      and (outcome is distinct from 'exception' or exception_expires_at is not null)));

alter table approval_decisions
  add column outcome text check (outcome in ('approve', 'reject', 'exception')),
  add column decider_role text check (decider_role in ('admin', 'approver')),
  add column new_source text,
  add column exception_expires_at timestamptz;

create table approval_sessions (
  org_id uuid not null references orgs(id),
  user_id uuid not null,
  secret_hash bytea not null check (octet_length(secret_hash) = 32),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  primary key (org_id, secret_hash),
  foreign key (org_id, user_id) references memberships(org_id, user_id) on delete cascade
);

alter table projects add unique (org_id, id);
alter table groups add unique (org_id, id);
alter table approvals add unique (org_id, id);
alter table approvals add foreign key (org_id, project_id) references projects(org_id, id);

create table project_owner_routes (
  org_id uuid not null,
  project_id uuid not null,
  owner text not null, -- empty string is the project fallback to org admins
  group_id uuid,
  required_decisions int not null default 1 check (required_decisions in (1, 2)),
  webhook_url text,
  primary key (org_id, project_id, owner),
  foreign key (org_id, project_id) references projects(org_id, id),
  foreign key (org_id, group_id) references groups(org_id, id),
  check ((owner = '') = (group_id is null))
);

create table approval_webhook_secrets (
  org_id uuid not null,
  project_id uuid not null,
  secret bytea not null check (octet_length(secret) = 32),
  primary key (org_id, project_id),
  foreign key (org_id, project_id) references projects(org_id, id)
);

create table approval_idempotency_keys (
  org_id uuid not null references orgs(id),
  actor text not null,
  operation text not null,
  key text not null,
  request_hash bytea not null,
  response jsonb,
  primary key (org_id, actor, operation, key)
);

create table approval_webhook_jobs (
  org_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  approval_id uuid not null,
  kind text not null check (kind in ('requested', 'reminder', 'escalated', 'decided')),
  route_owner text not null,
  state text not null default 'queued' check (state in ('queued', 'sent', 'failed', 'cancelled')),
  due_at timestamptz not null,
  unique (org_id, id),
  unique (approval_id, kind),
  foreign key (org_id, approval_id) references approvals(org_id, id)
);

create table approval_webhook_attempts (
  org_id uuid not null,
  job_id uuid not null,
  attempt int not null check (attempt > 0),
  at timestamptz not null default clock_timestamp(),
  result text not null check (result in ('sent', 'rejected_target', 'http_error', 'transport_error')),
  http_status int,
  primary key (job_id, attempt),
  foreign key (org_id, job_id) references approval_webhook_jobs(org_id, id)
);

-- A separate checkpoint detects loss of the last event, including a one-event chain.
create table audit_heads (
  org_id uuid primary key references orgs(id),
  seq bigint,
  hash bytea
);

do $$
declare t text;
begin
  foreach t in array array['approval_sessions', 'project_owner_routes', 'approval_webhook_secrets',
    'approval_idempotency_keys', 'approval_webhook_jobs', 'approval_webhook_attempts', 'audit_heads']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (org_id = current_org()) with check (org_id = current_org())', t);
  end loop;
end $$;

create index approval_pending_expiry on approvals (expires_at, org_id)
  where project_id is not null and status = 'pending';
create index approval_exception_expiry on approvals (exception_expires_at, org_id)
  where status = 'approved' and outcome = 'exception' and exception_expired_at is null;
create index approval_exception_lookup on approvals (org_id, project_id, promise_id, promise_rev, pr_url)
  where outcome = 'exception' and status = 'approved';
create index approval_webhook_due on approval_webhook_jobs (due_at, org_id) where state = 'queued';

create function approval_exception_active(tenant uuid, project uuid, promise uuid, revision int, pr text)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select exists (select from approvals a
    where a.org_id = tenant and a.project_id = project and a.promise_id = promise and a.promise_rev = revision
      and a.pr_url = pr and a.status = 'approved' and a.outcome = 'exception'
      and a.exception_expires_at > statement_timestamp())
$$;

-- This operator-owned function returns only org IDs with work due. Each subsequent
-- job or expiry uses the non-owner runtime and a transaction-scoped tenant.
create function approval_maintenance_orgs() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select org_id from approvals where project_id is not null
    and status = 'pending' and expires_at <= statement_timestamp()
  union
  select org_id from approvals where project_id is not null and status = 'approved'
    and outcome = 'exception' and exception_expired_at is null and exception_expires_at <= statement_timestamp()
  union
  select org_id from approval_webhook_jobs where state = 'queued' and due_at <= statement_timestamp()
$$;
revoke all on function approval_maintenance_orgs() from public;

create function audit_canonical(event audit_events) returns text
language sql immutable set search_path = public, pg_temp as $$
  -- Retain M2's canonical encoding for millisecond timestamps and use six
  -- digits when more precision is present, so every stored digit is verified.
  select ((to_jsonb(event) - 'prev_hash' - 'hash') || jsonb_build_object('at',
    to_char(event.at at time zone 'UTC', case when date_trunc('milliseconds', event.at) = event.at
      then 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"' else 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"' end)))::text
$$;

insert into audit_heads (org_id, seq, hash)
  select distinct on (org_id) org_id, seq, hash from audit_events order by org_id, seq desc;

-- Centralize chaining at the insertion boundary, including M2's existing
-- explicit audit inserts. Allocate the sequence while holding the org lock.
create function chain_audit_insert() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if current_org() is not null and current_org() <> new.org_id then
    raise exception 'Audit tenant mismatch' using errcode = '42501';
  end if;
  insert into audit_heads (org_id) values (new.org_id) on conflict do nothing;
  select hash into new.prev_hash from audit_heads where org_id = new.org_id for update;
  new.seq := nextval('audit_events_seq_seq');
  new.hash := digest(coalesce(new.prev_hash, ''::bytea) || convert_to(audit_canonical(new), 'UTF8'), 'sha256');
  update audit_heads set seq = new.seq, hash = new.hash where org_id = new.org_id;
  return new;
end $$;
create trigger audit_events_chain before insert on audit_events
  for each row execute function chain_audit_insert();

create function append_audit_event(tenant uuid, actor text, verb text, subject text, object_id text, details jsonb)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into audit_events (org_id, at, actor_kind, actor_id, action, subject_kind, subject_id, data)
  values (tenant, clock_timestamp(),
    case when actor ~ '^(token|user|system):.+' then split_part(actor, ':', 1) else 'system' end,
    case when actor ~ '^(token|user|system):.+' then substr(actor, strpos(actor, ':') + 1) else 'operator' end,
    verb, subject, object_id, details);
end $$;
revoke all on function append_audit_event(uuid, text, text, text, text, jsonb) from public;

create function audit_owner_write() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user <> (select pg_get_userbyid(relowner) from pg_class where oid = TG_RELID) then
    raise exception 'Audit writes require the append procedure' using errcode = '42501';
  end if;
  if TG_OP = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger audit_events_no_truncate before truncate on audit_events
  for each statement execute function audit_events_immutable();
create trigger audit_heads_write_guard before insert or update or delete on audit_heads
  for each row execute function audit_owner_write();
create trigger audit_heads_no_truncate before truncate on audit_heads
  for each statement execute function audit_events_immutable();

create function verify_audit_chain(tenant uuid) returns boolean
language sql stable set search_path = public, pg_temp as $$
  with chain as (
    select a.seq, a.hash, a.prev_hash, lag(a.hash) over (order by a.seq) as expected_prev,
      digest(coalesce(a.prev_hash, ''::bytea) || convert_to(audit_canonical(a), 'UTF8'), 'sha256') as expected_hash
    from audit_events a where a.org_id = tenant
  ), tail as (
    select seq, hash from chain order by seq desc limit 1
  )
  select not exists (select from chain where hash is distinct from expected_hash or prev_hash is distinct from expected_prev)
    and (select seq from tail) is not distinct from (select seq from audit_heads where org_id = tenant)
    and (select hash from tail) is not distinct from (select hash from audit_heads where org_id = tenant)
$$;

create function audit_admin_change() returns trigger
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
      actor := coalesce(actor, row_data->>'confirmed_by');
      details := jsonb_build_object('projectId', row_data->'project_id', 'rev', row_data->'rev',
        'repoSha', row_data->'repo_sha', 'confirmed', row_data->'confirmed');
  end case;
  perform append_audit_event(tenant, coalesce(actor, 'system:operator'), verb, subject, object_id, details);
  return null;
end $$;

create trigger audit_token_admin after insert or update or delete on api_tokens
  for each row execute function audit_admin_change();
create trigger audit_promise_admin after insert or update or delete on promises
  for each row execute function audit_admin_change();
create trigger audit_promise_revision after insert or update or delete on promise_revisions
  for each row execute function audit_admin_change();
create trigger audit_promise_anchors after insert or update or delete on promise_anchors
  for each row execute function audit_admin_change();

create function audit_approval_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare actor text := nullif(current_setting('app.audit_actor', true), '');
begin
  if TG_TABLE_NAME = 'approvals' then
    if TG_OP = 'INSERT' then
      perform append_audit_event(new.org_id, new.requested_by, 'approval.requested', 'approval', new.id::text,
        jsonb_build_object('kind', new.kind, 'promiseId', new.promise_id, 'projectId', new.project_id, 'prUrl', new.pr_url));
      if new.project_id is not null or new.routed_group_id is not null then
        perform append_audit_event(new.org_id, 'system:routing', 'approval.routed', 'approval', new.id::text,
          jsonb_build_object('groupId', new.routed_group_id, 'requiredDecisions', new.required_decisions));
      end if;
    elsif TG_OP = 'UPDATE' and new.status <> old.status then
      perform append_audit_event(new.org_id, coalesce(actor, 'system:expiry'),
        case when new.status in ('approved', 'rejected') then 'approval.decided'
          when new.status = 'expired' and new.outcome = 'exception' then 'exception.expired'
          else 'approval.' || new.status end,
        'approval', new.id::text, jsonb_build_object('state', new.status, 'outcome', new.outcome,
          'deciderRole', new.decider_role, 'exceptionExpiresAt', new.exception_expires_at));
    end if;
  elsif TG_TABLE_NAME = 'approval_decisions' then
    perform append_audit_event(new.org_id, 'user:' || new.user_id, 'approval.vote_recorded', 'approval', new.approval_id::text,
      jsonb_build_object('decision', coalesce(new.outcome, new.decision), 'note', new.note,
        'role', new.decider_role, 'source', new.new_source, 'exceptionExpiresAt', new.exception_expires_at));
  elsif TG_TABLE_NAME = 'approval_webhook_attempts' then
    perform append_audit_event(new.org_id, 'system:webhook',
      case when new.result = 'sent' then 'approval.notified' else 'approval.notification_failed' end,
      'approval', (select j.approval_id::text from approval_webhook_jobs j where j.org_id = new.org_id and j.id = new.job_id),
      jsonb_build_object('deliveryId', new.job_id, 'attempt', new.attempt, 'result', new.result, 'httpStatus', new.http_status));
  elsif TG_TABLE_NAME = 'project_owner_routes' then
    if TG_OP = 'DELETE' then
      perform append_audit_event(old.org_id, coalesce(actor, 'system:operator'), 'approval.route_deleted', 'project', old.project_id::text,
        jsonb_build_object('owner', old.owner));
    else
      perform append_audit_event(new.org_id, coalesce(actor, 'system:operator'), 'approval.route_configured', 'project', new.project_id::text,
        jsonb_build_object('owner', new.owner, 'groupId', new.group_id,
          'requiredDecisions', new.required_decisions, 'webhookConfigured', new.webhook_url is not null));
    end if;
  elsif TG_TABLE_NAME = 'approval_webhook_secrets' then
    perform append_audit_event(new.org_id, coalesce(actor, 'system:operator'), 'approval.webhook_secret_configured',
      'project', new.project_id::text, '{}'::jsonb);
  end if;
  return null;
end $$;

create trigger audit_approval_lifecycle after insert or update on approvals
  for each row execute function audit_approval_change();
create trigger audit_approval_vote after insert on approval_decisions
  for each row execute function audit_approval_change();
create trigger audit_approval_notification after insert on approval_webhook_attempts
  for each row execute function audit_approval_change();
create trigger audit_approval_routing after insert or update or delete on project_owner_routes
  for each row execute function audit_approval_change();
create trigger audit_approval_webhook_secret after insert or update on approval_webhook_secrets
  for each row execute function audit_approval_change();
