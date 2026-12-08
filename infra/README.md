# Self-host Divina

The [hosted design](../docs/hosted/design.md#74-deployment-options-and-soc-2) uses the same server and web images for cloud and self-hosting. This Compose bundle gives one customer organisation its own Postgres 16 volume and keeps the API, web app and database on private Docker networks. Caddy is optional and is the only service that publishes host ports.

## What the bundle runs

The migration and bootstrap commands use the owner connection, `DATABASE_ADMIN_URL`, assembled from `POSTGRES_PASSWORD`. The API uses `DATABASE_URL`, assembled from the separate `DIVINA_DB_PASSWORD` for the restricted `divina_app` login. The migrator includes the numbered SQL files and applies [the runtime grants](scripts/runtime-grants.sql) in the migration transaction on every run.

The web app defaults to the example catalogue packaged in its image. Enable the server-backed catalogue with `DIVINA_WEB_SOURCE=server`, the bootstrap slugs in `DIVINA_ORG` and `DIVINA_PROJECT`, and a separate `DIVINA_SESSION_SECRET` generated with `openssl rand -hex 32`. Serve it over HTTPS and paste an organization-wide admin token at `/login`, which the server exchanges for a human session. Bootstrap issues it with `promises:read,admin 1 org-wide`. Publishing, account import and token management require a human session. API clients use the Postgres-backed catalogue under `/v1` in either mode. Each stack has its own database, and the operator provisions its organisation explicitly with bootstrap. The server does not enforce a one-organisation limit.

## Installation

1. Install Docker Engine with the Compose v2 plugin on a dedicated host. Work from the root of a checkout containing this bundle. For Caddy, point the domain's A record (and AAAA if used) at the host, allow inbound TCP 80 and 443, and optionally allow UDP 443 for HTTP/3. Caddy needs outbound access to obtain and renew certificates.
2. Create the Compose environment file once. Generate two independent hex values for `POSTGRES_PASSWORD` and `DIVINA_DB_PASSWORD` (hex keeps them valid in connection URLs). Generate `DIVINA_WEBHOOK_ENCRYPTION_KEY` in a different format: the server requires exactly 32 bytes in unpadded base64url and rejects hex at startup. Set `DIVINA_DOMAIN` to your bare DNS name, such as `divina.example.com`, if using Caddy.

   ```sh
   umask 077
   cp -n infra/compose/.env.example infra/compose/.env
   openssl rand -hex 32                                         # POSTGRES_PASSWORD
   openssl rand -hex 32                                         # DIVINA_DB_PASSWORD
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '='           # DIVINA_WEBHOOK_ENCRYPTION_KEY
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

## Environment reference

| Variable | Service | Required | Notes |
| --- | --- | --- | --- |
| `POSTGRES_PASSWORD` | postgres, migrate | yes (`:?`) | Owner role `divina_admin`; used for migrations, bootstrap, backups. Never given to the API. |
| `DIVINA_DB_PASSWORD` | postgres, server | yes (`:?`) | Restricted `divina_app` login; the API's `DATABASE_URL` uses only this. |
| `DIVINA_WEBHOOK_ENCRYPTION_KEY` | server only | yes (`:?`) | 32 random bytes, unpadded base64url. Without it webhook secret configuration returns 503. Not read by migrate, web or Caddy, and the server does not log it. |
| `DIVINA_TRUST_PROXY` | server | no | Comma-separated IPs/CIDRs allowed to set `X-Forwarded-For`. Defaults to Caddy's fixed address `172.29.80.10`. |
| `DIVINA_DOMAIN` | proxy | with `--profile proxy` | Bare DNS name. Empty makes Caddy refuse its Caddyfile, so it fails closed. |
| `DIVINA_WEB_SOURCE`, `DIVINA_ORG`, `DIVINA_PROJECT` | web | for server mode | Web validates them at boot; `local` is the default. |
| `DIVINA_SESSION_SECRET` | web | for server mode, no default | At least 32 characters; the web app refuses to start in server mode without it. Generate with `openssl rand -hex 32`. |
| `DIVINA_COOKIE_SECURE` | web | no | Defaults to `true`. Caddy terminates TLS, so cookies stay `Secure`. Use `false` only for a plain-HTTP trial without the proxy (login cookies are otherwise dropped by browsers). |
| `DIVINA_EXTRACTION`, `ANTHROPIC_API_KEY` | server | no | Model extraction is off by default; the key is empty unless you set it. |

`PORT`, `HOST` and `NODE_ENV` are set in the images, and `DATABASE_ADMIN_URL`, `DATABASE_URL` and `DIVINA_SERVER_URL` are assembled by Compose. Other server tunables (`DIVINA_DB_STATEMENT_TIMEOUT_MS`, `DIVINA_DB_IDLE_TRANSACTION_TIMEOUT_MS`, `DIVINA_SOURCE_MAX_BYTES`, `DIVINA_EXTRACT_*`, `DIVINA_EXTRACTION_ALLOW_RESTRICTED`) keep the server's own defaults and are not wired through Compose. The web `DIVINA_PROMISES` override is for local mode only.

### Client addresses and the proxy

The server limits unauthenticated requests per remote address (900 a minute, including `/healthz`). Behind Caddy every connection arrives from Caddy, so the `application` network has a fixed subnet (`172.29.80.0/24`) and Caddy a fixed address (`172.29.80.10`), and the server trusts exactly that address and no other. Caddy overwrites `X-Forwarded-For` from untrusted clients with the real peer address, so a forged header from the Internet does not select a rate-limit bucket. Never set `DIVINA_TRUST_PROXY=true` or a whole subnet: any other container on the network could then choose its own bucket. If the subnet clashes with your host's networks, change both the subnet and the `ipv4_address` in `docker-compose.yml` and `DIVINA_TRUST_PROXY` together. An external proxy attached to the `application` network is not trusted by default; add its address to `DIVINA_TRUST_PROXY` (comma-separated) only if it overwrites `X-Forwarded-For` itself.

The default Compose web sign-in limit uses one shared bucket because the web service has no forwarded-address configuration. To apply limits per client in a custom deployment, set `DIVINA_TRUST_PROXY=true` in the web service environment only when its ingress controls the forwarding headers. The API receives sign-in requests from the web service, so include that service's fixed IP in the server's trusted address list for the API to use the forwarded client address.

### Rotating the webhook encryption key

The server supports one key only; it stores a version byte but no key identifier, and it cannot decrypt with an old key and re-encrypt with a new one. To rotate, put the new key in `.env`, restart the server, then re-enter every webhook signing secret through the routing endpoint (and rotate the receivers' copies). Secrets sealed with the old key will fail to open until re-entered, so webhook delivery for them is paused in the meantime. Do not lose or change the key by accident: restoring a backup needs the matching key. Keep the key with your secrets, not in database backups.

### Proxy limits and headers

Caddy sets HSTS (in the TLS site block only), `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy` and `Permissions-Policy`, removes the `Server` header, caps API request bodies at 128 KB (the server's own limit is 64 KiB, so the server still answers oversized bodies with its problem+json error) and web bodies at 1 MB, and sets header, body, write and idle timeouts. It does not set a Content-Security-Policy; the web app's own policy is unchanged. The Caddy admin endpoint is disabled and only `/v1`, `/healthz` and the web paths are proxied, so the server's other routes and any metrics are not reachable from outside.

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

1. Review the target release notes and rehearse with a recent backup. Record the current Compose project, source revision, image tags or digests and Postgres version. Secure a copy of the previous deployment configuration and credentials, including the webhook encryption key, and retain both previous application images. Keep the existing Postgres version and volume for this procedure. Schedule any Postgres major-version upgrade separately.
2. From the target release checkout root, select the existing `COMPOSE_PROJECT_NAME` if you customized it. Set `DIVINA_ENV_FILE` to the absolute path of a protected copy of the active environment file, then set `DIVINA_SERVER_IMAGE` and `DIVINA_WEB_IMAGE` in that copy to matching immutable references for the target release. Clear conflicting shell overrides and preserve database credentials and encryption keys. Use the same project and environment file for every command in the upgrade.

   ```sh
   export DIVINA_ENV_FILE=/absolute/path/to/target.env
   compose() {
     docker compose --env-file "$DIVINA_ENV_FILE" -f infra/compose/docker-compose.yml "$@"
   }
   compose config --quiet
   compose pull server web
   # For a source release, assign unique local tags and use this in place of pull:
   # compose build server web
   ```

3. In a maintenance window, close public and private ingress and pause all external writers and jobs. Stop the bundled app services and leave Postgres running. Capture the matching object data while writes are paused, if you use an object store. Run one upgrade at a time.

   ```sh
   compose --profile proxy stop proxy web server
   umask 077
   mkdir -p "$HOME/divina-backups"
   backup="$HOME/divina-backups/divina-before-upgrade-$(date -u +%Y%m%dT%H%M%SZ).dump"
   infra/scripts/upgrade.sh "$backup"
   ```

   The helper checks that the application, proxy and migrator are stopped and the target images are local. It uses [the backup script](scripts/backup.sh) to write a new dump, then runs the target server image's migrator with runtime grants against the running database. If backup fails, migration is skipped. If migration fails, the dump remains at the printed path and the migrator's output is in the terminal. Keep ingress closed and investigate or roll back before proceeding. Store the dump and associated configuration and objects securely.
4. After the helper succeeds, start the applications with the staged images. The explicit migration in step 3 is the prerequisite for this command. `--no-deps` leaves the running Postgres and the completed migration alone.

   ```sh
   compose up -d --no-deps --no-build --pull never --wait server web
   compose ps server web
   ```

   Check the API health endpoint, an authenticated catalogue read and the web UI via a private path before reopening ingress. If you use bundled Caddy, start it with `compose --profile proxy up -d --no-deps --wait proxy` while public traffic is still blocked, then verify HTTPS before admitting traffic. For an external proxy, coordinate the same checks and reopening with its operator.

### Roll back

Keep ingress closed and writers paused. Only reuse the live database if the release notes explicitly say the previous version supports its current schema. In that case, use the previous release's checkout, environment file and retained images with the same Compose project. Start and verify the previous server and web without running the migrator, as in step 4.

Otherwise, restore the pre-upgrade dump. This returns the database to the backup point. Preserve any writes since that point separately if traffic was reopened.

1. From the target checkout, run `compose --profile proxy down` as defined above to stop the failed deployment and release its fixed network subnet. Leave out `--volumes` to retain its database and Caddy volumes for diagnosis.
2. From the previous release checkout, use its saved environment file and retained application images. Follow [Back up and restore Postgres](#back-up-and-restore-postgres) with a new Compose project name and an empty volume. Restore the matching object data and keys if used. Reapply external proxy configuration or restore bundled Caddy state as needed for the replacement stack.
3. Start the previous release, repeat the API, client and web checks, and reopen ingress only after they succeed. Keep the pre-upgrade backup and failed deployment's volume until recovery is confirmed.

## Data boundary and hardening

The detector runs on developer machines or CI. The Divina API receives promise requests and, where enabled, finding metadata such as promise IDs, matched paths and anchors, PR references and decision summaries. Source files, diffs and changed lines stay with the developer or CI. The self-hosted server keeps its promise catalogue, account records, findings, approvals and audit history in the customer's database. Configured imports and notifications may contact external systems. Use a customer-controlled model endpoint or keep model extraction disabled. Caddy contacts a certificate authority for public TLS.

- Keep Docker and all image versions patched. Restrict host access, Docker socket access and inbound ports. Keep API, web and database ports unpublished.
- Keep the API on the dedicated `divina_app` role. In this bundle, the Postgres administrator owns migrations and runs backups and restores. The app role is subject to RLS and has explicit grants for the current schema. It has no access to `users` or migration history. Machine and human authentication use read access to their RLS-protected credential columns. Sync can append audit events, and existing events cannot be updated or deleted by the app role.
- Token Settings also needs to list token metadata, insert a new token with its hash, and update the revocation fields. The runtime cannot replace a stored hash, edit a token's scopes or delete token rows.
- The runtime authenticates against `approval_sessions` and reads the current role from `memberships`. The runtime can update the session hash, rotation time and revocation time. The migration owner's `issue_token_session` function issues sessions and provisions interim token identities. Keep the runtime database credentials private because these grants cover sensitive session operations.
- Restrict access to Compose secrets and database dumps. Avoid sharing rendered Compose output because it expands credentials. Enable disk and backup encryption, and protect object-store keys separately.
- Review identity and token scopes, configure token expiry and rotation, and restrict outbound connections. The database and shared application networks are internal. The API also joins an egress network for configured outbound HTTPS webhooks and document fetches. Restrict outbound destinations using your host or network policy.
- Monitor health, migration failures, backup success, certificate renewal and access logs. Keep bodies, tokens and sensitive decision summaries out of logs. Rehearse recovery before production use.

Divina does not claim SOC 2 Type I or Type II. The server, importers and web app are licensed AGPL-3.0-only (see the repository README).

### Check application container hardening

From the checkout root, run `infra/scripts/check-compose-hardening.sh` with Docker Engine, Docker Compose v2, OpenSSL and the bundle's application subnet free. The script builds the server and web images and starts a disposable private Compose stack with temporary credentials and no proxy. It requires a successful migration, healthy applications, a non-root user, a read-only root filesystem, all capabilities dropped and `no-new-privileges` on the application containers. It also checks the running API and web processes through `/proc`. Postgres and the optional Caddy proxy have separate runtime requirements and are outside these hardening assertions. The script removes its project, data volume and tagged images on exit. CI runs the same check.

The private-stack hardening check passed locally on arm64 using Docker 29.5.2 and Compose 5.5.1 on 2026-12-06.

For audit history that can be checked independently of the database owner, run the [external checkpoint command](../apps/server/README.md#external-audit-checkpoints) with a separate key and off-host checkpoint storage.

## Verified on

Local macOS on Apple Silicon (arm64), Docker 29.5.2 and Compose 5.5.1 against a Colima VM (Ubuntu 24.04, 4 CPUs, 5.8 GiB, `vz`). Run on 2026-12-04 with throwaway secrets that were deleted afterwards.

Ran, and passed:

- `docker compose config` with and without `--profile proxy`: renders with no warnings. With `DIVINA_WEBHOOK_ENCRYPTION_KEY` removed it fails with the `:?` message.
- `docker compose build server web`: both images built on the first attempt (about 410 MB and 404 MB). Both run as the non-root `node` user and define a healthcheck.
- `docker compose up -d --no-build --wait` (private stack): `migrate` exits 0, `postgres`, `server` and `web` report healthy. Only the proxy publishes host ports; Postgres, the server and the web app have no host mapping.
- The documented bootstrap command (`node dist/bootstrap.js acme web ...`) issued an org, a project and a token. Against the running API: `/healthz` 200; a missing token and a bad token both 401; publishing a promise 201; reading it back and exporting it 200. The API sends `X-Content-Type-Options: nosniff` and none of `X-Powered-By`, `Server` or a version header.
- `--profile proxy` (Caddy, `DIVINA_DOMAIN=localhost`, Caddy's internal CA): healthy; HTTP redirects to HTTPS with 308; `/healthz` and the web catalogue (`/promises`) work through the proxy. The response carries HSTS, a restrictive Content-Security-Policy on the API, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and a Permissions-Policy, with the `Server` header removed. Caddy loaded the shipped Caddyfile without error.
- Rate limiting and `X-Forwarded-For`: 1,100 bad-token requests through Caddy, each with a different forged `X-Forwarded-For`, returned 401 for the first 900 and 429 from request 901. The same burst sent straight to the server from the web container (not the trusted proxy address) behaved identically. So a forged header is ignored both through the proxy and from an untrusted peer, and the limit applies to the real client address. While a bucket is spent, a legitimate token from the same address also gets 429 until the window rolls over: this is per-address limiting, and clients behind one NAT share a bucket.
- Backup and restore: `backup.sh` produced a 180 KB archive (mode 600). `restore.sh` restored it into a second project with its own empty volume. Row counts matched the original exactly (1 promise, 1 revision, 4 audit events, 1 token, 10 migrations), the promise content survived, and `verify_audit_chain` returned true on both the original and the restored copy.
- Teardown with `docker compose down -v` left no containers or volumes behind.
- Host-side, from before: the key-format checks against the server's `webhookEncryptionKey`, and `trustProxy` through Fastify's `inject`.

On 2026-12-06, a separate disposable arm64 Colima rehearsal used synthetic data and retagged copies of the local app images. The helper refused to run with active services or overwrite a dump, kept the backup after a forced migration failure, and completed a successful migration. The apps restarted healthy. Restoring the dump into a fresh Compose project recovered a test row as it was before the upgrade.

Not verified:

- TLS with a real domain and a public certificate (ACME). The run used `localhost` and Caddy's internal CA.
- Runtime deployment on amd64.
- An upgrade between distinct releases on a self-hosted deployment, and the maintenance and webhook delivery timers running in the container over time.
- Live webhook delivery to a real receiver (the SSRF guard forbids local targets).
- Behaviour under load, and image vulnerability scanning.
- `shellcheck` and `hadolint` are not installed.
