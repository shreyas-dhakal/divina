#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."

# Generate throwaway credentials and use a fresh Compose project on each run.
project="divina-load-$(openssl rand -hex 6)"
POSTGRES_PASSWORD=$(openssl rand -hex 32)
DIVINA_DB_PASSWORD=$(openssl rand -hex 32)
DIVINA_WEBHOOK_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
LOAD_WEBHOOK_SECRET=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
export POSTGRES_PASSWORD DIVINA_DB_PASSWORD DIVINA_WEBHOOK_ENCRYPTION_KEY LOAD_WEBHOOK_SECRET
export DIVINA_SERVER_IMAGE=divina/server:load-test
export DIVINA_EXTRACTION=off ANTHROPIC_API_KEY=

compose() {
  docker compose --env-file /dev/null -p "$project" \
    -f infra/compose/docker-compose.yml -f e2e/load/compose.yml "$@"
}

db() {
  compose exec -T postgres psql -X -U divina_admin -d divina -v ON_ERROR_STOP=1 -Atq "$@"
}

docker info --format 'Docker {{.ServerVersion}}, {{.Architecture}}, {{.NCPU}} CPUs, {{.MemTotal}} bytes RAM, {{.OperatingSystem}}'
compose config --quiet
trap 'compose down --volumes' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
compose build server
if ! compose up -d --no-build --wait --wait-timeout 120 server; then
  compose logs postgres migrate server
  exit 1
fi

LOAD_TOKEN=$(compose run --rm --no-deps -T migrate node dist/bootstrap.js load-test demo \
  admin,promises:read,promises:write,sync:write,approvals:request,findings:write 1)
LOAD_SESSION=$(db -c "
  with identity as (
    insert into users (email) values ('load-admin@example.test') returning id
  ), membership as (
    insert into memberships (org_id, user_id, role)
    select orgs.id, identity.id, 'admin' from orgs cross join identity where slug = 'load-test'
    returning org_id, user_id
  ), credential as (
    select org_id, user_id, 'dvs_' || org_id || '.' ||
      rtrim(translate(encode(gen_random_bytes(32), 'base64'), '+/', '-_'), '=') as bearer
    from membership
  ), session as (
    insert into approval_sessions (org_id, user_id, secret_hash, expires_at)
    select org_id, user_id, digest(bearer, 'sha256'), now() + interval '1 hour' from credential
    returning org_id, user_id
  )
  select bearer from credential join session using (org_id, user_id)
")
export LOAD_TOKEN LOAD_SESSION
compose run --rm --no-deps -T -e LOAD_TOKEN -e LOAD_SESSION -e LOAD_WEBHOOK_SECRET \
  k6 run /load/workload.js

# Delivery attempts can change job state during the run, so count persisted
# 'requested' jobs regardless of state and require one for every approval.
db -c "
  select 'Approvals: ' || count(*) from approvals
  union all select 'Webhook jobs: ' || count(*) from approval_webhook_jobs where kind = 'requested'
  union all select 'Findings: ' || count(*) from findings;
"
test "$(db -c "
  select count(*) > 0 and bool_and(j.id is not null)
  from approvals a left join approval_webhook_jobs j
    on j.org_id = a.org_id and j.approval_id = a.id and j.kind = 'requested'
")" = t || { echo 'Expected a requested webhook job for every approval' >&2; exit 1; }
