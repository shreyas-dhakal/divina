-- Store masked evidence only. The composite foreign key ties a ticket to the connector's project.
alter table connectors add constraint connectors_project_id_unique unique (org_id, project_id, id);
alter table connectors add column sync_started_at timestamptz, add column sync_page_size int;

create table support_tickets (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  project_id uuid not null,
  connector_id uuid not null,
  external_id text not null,
  tags text[] not null,
  created_at timestamptz not null,
  subject_masked text not null,
  body_masked text not null check (char_length(body_masked) <= 2000),
  requester_ref text,
  unique (connector_id, external_id),
  foreign key (org_id, project_id, connector_id) references connectors (org_id, project_id, id) on delete cascade
);
create index support_tickets_project on support_tickets (org_id, project_id);

alter table support_tickets enable row level security;
alter table support_tickets force row level security;
create policy tenant_isolation on support_tickets
  using (org_id = current_org()) with check (org_id = current_org());

-- Imported documents and their provenance survive a connector's deletion.
alter table source_documents add column connector_id uuid, add column external_id text;
alter table source_documents add constraint source_documents_connector_identity
  check ((connector_id is null) = (external_id is null));
create unique index source_documents_connector_item on source_documents (org_id, project_id, connector_id, external_id)
  where connector_id is not null;
drop index source_documents_title_per_project;
create unique index source_documents_title_per_project on source_documents (org_id, project_id, title)
  where project_id is not null and connector_id is null;

-- Return only scheduler routing IDs. The worker opens credentials under tenant RLS.
create function due_connectors(interval_minutes integer)
returns table (id uuid, org_id uuid, project_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select c.id, c.org_id, c.project_id from connectors c
  where interval_minutes > 0 and c.enabled
    and (c.last_sync_at is null or c.last_sync_at <= statement_timestamp() - make_interval(mins => interval_minutes))
  order by c.last_sync_at nulls first, c.id
$$;
revoke all on function due_connectors(integer) from public;

create function audit_connector_run() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  actor text := coalesce(nullif(current_setting('app.audit_actor', true), ''), 'system:connector');
  action text := case when TG_OP = 'INSERT' then 'connector.sync_started' else 'connector.sync_finished' end;
begin
  if (TG_OP = 'INSERT' and new.status = 'running') or
     (TG_OP = 'UPDATE' and old.status = 'running' and new.status <> 'running') then
    perform append_audit_event(new.org_id, actor, action, 'connector', new.connector_id::text,
      jsonb_build_object('status', new.status, 'itemsSeen', new.items_seen, 'itemsNew', new.items_new));
  end if;
  return null;
end $$;
revoke all on function audit_connector_run() from public;
create trigger audit_connector_run after insert or update of status on connector_runs
  for each row execute function audit_connector_run();
