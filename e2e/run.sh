#!/bin/sh
# Runs the end-to-end verification against the real server. Needs Postgres 16+ and a login
# that may create databases and roles. Usage: pnpm build && e2e/run.sh
set -eu
cd "$(dirname "$0")/.."
: "${DATABASE_URL:=postgres://$(whoami)@localhost:5432/postgres}"
export DATABASE_URL
exec node e2e/run.mjs "$@"
