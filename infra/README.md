# Self-host Divina

The [hosted design](../docs/hosted/design.md#74-deployment-options-and-soc-2) uses the same server and web images for cloud and self-hosting. This Compose bundle gives one customer organisation its own Postgres 16 volume and keeps the API, web app and database on private Docker networks. Caddy is optional and is the only service that publishes host ports.

## Application contracts pending on main

This bundle targets M5. Main has a read-only catalogue and no `apps/server` at the time this bundle was written. Use it with a release that satisfies these contracts.

| Component | What the bundle expects |
| --- | --- |
| Server | A buildable private workspace named `@divina/server`. `node dist/main.js` reads `HOST`, `PORT` and `DATABASE_URL`, and serves unauthenticated readiness at `GET /healthz`. `DIVINA_DEPLOYMENT=self_hosted` selects and enforces one organisation with deployment `self_hosted` while retaining transaction-scoped RLS. These deployment settings still need to be confirmed against the server implementation. |
| Migration | `node dist/migrate.js` uses `DATABASE_URL`, applies the server's versioned migrations, tolerates retries, and exits successfully when the schema is current. Both compiled entry points and their migration assets must ship under `dist/`. [The design SQL](../docs/hosted/schema.sql) is a reference for the first migration. |
| Web | `@divina/web` enables Next.js `output: "standalone"` and sets `outputFileTracingRoot` to the workspace root, yielding `.next/standalone/apps/web/server.js`. The production app uses runtime `DIVINA_API_URL` for server-side requests and same-origin `/v1` for browser requests. The catalogue on main reads a local promises file. |
| Provisioning and imports | Follow the release's documented admin bootstrap and session configuration to create the first user, organisation and project. The bundle wires the applications and Postgres. Uploaded documents need a customer-managed object store and key management once the server's configuration is available. Leave uploads, model importers and external connectors disabled until configured. |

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
3. From `infra/compose`, validate the configuration. Build from a compatible source checkout, or set `DIVINA_SERVER_IMAGE` and `DIVINA_WEB_IMAGE` to matching immutable tags and use the pull command instead.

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
4. Confirm that `migrate` exited with code 0 and that the applications are healthy. For a configured TLS domain, run `curl -fsS "https://<your-domain>/healthz"` and open the site in your browser. Use `docker compose logs migrate server web` to investigate startup failures. Before accepting customer traffic, run the release's M1 conformance suite against this single-tenant deployment and verify client access.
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
- Keep the API on the dedicated `divina_app` role. In this bundle, the Postgres administrator owns migrations and runs backups and restores. The app role has table and sequence access via default privileges and cannot bypass RLS. If introducing a different schema owner or non-public schema, update the role grants as part of the migration.
- Restrict access to Compose secrets and database dumps. Avoid sharing rendered Compose output because it expands credentials. Enable disk and backup encryption, and protect object-store keys separately.
- Review identity and token scopes, configure token expiry and rotation, and restrict outbound connections. The default internal application and database networks keep application egress isolated. Add a controlled network path if the release needs a private identity provider, object store or importer endpoint.
- Monitor health, migration failures, backup success, certificate renewal and access logs. Keep bodies, tokens and sensitive decision summaries out of logs. Rehearse recovery before production use.

Divina does not claim SOC 2 Type I or Type II. Server licensing remains undecided.
