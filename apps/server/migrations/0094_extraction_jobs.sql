-- Durable extraction jobs. One row per import; the import row stays the API-facing record, this row is the queue entry.
-- A worker claims a job with FOR UPDATE SKIP LOCKED, holds a lease that it renews by heartbeat, and a job whose lease
-- lapses (crashed worker) is claimed again. Failures retry with backoff until max_attempts, then the job is dead-lettered.
create table extraction_jobs (
  org_id            uuid not null references orgs(id),
  id                uuid primary key default gen_random_uuid(),
  import_id         uuid not null unique references imports(id),
  project_id        uuid references projects(id),
  state             text not null default 'queued' check (state in ('queued', 'running', 'succeeded', 'failed', 'dead')),
  attempts          int not null default 0 check (attempts >= 0),   -- attempts started; a released lease gives its attempt back
  max_attempts      int not null check (max_attempts between 1 and 20),
  run_after         timestamptz not null default clock_timestamp(),  -- earliest next claim while queued (backoff)
  lease_token       uuid,                                            -- fences a stale worker's writes
  lease_owner       text,                                            -- worker label, for operators only
  lease_expires_at  timestamptz,
  heartbeat_at      timestamptz,
  last_error_code   text,
  created_at        timestamptz not null default clock_timestamp(),
  updated_at        timestamptz not null default clock_timestamp(),
  finished_at       timestamptz,
  check ((state = 'running') = (lease_token is not null and lease_expires_at is not null)),
  check ((state in ('succeeded', 'failed', 'dead')) = (finished_at is not null))
);
create index extraction_jobs_claimable on extraction_jobs (run_after) where state = 'queued';
create index extraction_jobs_leases on extraction_jobs (lease_expires_at) where state = 'running';
create index extraction_jobs_by_org on extraction_jobs (org_id, state);

alter table extraction_jobs enable row level security;
alter table extraction_jobs force row level security;
create policy tenant_isolation on extraction_jobs
  using (org_id = current_org()) with check (org_id = current_org());

-- Jobs that existed before this migration ran in a now-dead process; give them a queue entry so they are not stranded.
with queued as (
  insert into extraction_jobs (org_id, import_id, project_id, state, max_attempts)
    select org_id, id, project_id, 'queued', 5 from imports where status in ('queued', 'running') and source_document_id is not null
      and extractor like 'model:%'
  returning org_id, import_id
)
update imports set status = 'queued' from queued
where imports.org_id = queued.org_id and imports.id = queued.import_id and imports.status = 'running';

-- The runtime role cannot see across tenants, so a worker discovers which orgs have work due through this owner-run
-- function, which returns org ids only. Each claim then runs in a tenant-scoped transaction like every other query.
create function extraction_job_orgs() returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select distinct org_id from extraction_jobs
  where (state = 'queued' and run_after <= clock_timestamp())
     or (state = 'running' and lease_expires_at <= clock_timestamp())
$$;
revoke all on function extraction_job_orgs() from public;
