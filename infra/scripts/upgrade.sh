#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  printf 'Usage: %s BACKUP.dump\n' "$0" >&2
  exit 2
fi

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
compose_dir=$script_dir/../compose
env_file=${DIVINA_ENV_FILE:-"$compose_dir/.env"}

compose() {
  docker compose --env-file "$env_file" -f "$compose_dir/docker-compose.yml" --profile proxy "$@"
}

active=$(compose ps --all --services --status running --status restarting --status paused \
  proxy web server migrate)
if [ -n "$active" ]; then
  printf 'Stop the listed services before backing up and migrating:\n%s\n' "$active" >&2
  exit 1
fi

# Both application images must be staged before any schema change.
images=$(compose config --images server web)
printf '%s\n' "$images" | while IFS= read -r image; do
  docker image inspect "$image" >/dev/null || exit 1
done

"$script_dir/backup.sh" "$1"
printf 'Pre-upgrade database backup saved to %s\n' "$1"

# Run the target release's migrator against the existing Postgres container.
compose run --rm --no-deps --pull never -T migrate
printf 'Migration succeeded. Start and verify server and web before reopening ingress.\n'
