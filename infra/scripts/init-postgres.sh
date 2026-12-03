#!/bin/sh
# The official Postgres entrypoint runs this only when initializing an empty volume.
set -eu

printf '%s\n' \
  '\getenv app_password DIVINA_DB_PASSWORD' \
  "CREATE ROLE divina_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;" \
  'REVOKE CREATE ON SCHEMA public FROM PUBLIC;' \
  'GRANT USAGE ON SCHEMA public TO divina_app;' \
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO divina_app;' \
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO divina_app;' |
  psql --no-psqlrc --set=ON_ERROR_STOP=1 --username="$POSTGRES_USER" \
    --dbname="$POSTGRES_DB" --single-transaction --file=-
