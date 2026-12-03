#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  printf 'Usage: %s BACKUP.dump\n' "$0" >&2
  exit 2
fi
if [ ! -f "$1" ] || [ ! -s "$1" ]; then
  printf 'Backup must be a non-empty file: %s\n' "$1" >&2
  exit 1
fi
compose_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../compose" && pwd)
env_file=${DIVINA_ENV_FILE:-"$compose_dir/.env"}

docker compose --env-file "$env_file" -f "$compose_dir/docker-compose.yml" \
  exec -T postgres sh -eu -c '
    export PGPASSWORD="$POSTGRES_PASSWORD"
    exec pg_restore --host=127.0.0.1 --username="$POSTGRES_USER" \
      --dbname="$POSTGRES_DB" --no-password --exit-on-error --single-transaction
  ' < "$1"
