# Self-host release v1

Status: implemented. Owner: `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `apps/web/Dockerfile`, `apps/web/nginx.conf`, `docker-compose.yml`, `deploy/self-host/`, `deploy/coolify.yaml`, `deploy/coolify-provision.ts`, `.github/workflows/release.yml`.

## Purpose

Run the whole of Ironside with Docker Compose, without a Node toolchain on the host: from source for local use, or from published, versioned images on a server. This spec covers the images, the Compose definitions, what happens at boot, and how a release is built, verified and published. Operator instructions are in `docs/self-hosting.md`.

## Deployment definitions

| File | Use | Application images |
|---|---|---|
| `docker-compose.yml` | Local stack with fixed development credentials | Built from source |
| `deploy/self-host/compose.yaml` | Generic single-host server install | Published, exact version |
| `deploy/coolify.yaml` | Coolify service template (runbook: `docs/coolify.md`) | Published, exact version |

Each runs four infrastructure services (Postgres, ClickHouse, Redis, MinIO) and three application services (`api`, `worker`, `web`). All three pass `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS` (default `true`) to both `api` and `worker`, which must agree on it; managed instances set it to `false` (`spec/scheduled-export-v1.md` and `spec/langfuse-importer-v1.md`, "Private addresses"). None of the files uses `env_file`, so Compose gives a container only the variables its file names, and a new setting must be listed in all three. The application services are stateless; all state is in the infrastructure services. Services reach each other on the Compose network by service name and container port (`postgres:5432`, `clickhouse:8123`, `redis:6379`, `minio:9000`, `api:8788`).

## Images

- `api` and `worker` (`node:24-slim`, pnpm 10.33.0 through corepack) build in two stages. The build stage copies the workspace manifests, root `tsconfig.json`/`tsconfig.base.json`, `packages/` and `apps/`, then runs `pnpm install --frozen-lockfile` and `pnpm build` (`pnpm -r --sort build`, dependency order). The runtime stage copies the same workspace files so pnpm can resolve workspace packages, runs `pnpm install --frozen-lockfile --prod` (no devDependencies, no `tsc`), and copies in the built `dist/` of `shared`, `db`, `clickhouse`, `queue`, `storage`, `mappers`, `pricing` and the app. `--frozen-lockfile` makes a build fail rather than resolve versions other than the committed lockfile. The worker's install runs inside the image so the DuckDB native binding matches the image platform.
- `web` builds only `@ironside/shared` and `@ironside/web` and serves the static bundle from `nginx:1.27-alpine`.
- `.dockerignore` keeps `node_modules/`, build output, `.env`/`.env.local` and `.git/` out of the build context.
- Image health checks: `api` fetches `http://127.0.0.1:8788/health`; `worker` fetches its metrics listener on `METRICS_PORT` (default 9464), sending `Bearer $METRICS_TOKEN` when set; `web` fetches `/health`, which nginx proxies to the API, so `web` is healthy only while the API answers.

## Web proxy

`apps/web/nginx.conf` proxies `/api/`, `/health` and `/v1/` (OTLP) to `http://api:8788` and serves `index.html` for every other path so client-side routes work on direct navigation. The SPA has no routes under `/v1`, so the OTLP location cannot shadow one. The proxy overwrites `X-Forwarded-For` and `X-Real-IP` with the connecting address rather than passing client-supplied values through; this is what makes `AUTH_TRUST_PROXY=true` safe when this nginx is the API's only ingress.

The bundle calls the API with relative paths. `VITE_API_URL` is a build-time Vite variable, so leaving it unset keeps one image valid for any host; the same-origin setup matches the dev server's proxy in `apps/web/vite.config.ts`. Runtime viewer settings such as `IRONSIDE_RUBRIST_URL` come from the API (`GET /api/v1/viewer-config`), not the bundle.

## Boot

Every `api` and `worker` start applies pending Postgres and ClickHouse migrations and ensures the raw-event bucket exists (`apps/api/src/index.ts`, `apps/worker/src/index.ts`). There is no separate migration job or init container.

- Migrations are numbered, append-only and checksummed. A process refuses to start when an applied migration's file has changed or when the database has a migration the release does not know (a downgrade). Postgres applies all pending migrations in one transaction under an advisory lock; ClickHouse statements must be safe to repeat because `api` and `worker` can run them at the same time. Rules and the upgrade procedure: `docs/schema-migrations.md`.
- Installations created with 0.3.0 or later upgrade in place. 0.1.0 and 0.2.0 used earlier baselines and cannot be upgraded.
- `ensureBucket` (`packages/storage/src/index.ts`) checks the bucket and creates it when missing. `api` and `worker` start concurrently and can both attempt the create, so a `BucketAlreadyOwnedByYou` or `BucketAlreadyExists` response counts as success.

## Local stack

`docker-compose.yml` builds the three application images from the checkout (`docker compose up -d --build`).

- Infrastructure uses fixed development credentials (`ironside`/`ironside`, MinIO `ironside123`), so every published port binds to `127.0.0.1`: Postgres `5433`, ClickHouse `8123` and `9000`, Redis `6380`, MinIO `9010` (S3) and `9011` (console). The offsets let the stack run beside a local Rubrist (Postgres `5432`) and keep ClickHouse's native port off MinIO's default `9000`.
- `api` (`8788`) and `web` (`8080`) bind to `IRONSIDE_BIND_ADDRESS`, default `127.0.0.1`. Infrastructure ports are never widened, because Docker-published ports bypass host firewalls such as ufw on Linux. The worker's metrics port is not published.
- `api` and `worker` depend on all four infrastructure services with `condition: service_healthy`; `web` starts after `api`.
- `api` sets `WEB_ORIGINS=http://localhost:8080` and `AUTH_INSECURE_COOKIES=true` (the latter overridable), because the stack is plain HTTP on localhost.
- Postgres, ClickHouse and MinIO persist in the `pgdata`, `chdata` and `miniodata` volumes; Redis is not persisted. ClickHouse mounts `docker/clickhouse-backups.xml` to enable native `BACKUP`/`RESTORE`.
- Worker retention and recovery settings default to the values in `docs/self-hosting.md`; raw event retention is on (`RAW_RETENTION_EXECUTION_ENABLED=true`, see `spec/raw-retention-intents-v1.md`).

First run: once the containers are healthy, `docker compose exec api node apps/api/dist/src/scripts/owner-setup.js` prints a one-time `ironside_setup_...` code for `/setup`; the owner then creates a project, whose Ingest credential is shown once (`spec/owner-auth-v1.md`, `spec/project-session-routing-v1.md`). Clients send data to the API directly on `8788` or through `web` on `8080` (`/api/...` for native and LangFuse-compatible ingest, `/v1/...` for OTLP).

## Single-host release bundle

`deploy/self-host/compose.yaml` is the platform-neutral bundle for a Linux host with Docker Engine and Compose v2.

- Images are exact: `ghcr.io/luka-zivkovic/ironside-{web,api,worker}:${IRONSIDE_VERSION}`, `postgres:16.15-alpine`, `clickhouse/clickhouse-server:25.3.14.14-alpine`, `redis:7.4.7-alpine` and MinIO as Chainguard's build of `RELEASE.2026-09-22T19-25-18Z` pinned by digest (`cgr.dev/chainguard/minio@sha256:…`). MinIO no longer publishes public images. The MinIO service runs as root (`user: "0"`), as the official image did, because the Chainguard image's default user cannot write a data volume the official image created.
- Compose refuses to render without `IRONSIDE_VERSION`, `IRONSIDE_POSTGRES_PASSWORD`, `IRONSIDE_CLICKHOUSE_PASSWORD`, `IRONSIDE_REDIS_PASSWORD`, `IRONSIDE_MINIO_PASSWORD`, `IRONSIDE_METRICS_TOKEN` and `IRONSIDE_ENCRYPTION_SECRET`.
- Only `web` publishes a port: `${IRONSIDE_BIND_ADDRESS:-127.0.0.1}:${IRONSIDE_PORT:-8080}`. `api` gets `WEB_ORIGINS` from `IRONSIDE_PUBLIC_URL` (default `http://localhost:8080`), `AUTH_INSECURE_COOKIES` from `IRONSIDE_AUTH_INSECURE_COOKIES` (default `true`; set `false` behind TLS), and `AUTH_TRUST_PROXY=true` because the bundled nginx is its only ingress.
- Redis requires a password and uses append-only persistence. All four stores persist in named volumes. Services restart `unless-stopped`; `api` and `worker` run with an init process; `web` waits for a healthy `api`, and `api`/`worker` wait for healthy infrastructure. The worker health check authenticates to its metrics listener with the metrics token.
- The worker reads `IRONSIDE_RAW_RETENTION_ENABLED`, falling back to `RAW_RETENTION_EXECUTION_ENABLED`, default `true`.
- `api` and `worker` read `IRONSIDE_ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS`, falling back to `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS`, default `true`. An empty value counts as unset at both levels.
- `compose.yaml.sha256` holds the bundle's SHA-256, checked by the release workflow. The bundle is release-owned; operator additions go in `compose.override.yaml`. The separate `trustctl` CLI installs and updates this bundle; it is not an Ironside runtime component (`docs/self-hosting.md`).

`deploy/coolify.yaml` runs the same published images with Coolify-generated secrets and `AUTH_INSECURE_COOKIES=false`. Coolify and trustctl installations are independent: Coolify does not adopt a trustctl installation, and trustctl does not update a Coolify service.

Each Coolify container has a memory and a CPU limit (`deploy.resources.limits`) from `IRONSIDE_<CONTAINER>_MEMORY_LIMIT` and `IRONSIDE_<CONTAINER>_CPU_LIMIT`, so instances sharing a server cannot starve each other. The defaults suit a small instance; the variables and what to raise first are in `docs/coolify.md`, "Resource limits". ClickHouse and Redis stay below their own limit so they refuse work instead of being killed: ClickHouse's `config.d/memory.xml` sets `max_server_memory_usage_to_ram_ratio` to 0.8, which ClickHouse applies to its container's memory limit, and Redis starts with `maxmemory` at 60% of the limit it reads from its cgroup, leaving room for fragmentation and the append-only-file rewrite fork, and `maxmemory-policy noeviction`, so queued jobs are never evicted. A full Redis refuses every write, so owner sign-in, rate-limited routes, uncached machine-credential lookups and revocation fail closed until it has room. ClickHouse's default stays at `2g` or more because the lifecycle and retention queries allow themselves 512 MiB each. `docker-compose.yml` and `deploy/self-host/compose.yaml` set no limits.

`deploy/coolify-provision.ts` creates one managed instance per customer through Coolify's API (runbook: `docs/coolify.md`, "Create a managed instance with the script"). Given a slug, a domain and a version later than 0.4.1, it creates the Service `ironside-<slug>` from the checkout's `deploy/coolify.yaml` with the domain on `web`, then sets `IRONSIDE_VERSION`, `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS=false`, every resource limit (the Compose defaults unless overridden) and `IRONSIDE_PROVISION_COMPOSE_SHA256`, the hash of the Compose text it sent. It deploys the Service, waits until Coolify reports `web`, `api` and `worker` healthy, and runs owner setup in `api-<Service uuid>` over `ssh` when `COOLIFY_SSH` is set, printing `https://<domain>/setup` and the code; otherwise it prints the command. Invariants:

- Secrets stay Coolify's: the script never sends, rotates or prints a `SERVICE_PASSWORD_*` or `SERVICE_HEX_*` value. On every run, before it deploys the Service or runs owner setup, it checks that each one the Compose file names has a value. The only secret it prints is the owner-setup code.
- A second run with the same inputs makes no change in Coolify. It deploys the Service only when a container is stopped, and runs owner setup again, which issues a fresh code while setup is open and reports `setup_closed` as done.
- A run whose inputs or Compose hash differ from the saved Service, or that finds a Service of that name without the hash or more than one, stops before any change. Updates follow `docs/coolify.md`, "Update an instance".
- `--dry-run` makes only `GET` requests and never runs owner setup. The Coolify URL must be `https` unless it is loopback, because the token is a bearer credential.

## Managed instances: backups and rollout

Decided, not yet run against a real server; the drills and their log are in `docs/release-drills.md`. Runbook: `docs/coolify.md`, "Roll out a release to managed instances", "Back up a managed instance" and "Restore an instance".

- Backups do not use Coolify's scheduled backups, which document no ClickHouse inside a Service, cannot restore ClickHouse, and skip MinIO. One job per server runs, for each instance, `pg_dump` in `postgres-<uuid>`, ClickHouse's native `BACKUP` into `/var/lib/clickhouse/backups/` (the path `deploy/coolify.yaml` allows) in `clickhouse-<uuid>`, and `mc mirror --remove` of the `ironside-raw` bucket. The mirror is refused when the bucket holds less than half the objects it held at the last backup, so a bucket recreated empty after lost data cannot empty the copy. Redis is not backed up.
- Copies go to one versioned, provider-encrypted S3-compatible bucket at a different provider from the servers. Each server's key reaches only the prefixes of its own instances: it may only write under `daily/`, `weekly/` and `pre-update/`, and may list, read, write and delete under `raw/`. Restores use a separate operator key, kept off the servers, that reads the whole bucket. No key can delete object versions.
- Lifecycle rules expire current versions under `daily/` after 7 days and under `weekly/` and `pre-update/` after 28, and noncurrent versions there 1 day later; noncurrent versions under `raw/` expire after 30 days. A copy's data is therefore gone about 8 or 29 days after it was taken, and an object the instance deleted about 31 days after.
- The instance's `SERVICE_HEX_64_ENCRYPTION` is kept in a recovery record off the server, because a restore without it leaves stored credentials unreadable.
- A restore (`ironside-restore`) stops `api` and `worker`, drops and creates the Postgres database before loading the dump, and drops the ClickHouse database before `RESTORE`, so tables a newer release added do not survive. A proof restores a copy of the internal test instance into a new Service made by `deploy/coolify-provision.ts`, turns off its scheduled exports, forwards, webhooks and imports before the worker starts, and passes when Postgres counts, ClickHouse counts read with `FINAL` and raw object counts match and the owner can sign in and open a trace. A customer's copy is restored only to recover that customer's instance.
- A release reaches managed instances by hand through Coolify, one instance at a time: the internal test instance first, then each customer instance after the one before passed its check (healthy containers, `/health` ok, the new image tag on `api`, `worker` and `web`, and a moving ingest queue, read from the worker's metrics). The rollout stops at the first failure. Going back means restoring the `pre-update` copy in the same Service without starting the new release, then redeploying the old version, because downgrades are refused.

## Release process

Pushing a tag matching `v*.*.*` runs `.github/workflows/release.yml`:

1. `verify`: the tag must be exactly `vX.Y.Z` and equal `v` plus the root `package.json` version. The bundle checksum is verified with `sha256sum -c` and the bundle is rendered with `docker compose config --quiet`. Then `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck` and `pnpm test` run against Postgres, ClickHouse and Redis services and a MinIO container.
2. `publish` (matrix `api`, `worker`, `web`): fails if `ghcr.io/<owner>/ironside-<image>:X.Y.Z` already exists, so a release tag is never overwritten. Builds `linux/amd64` and `linux/arm64` and pushes `X.Y.Z` and `sha-<full commit>` tags with provenance (`mode=max`), an SBOM, and OCI source/revision/version labels, using the GitHub Actions build cache. It never publishes `latest` or another floating tag.
3. `smoke-release`: pulls the published tags into `deploy/self-host/compose.yaml` with throwaway secrets on `127.0.0.1:18080`, waits for `/health` through `web` (up to 120 attempts, 2 seconds apart), runs the owner-setup script in `api` and checks that it prints an `ironside_setup_` code, then removes the stack and its volumes.
4. `draft-release`: creates a draft GitHub release with generated notes.

A person publishes the draft. After a repository's first release run, the owner makes the three GHCR packages public (visibility persists for later versions); before publishing, verify anonymous pulls and list any new Postgres or ClickHouse migrations in the release notes. Persistent instances pin an exact version tag.

## License

MIT (`LICENSE.md`). `packages/sdk/LICENSE.md` carries the same text so the npm package is self-describing, and the root and SDK `package.json` declare `"license": "MIT"`.

## Verified

`apps/worker/test/private-destinations-config.test.ts` checks that all three Compose files pass `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS` to `api` and `worker`, that no service overrides the shared value, and that the bundle reads `IRONSIDE_ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS` first, as `apps/worker/test/raw-retention-execution-config.test.ts` does for raw retention. `apps/worker/test/coolify-resource-limits.test.ts` checks that every Coolify container has both limits from its variable and documented default, that a service added without them is reported whatever its name, that ClickHouse and Redis cap themselves below theirs, and that the local stack has none. `apps/worker/test/coolify-provision.test.ts` runs the provisioning script against a fake Coolify API and a fake `ssh`: what it creates and sets, a second run that sends no change, dry runs with no Service, a stopped one and a healthy one, a stopped Service deployed again, a missing secret on the first run and on later runs, inputs that differ, an unhealthy timeout, owner setup failing over `ssh` or already closed, a token that cannot read values, and refused inputs. It has not been run against a real Coolify. `apps/worker/test/coolify-runbook.test.ts` checks the managed-instance runbook in `docs/coolify.md` against `deploy/coolify.yaml` and the code: every container it names is a Compose service, every variable its commands read inside a container is in that container's environment, its ClickHouse backup paths are under the allowed backups path, every MinIO command in the backup and the restore names the Compose file's bucket and MinIO user, the queue check asks the worker's metrics port for metrics the worker defines, a proof restore turns off every Postgres table the scheduler claims by `next_run_at`, and its links to sections of the Coolify, self-hosting and drill docs resolve. The runbook's commands themselves have not been run. `packages/storage/test/index.test.ts` covers `ensureBucket` creating a bucket and re-running as a no-op, a second client instance finding the bucket another created, and five concurrent calls against a new bucket. `packages/db/test/migrate-upgrade.test.ts` covers an in-place upgrade from a 0.3.0 database, concurrent starts applying an upgrade once, and refusing to start on an unknown or edited migration; the `migration-files.test.ts` files in `packages/db/test` and `packages/clickhouse/test` pin released checksums, numbering, and repeat-safe ClickHouse statements. The release workflow's `smoke-release` job boots each release's published images from the bundle.

## History

- M7-04 added the `api`, `worker` and `web` services and their Dockerfiles; before it, `docker-compose.yml` started only the infrastructure. It also added `apps/web/nginx.conf`, the self-hosting guide and the license. The fresh-machine check (clone, `docker compose up`, send a trace, read it through `web` on `8080`) passed against real Docker.
- The first real `docker compose up` crashed `api` with `BucketAlreadyOwnedByYou`: `api` and `worker` both found the bucket missing and both tried to create it. `ensureBucket` now treats an already-existing bucket as success, and the storage package gained its first tests.
- Review follow-ups in the same milestone: `@ironside/mappers` moved from `devDependencies` to `dependencies` in `apps/api` (it is imported at runtime; pnpm's workspace links had kept the `--prod` image working) and the lockfile was regenerated; nginx gained the `/v1/` location because the docs promised OTLP through `web` but only `/api/` was proxied; a retention test that flaked under parallel test files now uses a current-month timestamp.
- The original smoke flow used a seed script to mint an API key. Owner setup and scoped machine credentials replaced that (#63–#65); `apps/api/src/scripts/seed.ts` remains a local-development helper that requires owner setup first.
- Ironside was relicensed from the Sustainable Use License to MIT.
- 0.1.0 predates the public-image contract; 0.2.0 was the first version installable from published images; 0.3.0 changed the clean-install baselines, and later releases upgrade 0.3.0 installations in place. The planned `docker-compose.release.yml` override was superseded by `deploy/self-host/compose.yaml` and `deploy/coolify.yaml`.
- 0.3.1 moved MinIO from `quay.io/minio/minio`, which stopped serving anonymous pulls, to Chainguard's build. Before the release, a v0.3.0 bundle was booted with the published 0.3.0 images, an object was written, and the bundle was switched to the new MinIO image: MinIO started on the same volume, the object read back and the API reported object storage healthy. A fresh install from the new bundle also booted healthy. Chainguard's free images are published under `latest`, so an old digest may eventually stop being pullable; the next image move needs the same drill.
- The Coolify runbook said Coolify could schedule engine-aware backups for the Service's Postgres and ClickHouse. Coolify documents that only for Postgres inside a Service and cannot restore ClickHouse, so managed instances back up all three stores with their own job (above).
- The self-hosting restore used `pg_restore --clean --if-exists`, which drops only what the dump holds, so going back after an upgrade kept the tables the newer release added and broke the next upgrade. It now drops and creates the Postgres database, and drops the ClickHouse database, before restoring, as the managed restore does.
- Still open: fresh-machine install, upgrade, backup and recovery drills against the published images, with upgrade and restore drills for every release that adds a migration (`ROADMAP.md`). The steps and their log are in `docs/release-drills.md`; none has been run.
