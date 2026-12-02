-- Divina hosted server: Postgres schema (design, v0).
-- Companion to docs/hosted/design.md section 2. Not a migration: the real migrations
-- live in apps/server once M1 starts. Checked to load on PostgreSQL 16+.
--
-- Tenancy: every table with an org_id column is tenant-scoped and protected by
-- row-level security keyed on the transaction setting app.org_id (see the bottom).
-- Tables without org_id (users, schema_migrations) are global.

create extension if not exists pgcrypto;

create function current_org() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.org_id', true), '')::uuid $$;

-- ---------------------------------------------------------------- tenants and people

create table orgs (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name        text not null,
  plan        text not null default 'team' check (plan in ('team', 'enterprise')),
  deployment  text not null default 'cloud' check (deployment in ('cloud', 'self_hosted')),
  created_at  timestamptz not null default now()
);

-- Global identity (one person can belong to several orgs). Holds email: PII.
create table users (
  id          uuid primary key default gen_random_uuid(),
  email       text not null unique,
  name        text,
  created_at  timestamptz not null default now()
);

create table memberships (
  org_id      uuid not null references orgs(id),
  user_id     uuid not null references users(id),
  role        text not null check (role in ('admin', 'editor', 'approver', 'viewer')),
  primary key (org_id, user_id)
);

-- Routing targets for approvals ("legal", "product", "sales").
create table groups (
  org_id      uuid not null references orgs(id),
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  unique (org_id, name)
);

create table group_members (
  org_id      uuid not null references orgs(id),
  group_id    uuid not null references groups(id),
  user_id     uuid not null references users(id),
  primary key (group_id, user_id)
);

-- Maps the free-text `owner` field of a promise to a group: owner "legal" -> group Legal.
create table owner_routes (
  org_id      uuid not null references orgs(id),
  owner       text not null,
  group_id    uuid not null references groups(id),
  primary key (org_id, owner)
);

create table projects (
  org_id          uuid not null references orgs(id),
  id              uuid primary key default gen_random_uuid(),
  slug            text not null check (slug ~ '^[a-z0-9][a-z0-9._-]*$'),
  repo_url        text,
  default_branch  text not null default 'main',
  created_at      timestamptz not null default now(),
  unique (org_id, slug)
);

create table api_tokens (
  org_id        uuid not null references orgs(id),
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  kind          text not null check (kind in ('agent', 'ci', 'service')),
  prefix        text not null,                  -- first chars, shown in the UI
  token_hash    bytea not null unique,          -- sha-256 of the secret; the secret is shown once
  scopes        text[] not null,
  project_ids   uuid[],                         -- null = every project in the org
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

-- ---------------------------------------------------------------- promises

-- Stable identity. `slug` is PromiseRecord.id and is unique per org, so one promise can be
-- anchored in several repos. Retired promises are never deleted (audit).
create table promises (
  org_id       uuid not null references orgs(id),
  id           uuid primary key default gen_random_uuid(),
  slug         text not null check (slug ~ '^[a-z0-9][a-z0-9._-]*$'),
  status       text not null default 'active' check (status in ('active', 'retired')),
  current_rev  int not null default 1,
  created_at   timestamptz not null default now(),
  unique (org_id, slug)
);

-- Immutable business fields. Each edit adds a revision; nothing is updated in place.
create table promise_revisions (
  org_id        uuid not null references orgs(id),
  promise_id    uuid not null references promises(id),
  rev           int  not null,
  promise       text not null,                          -- PromiseRecord.promise
  value         jsonb,                                  -- PromiseRecord.value
  scope         jsonb,                                  -- PromiseRecord.scope
  source        text not null,                          -- PromiseRecord.source (rendered citation)
  severity      text not null check (severity in ('block', 'review', 'info')),
  enforce       boolean not null default false,
  owner         text,
  origin        text not null check (origin in ('web', 'repo', 'import', 'api')),
  approval_id   uuid,                                   -- set when the edit went through an approval
  content_hash  bytea not null,
  created_by    text not null,                          -- 'user:<id>' or 'token:<id>'
  created_at    timestamptz not null default now(),
  primary key (promise_id, rev),
  check (not enforce or severity = 'block')             -- same rule as the PROMISES.md validator
);

-- Provenance: which part of which source document a revision came from.
create table promise_sources (
  org_id              uuid not null references orgs(id),
  promise_id          uuid not null references promises(id),
  rev                 int  not null,
  source_document_id  uuid not null,
  locator             text,                             -- "§4.2", "clause 7.1"
  quote               text,                             -- exact text, may be sensitive
  quote_start         int,
  quote_end           int,
  primary key (promise_id, rev, source_document_id, locator)
);

-- Anchors are engineering-owned and per project. Append-only; highest rev per
-- (promise, project) is current. Mirrors PromiseRecord.anchors.
create table promise_anchors (
  org_id        uuid not null references orgs(id),
  promise_id    uuid not null references promises(id),
  project_id    uuid not null references projects(id),
  rev           int  not null,
  anchors       jsonb not null,
  confirmed     boolean not null default false,
  confirmed_by  text,                                   -- commit author of the PR that set confirmed: true
  repo_sha      text,                                   -- commit the anchors were read from
  created_at    timestamptz not null default now(),
  primary key (promise_id, project_id, rev)
);

-- ---------------------------------------------------------------- sources and imports

create table source_connections (
  org_id       uuid not null references orgs(id),
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('documents', 'accounts_csv', 'accounts_api', 'support')),
  name         text not null,
  config       jsonb not null default '{}',
  secret_ref   text,                                    -- pointer into the secret store, never the secret
  sensitivity  text not null default 'internal' check (sensitivity in ('public', 'internal', 'restricted')),
  visible_to   uuid[],                                  -- group ids; null = all members
  status       text not null default 'active' check (status in ('active', 'paused', 'error')),
  created_at   timestamptz not null default now()
);

create table accounts (
  org_id         uuid not null references orgs(id),
  id             uuid primary key default gen_random_uuid(),
  external_ref   text not null,                         -- id in the customer's CRM/billing system
  display_name   text,                                  -- optional; may be left null (opaque mode)
  attributes     jsonb not null default '{}',           -- {"plan":"annual","segment":"enterprise"}
  connection_id  uuid references source_connections(id),
  synced_at      timestamptz not null default now(),
  unique (org_id, external_ref)
);

create table source_documents (
  org_id         uuid not null references orgs(id),
  id             uuid primary key default gen_random_uuid(),
  connection_id  uuid references source_connections(id),
  title          text not null,
  kind           text not null check (kind in ('terms', 'policy', 'contract', 'dpa', 'sla', 'other')),
  uri            text,                                  -- public URL, if the source is public
  object_key     text,                                  -- encrypted blob key, if uploaded
  sha256         bytea not null,
  sensitivity    text not null default 'internal' check (sensitivity in ('public', 'internal', 'restricted')),
  account_id     uuid references accounts(id),          -- set for account-specific contracts
  effective_from date,
  effective_to   date,
  uploaded_by    uuid references users(id),
  created_at     timestamptz not null default now()
);

alter table promise_sources
  add constraint promise_sources_doc_fk foreign key (source_document_id) references source_documents(id);

create table imports (
  org_id              uuid not null references orgs(id),
  id                  uuid primary key default gen_random_uuid(),
  connection_id       uuid references source_connections(id),
  source_document_id  uuid references source_documents(id),
  extractor           text not null,                    -- 'manual', 'csv', or 'model:<model-id>'
  status              text not null default 'running' check (status in ('running', 'ready', 'failed')),
  stats               jsonb not null default '{}',
  started_at          timestamptz not null default now(),
  finished_at         timestamptz
);

-- What an importer proposes. Nothing here is served to the detector until a person confirms it.
create table import_candidates (
  org_id               uuid not null references orgs(id),
  id                   uuid primary key default gen_random_uuid(),
  import_id            uuid not null references imports(id),
  proposed             jsonb not null,                  -- promise, value, scope, source, suggested severity/owner
  locator              text,
  quote                text,
  confidence           numeric check (confidence between 0 and 1),
  state                text not null default 'proposed' check (state in ('proposed', 'confirmed', 'rejected', 'merged')),
  resolved_by          uuid references users(id),
  resolved_at          timestamptz,
  resulting_promise_id uuid references promises(id)
);

-- Account-specific facts that change what a promise means for one customer.
-- The population a promise applies to is NOT stored here: it is computed by matching
-- promise_revisions.scope against accounts.attributes. Only explicit rows live here.
create table promise_account_scope (
  org_id              uuid not null references orgs(id),
  promise_id          uuid not null references promises(id),
  account_id          uuid not null references accounts(id),
  kind                text not null check (kind in ('contract_term', 'commitment', 'exclusion')),
  value               jsonb,                            -- e.g. {"refund_window_days": 30}
  source_document_id  uuid references source_documents(id),
  locator             text,
  created_at          timestamptz not null default now(),
  primary key (promise_id, account_id, kind)
);

-- ---------------------------------------------------------------- findings and approvals

create table findings (
  org_id       uuid not null references orgs(id),
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references projects(id),
  pr_ref       text,                                    -- "owner/repo#912"
  head_sha     text,
  reported_by  text not null,                           -- 'token:<id>'
  via          text not null check (via in ('action', 'agent', 'cli')),
  impact       jsonb,                                   -- counts at the time (section 6); no account identities
  created_at   timestamptz not null default now()
);

create table finding_matches (
  org_id       uuid not null references orgs(id),
  finding_id   uuid not null references findings(id),
  promise_id   uuid not null references promises(id),
  promise_rev  int not null,
  reasons      jsonb not null,                          -- anchor kind/value and path only; never changed lines
  primary key (finding_id, promise_id)
);

create table approvals (
  org_id             uuid not null references orgs(id),
  id                 uuid primary key default gen_random_uuid(),
  kind               text not null check (kind in ('promise_change', 'exception', 'import_review', 'repo_edit')),
  finding_id         uuid references findings(id),
  promise_id         uuid references promises(id),
  summary            text not null,                     -- written by the agent or the importer
  proposed_change    jsonb,                             -- new promise fields, or an exception's expiry
  routed_group_id    uuid references groups(id),
  required_decisions int not null default 1,
  status             text not null default 'pending'
                       check (status in ('pending', 'approved', 'rejected', 'withdrawn', 'expired')),
  requested_by       text not null,
  requested_at       timestamptz not null default now(),
  expires_at         timestamptz,
  resolved_at        timestamptz
);

alter table promise_revisions
  add constraint promise_revisions_approval_fk foreign key (approval_id) references approvals(id);

create table approval_decisions (
  org_id       uuid not null references orgs(id),
  approval_id  uuid not null references approvals(id),
  user_id      uuid not null references users(id),
  decision     text not null check (decision in ('approve', 'reject')),
  note         text,
  decided_at   timestamptz not null default now(),
  primary key (approval_id, user_id)
);

create table notification_channels (
  org_id      uuid not null references orgs(id),
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('email', 'slack', 'webhook')),
  target      text not null,
  secret_ref  text,
  group_id    uuid references groups(id)
);

create table notifications (
  org_id       uuid not null references orgs(id),
  id           uuid primary key default gen_random_uuid(),
  approval_id  uuid not null references approvals(id),
  channel_id   uuid not null references notification_channels(id),
  kind         text not null check (kind in ('requested', 'reminder', 'escalated', 'decided')),
  status       text not null default 'queued' check (status in ('queued', 'sent', 'failed')),
  sent_at      timestamptz
);

-- ---------------------------------------------------------------- audit

-- Append-only, hash-chained per org: hash = sha256(prev_hash || canonical(row)).
create table audit_events (
  org_id        uuid not null references orgs(id),
  seq           bigint generated always as identity,
  at            timestamptz not null default now(),
  actor_kind    text not null check (actor_kind in ('user', 'token', 'system')),
  actor_id      text not null,
  action        text not null,                          -- 'promise.revised', 'approval.decided', ...
  subject_kind  text not null,
  subject_id    text not null,
  data          jsonb not null default '{}',
  prev_hash     bytea,
  hash          bytea not null,
  primary key (org_id, seq)
);

create function audit_events_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'audit_events is append-only';
end $$;

create trigger audit_events_no_update before update or delete on audit_events
  for each row execute function audit_events_immutable();

-- ---------------------------------------------------------------- indexes

create index on promise_revisions (org_id, promise_id, rev desc);
create index on promise_anchors (org_id, project_id, promise_id, rev desc);
create index on accounts using gin (attributes);
create index on findings (org_id, project_id, created_at desc);
create index on approvals (org_id, status, routed_group_id);
create index on audit_events (org_id, subject_kind, subject_id);

-- ---------------------------------------------------------------- row-level security

-- Every table with an org_id column gets the same policy. The application connects as a
-- non-owner role and runs `set local app.org_id = '<uuid>'` at the start of each
-- transaction; a connection that never sets it sees no rows.
do $$
declare t text;
begin
  for t in
    select c.table_name from information_schema.columns c
    where c.table_schema = 'public' and c.column_name = 'org_id'
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_isolation on %I using (org_id = current_org()) with check (org_id = current_org())', t);
  end loop;
end $$;

-- orgs is the tenant root: a session may only see its own org row.
alter table orgs enable row level security;
alter table orgs force row level security;
create policy tenant_isolation on orgs using (id = current_org()) with check (id = current_org());
