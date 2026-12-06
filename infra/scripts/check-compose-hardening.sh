#!/usr/bin/env bash
set -euo pipefail

infra_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
project="divina-hardening-$(openssl rand -hex 6)"
POSTGRES_PASSWORD=$(openssl rand -hex 32)
DIVINA_DB_PASSWORD=$(openssl rand -hex 32)
DIVINA_WEBHOOK_ENCRYPTION_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
export POSTGRES_PASSWORD DIVINA_DB_PASSWORD DIVINA_WEBHOOK_ENCRYPTION_KEY
export DIVINA_SERVER_IMAGE="divina/server:$project"
export DIVINA_WEB_IMAGE="divina/web:$project"
export DIVINA_WEB_SOURCE=local DIVINA_ORG= DIVINA_PROJECT= DIVINA_SESSION_SECRET=
export DIVINA_COOKIE_SECURE=true DIVINA_TRUST_PROXY=172.29.80.10
export DIVINA_EXTRACTION=off ANTHROPIC_API_KEY= COMPOSE_PROFILES=
compose=(docker compose --env-file /dev/null -f "$infra_dir/compose/docker-compose.yml" -p "$project")

cleanup() {
  local result=$?
  if (( result != 0 )); then "${compose[@]}" ps --all || true; fi
  "${compose[@]}" down --volumes --remove-orphans || result=1
  for image in "$DIVINA_SERVER_IMAGE" "$DIVINA_WEB_IMAGE"; do
    if docker image inspect "$image" >/dev/null 2>&1; then docker image rm "$image" || result=1; fi
  done
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${compose[@]}" build server web
"${compose[@]}" up --detach --no-build --wait --wait-timeout 120

assert_equal() {
  if [[ "$2" != "$3" ]]; then
    echo "$1: expected '$3', got '$2'" >&2
    exit 1
  fi
}

for service in migrate server web; do
  container=$("${compose[@]}" ps --all --quiet "$service")
  assert_equal "$service image user" "$(docker inspect -f '{{.Config.User}}' "$container")" node
  assert_equal "$service privileged mode" "$(docker inspect -f '{{.HostConfig.Privileged}}' "$container")" false
  assert_equal "$service read-only rootfs" "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$container")" true
  assert_equal "$service capability drops" "$(docker inspect -f '{{join .HostConfig.CapDrop ","}}' "$container")" ALL
  assert_equal "$service capability additions" "$(docker inspect -f '{{join .HostConfig.CapAdd ","}}' "$container")" ""
  assert_equal "$service security options" "$(docker inspect -f '{{join .HostConfig.SecurityOpt ","}}' "$container")" no-new-privileges:true
done

migrate=$("${compose[@]}" ps --all --quiet migrate)
assert_equal "migrator exit" "$(docker inspect -f '{{.State.Status}}:{{.State.ExitCode}}' "$migrate")" exited:0
for service in server web; do
  "${compose[@]}" exec -T "$service" cat /proc/1/status /proc/1/mountinfo | awk '
    $1 == "Uid:" { uid = $2 != 0 && $3 != 0 }
    $1 == "NoNewPrivs:" { nnp = $2 == 1 }
    /^Cap(Inh|Prm|Eff|Bnd|Amb):/ && $2 ~ /^0+$/ { zero_caps++ }
    $5 == "/" && $6 ~ /(^|,)ro(,|$)/ { ro = 1 }
    END { exit !(uid && nnp && zero_caps == 5 && ro) }
  ' || { echo "$service failed live process hardening checks" >&2; exit 1; }
done
echo "Compose hardening verified for migrate, server and web"
