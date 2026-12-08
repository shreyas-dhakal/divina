create table weekly_report_schedules (
  org_id uuid not null,
  project_id uuid not null,
  enabled boolean not null,
  day int not null check (day between 0 and 6),
  hour int not null check (hour between 0 and 23),
  timezone text not null,
  webhook_url text not null,
  recipients text[] not null check (cardinality(recipients) <= 50),
  secret bytea not null check (octet_length(secret) = 61),
  next_due_at timestamptz,
  check (enabled = (next_due_at is not null)),
  primary key (org_id, project_id),
  foreign key (org_id, project_id) references projects(org_id, id)
);

create table weekly_report_runs (
  org_id uuid not null,
  project_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  scheduled_at timestamptz,
  manual_key text,
  created_at timestamptz not null,
  report jsonb not null,
  markdown text not null,
  state text not null default 'queued' check (state in ('queued', 'sending', 'sent', 'failed', 'unknown')),
  attempted_at timestamptz,
  finished_at timestamptz,
  result text check (result in ('sent', 'rejected_target', 'http_error', 'transport_error', 'interrupted', 'invalid_secret')),
  http_status int,
  check ((scheduled_at is null) <> (manual_key is null)),
  unique (org_id, project_id, scheduled_at),
  unique (org_id, project_id, manual_key),
  foreign key (org_id, project_id) references weekly_report_schedules(org_id, project_id)
);

alter table weekly_report_schedules enable row level security;
alter table weekly_report_schedules force row level security;
create policy tenant_isolation on weekly_report_schedules using (org_id = current_org()) with check (org_id = current_org());

alter table weekly_report_runs enable row level security;
alter table weekly_report_runs force row level security;
create policy tenant_isolation on weekly_report_runs using (org_id = current_org()) with check (org_id = current_org());

create index weekly_report_schedules_due on weekly_report_schedules (next_due_at, org_id) where next_due_at is not null;
create index weekly_report_runs_history on weekly_report_runs (org_id, project_id, created_at desc, id desc);
create index weekly_report_runs_queued on weekly_report_runs (org_id, created_at, scheduled_at, id) where state = 'queued';
create index weekly_report_runs_sending on weekly_report_runs (attempted_at, org_id) where state = 'sending';

-- Find the configured wall-clock time strictly before or after a given instant.
-- PostgreSQL resolves gaps using the pre-transition offset and folds using the later offset.
create function weekly_report_slot(at_time timestamptz, scheduled_day int, scheduled_hour int, zone text, seek_next boolean)
returns timestamptz language sql stable set search_path = public, pg_temp as $$
  with local_day as (select (at_time at time zone zone)::date as day),
  slot as (
    select day - extract(dow from day)::int + scheduled_day + make_interval(hours => scheduled_hour) as wall_time
    from local_day
  )
  select (case
    when seek_next and wall_time at time zone zone <= at_time then wall_time + interval '7 days'
    when not seek_next and wall_time at time zone zone >= at_time then wall_time - interval '7 days'
    else wall_time
  end) at time zone zone from slot
$$;

-- The worker discovers org IDs only. Report access and writes still run under tenant RLS.
create function weekly_report_maintenance_orgs(at_time timestamptz) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select org_id from weekly_report_schedules where next_due_at <= at_time
  union
  select org_id from weekly_report_runs where state = 'queued'
    or (state = 'sending' and attempted_at <= at_time - interval '1 minute')
$$;
revoke all on function weekly_report_maintenance_orgs(timestamptz) from public;
