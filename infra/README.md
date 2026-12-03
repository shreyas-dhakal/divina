# Self-host Divina

The [hosted design](../docs/hosted/design.md#74-deployment-options-and-soc-2) uses the same server and web images for cloud and self-hosting. This Compose bundle gives one customer organisation its own Postgres 16 volume and keeps the API, web app and database on private Docker networks. Caddy is optional and is the only service that publishes host ports.

## What the bundle runs

The migration and bootstrap commands use the owner connection, `DATABASE_ADMIN_URL`, assembled from `POSTGRES_PASSWORD`. The API uses `DATABASE_URL`, assembled from the separate `DIVINA_DB_PASSWORD` for the restricted `divina_app` login. The migrator includes the numbered SQL files and applies [the runtime grants](scripts/runtime-grants.sql) in the migration transaction on every run.

The web app defaults to the example catalogue packaged in its image. Enable the server-backed catalogue with `DIVINA_WEB_SOURCE=server`, the bootstrap slugs in `DIVINA_ORG` and `DIVINA_PROJECT`, and a separate `DIVINA_SESSION_SECRET` generated with `openssl rand -hex 32`. Serve it over HTTPS and paste a project-scoped admin token at `/login`. Bootstrap can issue this token with `promises:read,admin`. API clients use the Postgres-backed catalogue under `/v1` in either mode. Each stack has its own database, and the operator provisions its organisation explicitly with bootstrap. The server does not enforce a one-organisation limit.

## Installation

1. Install Docker Engine with the Compose v2 plugin on a dedicated host. Work from the root of a checkout containing this bundle. For Caddy, point the domain's A record (and AAAA if used) at the host, allow inbound TCP 80 and 443, and optionally allow UDP 443 for HTTP/3. Caddy needs outbound access to obtain and renew certificates.
2. Create the Compose environment file once. Generate two independent values and paste them into `POSTGRES_PASSWORD` and `DIVINA_DB_PASSWORD`. Use hex so the values work in connection URLs. Set `DIVINA_DOMAIN` to your bare DNS name, such as `divina.example.com`, if using Caddy.

   ```sh
   umask 077
   cp -n infra/compose/.env.example infra/compose/.env
   openssl rand -hex 32
   openssl rand -hex 32
   ```

   Keep `.env` private and out of version control. The passwords initialize the volume on its first boot. Changing only `.env` on an initialized volume will break connections. Rotate the roles' passwords in Postgres and update `.env` together during a maintenance window.
3. From `infra/compose`, validate the configuration. Build from the source checkout, or set `DIVINA_SERVER_IMAGE` and `DIVINA_WEB_IMAGE` to matching immutable tags and use the pull command instead.

   ```sh
   cd infra/compose
   docker compose --profile proxy config --quiet
   docker compose build server web
   # For prebuilt images, use this in place of build:
   # docker compose pull server web
   docker compose --profile proxy up -d --no-build --wait
   docker compose --profile proxy ps --all
   ```

   Omit `--profile proxy` for a private stack. For an existing TLS proxy, attach its container to the Compose `application` network (default name `divina_application`) using its persistent configuration. Forward `/v1` and its descendants and `/healthz` to `server:8080`, preserving the request path, and forward other paths to `web:3000`. Leave that proxy on its own ingress network as well.
4. Confirm that `migrate` exited with code 0 and that the applications are healthy. Use `docker compose logs migrate server web` to investigate startup failures. From `infra/compose`, create an organisation and project and issue a project-scoped token. Replace the example slugs and domain with yours.

   ```sh
   DIVINA_TOKEN=$(docker compose run --rm --no-deps migrate node dist/bootstrap.js acme web promises:read 7)
   curl -fsS https://divina.example.com/healthz
   curl -fsS -H "Authorization: Bearer $DIVINA_TOKEN" \
     https://divina.example.com/v1/orgs/acme/projects/web/promises
   ```

   Bootstrap prints the token once. Store it in your secret manager. A new project starts with an empty promises list.
5. Point your CLI, MCP client or CI at the stack. Set `store: "remote"` and `remote.url` to your HTTPS origin in `divina.json`, along with `remote.org` and `remote.project`. Provide the scoped token through `DIVINA_TOKEN` in your client environment or CI secret store.

## Back up and restore Postgres

Run from the checkout root. Both scripts use `infra/compose/.env` by default. Set `DIVINA_ENV_FILE` to an absolute path to use another environment file. Use `COMPOSE_PROJECT_NAME` to target a differently named stack.

```sh
umask 077
mkdir -p "$HOME/divina-backups"
infra/scripts/backup.sh "$HOME/divina-backups/divina-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

The backup is a consistent custom-format logical dump of the `divina` database, including its migration history. The script uses the administrative role so forced RLS does not omit rows. Store encrypted copies off-host with controlled access and retention. Separately back up your deployment configuration and credentials, plus the private object store and required keys if in use.

Restore into a fresh project or replacement host with an empty database volume. Start only Postgres so its entrypoint can create the required roles without running the Divina migrations. The archive restores schema and data together in a single transaction. Treat the archive as privileged input and restore only backups you trust.

```sh
export COMPOSE_PROJECT_NAME=divina-restore
docker compose --env-file infra/compose/.env -f infra/compose/docker-compose.yml up -d --wait postgres
infra/scripts/restore.sh "$HOME/divina-backups/<backup>.dump"
```

Start the restored stack with the release matching the backup. Reapply any external configuration, check health, check representative records and access permissions, and verify audit integrity with the release's tooling when available. For a rehearsal, leave the proxy profile off so the restore project does not contend with production on ports 80 and 443. Schedule restore rehearsals and record how long recovery takes.

## Upgrade

1. Review release notes and migration compatibility. Rehearse with a recent backup and record the current app image tags, database version and configuration.
2. Stage both images from the same release and update the environment file. For a source build, set unique image tags for this version before building so the previous images stay available.
3. In a maintenance window, stop ingress and all writers. For example, run `docker compose --profile proxy stop proxy web server` from `infra/compose`. Take a fresh Postgres backup and capture any corresponding object data before migrating.
4. Run `docker compose --profile proxy up -d --no-build --wait`. The one-shot migrator runs before the API starts. Check its exit status and logs, then verify the API, UI and client read path before reopening traffic. For a separately managed proxy, coordinate reopening with its operator.
5. If the upgrade fails, keep traffic closed. Use the previous application images with the prior schema only if documented compatible. Otherwise restore the pre-upgrade dump into a fresh volume and bring up the previous release with its matching configuration and objects. Keep the old volume for diagnosis. Plan a Postgres major-version upgrade separately using a supported database upgrade or dump/restore procedure.

## Data boundary and hardening

The detector runs on developer machines or CI. The Divina API receives promise requests and, where enabled, finding metadata such as promise IDs, matched paths and anchors, PR references and decision summaries. Source files, diffs and changed lines stay with the developer or CI. The self-hosted server keeps its promise catalogue, account records, findings, approvals and audit history in the customer's database. Configured imports and notifications may contact external systems. Use a customer-controlled model endpoint or keep model extraction disabled. Caddy contacts a certificate authority for public TLS.

- Keep Docker and all image versions patched. Restrict host access, Docker socket access and inbound ports. Keep API, web and database ports unpublished.
- Keep the API on the dedicated `divina_app` role. In this bundle, the Postgres administrator owns migrations and runs backups and restores. The app role is subject to RLS and has explicit grants for the current schema. It has no access to `users` or migration history. Machine and human authentication use read access to their RLS-protected credential columns. Sync can append audit events, and existing events cannot be updated or deleted by the app role.
- Token Settings also needs to list token metadata, insert a new token with its hash, and update the revocation fields. The runtime cannot replace a stored hash, edit a token's scopes or delete token rows.
- Human authentication currently reads `approval_sessions.org_id`, `user_id`, `secret_hash`, `revoked_at` and `expires_at` and joins `memberships` for the role. The runtime has read privileges for those columns and cannot issue, change or delete sessions. Removing direct session reads requires a migration and a change to `authenticateHuman` in `apps/server/src/audit.ts`. Use an owner-owned `SECURITY DEFINER` lookup with a fixed search path that checks the candidate org against the transaction tenant, matches the supplied hash for an unrevoked, unexpired session, joins the membership on both org and user, and returns only org ID, user ID and role. Revoke public execution and direct runtime reads of `approval_sessions`, and grant runtime execution of this lookup alone.
- Restrict access to Compose secrets and database dumps. Avoid sharing rendered Compose output because it expands credentials. Enable disk and backup encryption, and protect object-store keys separately.
- Review identity and token scopes, configure token expiry and rotation, and restrict outbound connections. The database and shared application networks are internal. The API also joins an egress network for configured outbound HTTPS webhooks and document fetches. Restrict outbound destinations using your host or network policy.
- Monitor health, migration failures, backup success, certificate renewal and access logs. Keep bodies, tokens and sensitive decision summaries out of logs. Rehearse recovery before production use.

Divina does not claim SOC 2 Type I or Type II. Server licensing remains undecided.

## Verified on

Local macOS with Node 26.12.0, pnpm 12.25.1, PostgreSQL 18.4 and Docker Compose
5.5.1.

- Ran `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck` and
  `pnpm test` with PostgreSQL enabled for the server tests. The API suites use
  the same SQL grants as the bundle.
- Ran `docker compose config --quiet` with throwaway settings, with and without
  the Caddy profile, and checked the three shell scripts with `sh -n`.
- Ran the server Dockerfile's pnpm build and deploy commands and the web
  Dockerfile's standalone Next.js build in separate local build contexts.
- Ran `init-postgres.sh` against a scratch database, applied all eight migrations
  twice with the packaged CLI and `DATABASE_ADMIN_URL`, and checked the
  runtime grants. Ran bootstrap, served the API with `DATABASE_URL`, and got
  HTTP 200 from `/healthz` and an authenticated promises request. The local
  standalone web bundle returned HTTP 200 from `/` and `/promises` in local
  mode and from `/login` and authenticated `/settings/tokens` in server mode.
- Ran local `pg_dump --format=custom` and `pg_restore --single-transaction`
  and checked that the restored scratch database contained the bootstrap token
  record.

`docker info` could not reach the Docker daemon. Docker image builds, Compose
startup and teardown, Caddy routing, and the Docker backup and restore scripts
remain unverified.
