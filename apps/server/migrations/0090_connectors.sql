-- Connector registry storage. A connector is one configured link from a project to an external system.
-- Credentials are sealed by the application (AES-256-GCM, key held outside PostgreSQL, bound to org, project
-- and connector id). The column is never plain text and the runtime role may write it but responses never
-- return it. sync_cursor and the last_* columns, and connector_runs, are written by the sync runner.
create table connectors (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null,
  project_id          uuid not null,
  connector_type      text not null check (connector_type ~ '^[a-z][a-z0-9-]{0,63}$'),
  name                text not null check (char_length(name) between 1 and 80),
  config              jsonb not null default '{}',
  credentials_sealed  bytea not null check (octet_length(credentials_sealed) >= 29 and get_byte(credentials_sealed, 0) = 1),
  enabled             boolean not null default true,
  sync_cursor         text,
  last_sync_at        timestamptz,
  last_status         text check (last_status in ('running', 'succeeded', 'failed')),
  last_error_code     text,
  created_by          uuid references api_tokens(id),
  created_at          timestamptz not null default statement_timestamp(),
  updated_at          timestamptz not null default statement_timestamp(),
  unique (org_id, id),
  unique (org_id, project_id, name),
  foreign key (org_id, project_id) references projects (org_id, id)
);

create table connector_runs (
  id            uuid primary key default gen_random_uuid(),
  connector_id  uuid not null,
  org_id        uuid not null,
  project_id    uuid not null,
  started_at    timestamptz not null default statement_timestamp(),
  finished_at   timestamptz,
  status        text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  items_seen    int not null default 0 check (items_seen >= 0),
  items_new     int not null default 0 check (items_new >= 0),
  error_code    text,
  foreign key (org_id, connector_id) references connectors (org_id, id) on delete cascade,
  foreign key (org_id, project_id) references projects (org_id, id)
);
create index connector_runs_page on connector_runs (org_id, connector_id, started_at desc, id desc);

alter table connectors enable row level security;
alter table connectors force row level security;
create policy tenant_isolation on connectors
  using (org_id = current_org()) with check (org_id = current_org());
alter table connector_runs enable row level security;
alter table connector_runs force row level security;
create policy tenant_isolation on connector_runs
  using (org_id = current_org()) with check (org_id = current_org());

-- Audit. Row changes are recorded by an owner trigger so no code path can skip them. Details never include
-- credentials or sealed bytes. Actor comes from app.audit_actor, falling back to the creating token.
create function audit_connector_change() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text := coalesce(nullif(current_setting('app.audit_actor', true), ''), 'system:operator');
  row_data jsonb := case when TG_OP = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  details jsonb := jsonb_build_object('projectId', row_data->'project_id', 'type', row_data->'connector_type',
    'name', row_data->'name', 'enabled', row_data->'enabled');
begin
  if TG_OP = 'INSERT' then
    perform append_audit_event(new.org_id, actor, 'connector.created', 'connector', new.id::text, details);
  elsif TG_OP = 'DELETE' then
    perform append_audit_event(old.org_id, actor, 'connector.deleted', 'connector', old.id::text, details);
  else
    if new.credentials_sealed is distinct from old.credentials_sealed then
      perform append_audit_event(new.org_id, actor, 'connector.credentials_rotated', 'connector', new.id::text, details);
    end if;
    if (new.name, new.config, new.enabled) is distinct from (old.name, old.config, old.enabled) then
      perform append_audit_event(new.org_id, actor, 'connector.updated', 'connector', new.id::text, details);
    end if;
  end if;
  return null;
end $$;
revoke all on function audit_connector_change() from public;
create trigger audit_connector after insert or update or delete on connectors
  for each row execute function audit_connector_change();

-- A check does not change a row, so the runtime records it through this narrow owner function.
create function audit_connector_checked(connector uuid, actor text, ok boolean, code text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  target connectors;
begin
  select * into target from connectors where id = connector and org_id = current_org();
  if not found then raise exception 'Unknown connector' using errcode = '42501'; end if;
  perform append_audit_event(target.org_id, actor, 'connector.checked', 'connector', target.id::text,
    jsonb_strip_nulls(jsonb_build_object('projectId', target.project_id, 'type', target.connector_type,
      'ok', ok, 'code', code)));
end $$;
revoke all on function audit_connector_checked(uuid, text, boolean, text) from public;
