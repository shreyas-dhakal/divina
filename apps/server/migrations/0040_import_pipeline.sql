-- M4 document import pipeline. Extends the source_documents / imports / import_candidates tables from 0001.
-- Everything here is tenant-scoped (org_id + the same row-level security policy as 0001/0002).

-- Source documents become project-scoped and keep their text, so a re-import can diff by content hash.
alter table source_documents
  add column project_id   uuid references projects(id),
  add column import_kind  text not null default 'other'
    check (import_kind in ('terms', 'contract', 'compliance', 'policy', 'support', 'call', 'other')),
  add column body         text,
  add column version      int not null default 1,
  add column created_by   text,                          -- 'token:<id>'
  add column updated_at   timestamptz not null default now();

create unique index source_documents_title_per_project on source_documents (org_id, project_id, title)
  where project_id is not null;

-- imports: a durable job row. The worker is in-process (see README); status survives a restart, execution does not.
alter table imports drop constraint imports_status_check;
alter table imports add constraint imports_status_check check (status in ('queued', 'running', 'ready', 'failed'));
alter table imports
  add column project_id      uuid references projects(id),
  add column content_sha256  bytea,
  add column requested_by    text,
  add column error_code      text;
create index imports_by_source on imports (org_id, source_document_id, started_at desc);
create index imports_by_org_time on imports (org_id, started_at desc);

-- import_candidates: quote and its location, the model's rationale, the original proposal, and who resolved it.
alter table import_candidates drop constraint import_candidates_state_check;
alter table import_candidates add constraint import_candidates_state_check
  check (state in ('proposed', 'confirmed', 'rejected', 'merged', 'superseded'));
alter table import_candidates
  add column source_document_id uuid references source_documents(id),
  add column project_id         uuid references projects(id),
  add column quote_start        int,
  add column quote_end          int,
  add column quote_hash         bytea,
  add column rationale          text,
  add column adjustments        jsonb not null default '[]',
  add column original           jsonb,                    -- the proposal as extracted; `proposed` holds reviewer edits
  add column edited_by          text,
  add column resolved_by_actor  text,                     -- 'token:<id>', same convention as promise_revisions.created_by
  add column reject_reason      text,
  add column created_at         timestamptz not null default now();
create index import_candidates_by_source on import_candidates (org_id, source_document_id, state);

-- Clauses that look like commitments but were not turned into a structured promise (visible omissions).
create table import_unconverted (
  org_id               uuid not null references orgs(id),
  id                   uuid primary key default gen_random_uuid(),
  import_id            uuid not null references imports(id),
  source_document_id   uuid not null references source_documents(id),
  quote                text not null,
  reason               text not null,
  locator              text,
  quote_start          int,
  quote_end            int
);
create index import_unconverted_by_import on import_unconverted (org_id, import_id);

alter table import_unconverted enable row level security;
alter table import_unconverted force row level security;
create policy tenant_isolation on import_unconverted
  using (org_id = current_org()) with check (org_id = current_org());
