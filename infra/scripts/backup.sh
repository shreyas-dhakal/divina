#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  printf 'Usage: %s BACKUP.dump\n' "$0" >&2
  exit 2
fi

case "$1" in
  /*) destination=$1 ;;
  *) destination=$PWD/$1 ;;
esac
if [ -e "$destination" ] || [ -L "$destination" ]; then
  printf 'Backup path already exists: %s\n' "$destination" >&2
  exit 1
fi
compose_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../compose" && pwd)
env_file=${DIVINA_ENV_FILE:-"$compose_dir/.env"}

umask 077
temporary=$(mktemp "${destination}.tmp.XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
trap 'exit 1' HUP INT TERM

docker compose --env-file "$env_file" -f "$compose_dir/docker-compose.yml" \
  exec -T postgres sh -eu -c '
    export PGPASSWORD="$POSTGRES_PASSWORD"
    exec pg_dump --host=127.0.0.1 --username="$POSTGRES_USER" \
      --dbname="$POSTGRES_DB" --format=custom --no-password
  ' > "$temporary"

# Link within the same filesystem so a failed dump never leaves a partial destination.
ln "$temporary" "$destination"
