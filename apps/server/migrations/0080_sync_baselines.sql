-- Dedicated sync-baseline store. A baseline is the per-promise business
-- snapshot a Markdown export was built from, so a later three-way sync can tell
-- what the server changed. It used to live as one JSON document per export in
-- idempotency_keys. Entries are now content-addressed per project and shared by
-- every baseline that contains the same promise revision, so a project that
-- changes one promise stores one new entry, not a full copy.
--
-- entry_hash = sha256(promise_id || E'\n' || rev || E'\n' || the seven field
-- hashes joined by ',' in the fixed order promise, value, scope, source,
-- severity, enforce, owner). apps/server/src/sync.ts computes the same value.
create table sync_baseline_entries (
  org_id      uuid not null,
  project_id  uuid not null,
  entry_hash  bytea not null check (octet_length(entry_hash) = 32),
  promise_id  text not null,
  rev         int not null,
  fields      jsonb not null,
  primary key (org_id, project_id, entry_hash),
  foreign key (org_id, project_id) references projects (org_id, id)
);

create table sync_baselines (
  org_id       uuid not null,
  project_id   uuid not null,
  base_hash    text not null check (base_hash ~ '^[0-9a-f]{64}$'),
  entry_count  int not null check (entry_count >= 0),
  created_at   timestamptz not null default statement_timestamp(),
  primary key (org_id, project_id, base_hash),
  foreign key (org_id, project_id) references projects (org_id, id)
);

create table sync_baseline_members (
  org_id      uuid not null,
  project_id  uuid not null,
  base_hash   text not null,
  entry_hash  bytea not null,
  primary key (org_id, project_id, base_hash, entry_hash),
  foreign key (org_id, project_id, base_hash) references sync_baselines on delete cascade,
  foreign key (org_id, project_id, entry_hash) references sync_baseline_entries on delete restrict
);

create index sync_baseline_members_entry on sync_baseline_members (org_id, project_id, entry_hash);
create index sync_baselines_retention on sync_baselines (created_at);

alter table sync_baseline_entries enable row level security;
alter table sync_baseline_entries force row level security;
create policy tenant_isolation on sync_baseline_entries
  using (org_id = current_org()) with check (org_id = current_org());
alter table sync_baselines enable row level security;
alter table sync_baselines force row level security;
create policy tenant_isolation on sync_baselines
  using (org_id = current_org()) with check (org_id = current_org());
alter table sync_baseline_members enable row level security;
alter table sync_baseline_members force row level security;
create policy tenant_isolation on sync_baseline_members
  using (org_id = current_org()) with check (org_id = current_org());

-- Move existing baselines out of the replay ledger. Retention keeps the original
-- capture time. Legacy rows that are not a snapshot array are left to expire.
-- Backfill only the rows this statement deletes so a concurrent legacy insert
-- cannot be removed without being copied. Migration failure rolls back the delete.
create temporary table legacy_sync_items on commit drop as
with moved as (
  delete from idempotency_keys l using projects p
  where l.org_id = p.org_id and l.project_id = p.id
    and l.key like ' sync-base:%' and jsonb_typeof(l.response) = 'array'
    and substr(l.key, 12) ~ '^[0-9a-f]{64}$'
  returning l.org_id, l.project_id, l.key, l.created_at, l.response
)
select l.org_id, l.project_id, substr(l.key, 12) as base_hash, l.created_at,
  e.value ->> 0 as promise_id, (e.value -> 1 ->> 'rev')::int as rev, e.value -> 1 -> 'fields' as fields
from moved l
left join lateral jsonb_array_elements(l.response) e(value) on true;

insert into sync_baselines (org_id, project_id, base_hash, entry_count, created_at)
select org_id, project_id, base_hash, count(distinct promise_id), min(created_at)
from legacy_sync_items group by org_id, project_id, base_hash
on conflict do nothing;

insert into sync_baseline_entries (org_id, project_id, entry_hash, promise_id, rev, fields)
select distinct on (org_id, project_id, entry_hash) org_id, project_id, entry_hash, promise_id, rev, fields
from (
  select i.*, digest(convert_to(promise_id || E'\n' || rev || E'\n' || concat_ws(',',
    fields ->> 'promise', fields ->> 'value', fields ->> 'scope', fields ->> 'source',
    fields ->> 'severity', fields ->> 'enforce', fields ->> 'owner'), 'UTF8'), 'sha256') as entry_hash
  from legacy_sync_items i where promise_id is not null
) hashed
order by org_id, project_id, entry_hash
on conflict do nothing;

insert into sync_baseline_members (org_id, project_id, base_hash, entry_hash)
select distinct org_id, project_id, base_hash,
  digest(convert_to(promise_id || E'\n' || rev || E'\n' || concat_ws(',',
    fields ->> 'promise', fields ->> 'value', fields ->> 'scope', fields ->> 'source',
    fields ->> 'severity', fields ->> 'enforce', fields ->> 'owner'), 'UTF8'), 'sha256')
from legacy_sync_items where promise_id is not null
on conflict do nothing;

-- Retention is unchanged (baselines 90 days from first capture, replay keys 30
-- days), now over the dedicated store. A baseline's entries go once no baseline
-- references them. Rows written to the ledger by a server that predates this
-- migration still expire after 90 days.
create or replace function prune_server_replay_state() returns void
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
  delete from sync_baselines where (org_id, project_id, base_hash) in (
    select org_id, project_id, base_hash from sync_baselines
    where created_at < statement_timestamp() - interval '90 days'
    order by created_at limit 1000 for update skip locked
  );
  -- Exports hold the shared lock while they add entries; skip this round if one is writing.
  if pg_try_advisory_xact_lock(184306, 0) then
    delete from sync_baseline_entries where (org_id, project_id, entry_hash) in (
      select e.org_id, e.project_id, e.entry_hash from sync_baseline_entries e
      where not exists (select from sync_baseline_members m
        where m.org_id = e.org_id and m.project_id = e.project_id and m.entry_hash = e.entry_hash)
      order by e.org_id, e.project_id, e.entry_hash limit 5000 for update skip locked
    );
  end if;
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
