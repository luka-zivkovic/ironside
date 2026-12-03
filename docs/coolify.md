# Coolify installation and maintenance

## Status and support boundary

- **TARGET:** an Ironside release is one exact semantic version shared by the
  API, worker, and web images and deployed as one Coolify Service.
- **CURRENT:** `deploy/coolify.yaml` defines that seven-container Service. It
  is installable now with `IRONSIDE_VERSION=0.4.1`: the `v0.4.1` release
  published public, multi-architecture (amd64/arm64) GHCR images for the API,
  worker, and web, verified by anonymous manifest pulls. 0.3.0 changed the
  Postgres and ClickHouse baselines, so do not update a `v0.2.0` Service in
  place; 0.3.x Services update to 0.4.x in place, and 0.4.0 Services update to
  0.4.1 by changing only `IRONSIDE_VERSION`. The earlier `v0.1.0` predates the verified
  multi-architecture/public-image contract; do not use it.
- **CURRENT:** Services created with 0.3.0 or later upgrade in place; schema
  changes ship as append-only migrations
  ([database schema migrations](schema-migrations.md)).
- **ASSUMPTION:** the default stack is single-server, the nginx web component
  is the only public ingress, and Coolify terminates TLS.

## Install

`deploy/coolify.yaml` can be pasted into **Docker Compose Empty** and is the
source for a future public Coolify catalog template.

1. Create a Docker Compose Empty Service in the target project/environment.
2. Paste `deploy/coolify.yaml` and save it.
3. Set `IRONSIDE_VERSION` to an exact published release such as `0.4.1`.
   Never use `latest`, `main`, or another floating value. Set the
   [resource limits](#resource-limits) too if the defaults are too small.
4. Confirm Coolify generated the web URL and the Postgres, ClickHouse, Redis,
   MinIO, metrics, and encryption secrets. These values are instance identity;
   do not regenerate them during an update.
5. Deploy. Only `web` receives a public domain. Its `/health` request traverses
   nginx to the API, whose report checks Postgres, ClickHouse, Redis, and
   object storage. The worker separately health-checks its metrics listener.
6. Open a terminal for the `api` component and generate the initial 15-minute
   owner setup code:

   ```sh
   node apps/api/dist/src/scripts/owner-setup.js
   ```

7. Open the generated URL at `/setup`, consume the code, and create the first
   project and scoped machine credential.

Coolify copies a one-click template into each created Service. Catalog changes
do not rewrite existing instances, so the saved Compose and environment values
remain that instance's update contract.

Official Coolify catalog publication is a later distribution step. Coolify's
current contribution policy requires at least 1,000 GitHub stars for the
upstream repository. That does not prevent operating and testing the same file
as a user-defined Service.

## Create a managed instance with the script

`deploy/coolify-provision.ts` does the install steps above through Coolify's
API, for a managed instance: one Service per customer. Run it from a checkout
of the release you deploy, with Node 24:

```sh
export COOLIFY_URL=https://coolify.example.com
export COOLIFY_TOKEN=...              # a Coolify API token, see below
export COOLIFY_PROJECT_UUID=...       # the project that holds customer instances
export COOLIFY_SERVER_UUID=...        # the server to run it on
export COOLIFY_SSH=root@coolify.example.com   # optional, see step 5

node deploy/coolify-provision.ts --slug acme --domain acme.example.com --version 0.5.0 --dry-run
node deploy/coolify-provision.ts --slug acme --domain acme.example.com --version 0.5.0
```

The token needs Coolify's `read`, `write`, `deploy` and `read:sensitive`
permissions. The script reads saved values to compare them with its inputs
and to check the secrets exist; it prints none of them.
`COOLIFY_ENVIRONMENT` picks the environment by name (default `production`).
Set `COOLIFY_DESTINATION_UUID` when the server has more than one destination.

For the slug `acme`, the script:

1. creates a Service named `ironside-acme` from the checkout's
   `deploy/coolify.yaml`, with `https://acme.example.com` as the `web` domain.
   `WEB_ORIGINS` follows from that domain.
2. leaves the secrets to Coolify, which generates them from the Compose file.
   On every run, before it deploys or runs owner setup, it checks that each
   has a value. It never sets, reads out or prints one.
3. sets `IRONSIDE_VERSION`, `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS=false`
   and all 14 [resource limits](#resource-limits), at their defaults unless
   `--set` overrides one, such as `--set IRONSIDE_CLICKHOUSE_MEMORY_LIMIT=4g`.
   It refuses less than `6m` of memory or `0.01` CPUs, which Docker would
   read as no limit or refuse to start. It also saves
   `IRONSIDE_PROVISION_COMPOSE_SHA256`, the hash of the Compose file it sent.
4. deploys the Service and waits until Coolify reports `web`, `api` and
   `worker` healthy, for up to 15 minutes (`--timeout-minutes`).
5. runs owner setup in the `api` container over `ssh $COOLIFY_SSH` and prints
   the setup link, `https://acme.example.com/setup`, with the code to send
   the customer. The code works once and expires after 15 minutes. Without
   `COOLIFY_SSH`, it prints the `docker exec` command to run on the server.

`--version` must be a release later than 0.4.1: older releases ignore the
resource limits and `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS`. Use the
checkout of that release, so its `deploy/coolify.yaml` matches its images.

Running it again for the same slug changes nothing in Coolify. If the Service
is healthy it only runs owner setup again, which replaces the earlier code
while setup is open and reports it done once the customer has finished it.
If the Service was never deployed or stopped, it deploys it. If the domain,
version, a limit or the Compose file differ from the saved Service, it lists
the differences and stops without changing anything; updates follow
[Update an instance](#update-an-instance). `--dry-run` only reads from
Coolify, never runs owner setup, and prints what the script would do.

If a run stops right after creating the Service, before it saves the
settings, later runs refuse that Service as one the script did not configure.
Nothing was deployed: delete the Service in Coolify and run the script again.

The script was tested against a fake Coolify API, not a real Coolify. Check
the first instance it creates in Coolify's UI.

## Resource limits

Each container has a memory limit and a CPU limit, so one busy instance cannot
take the memory or CPU that other instances on the same server need. Set them
as the Service's environment variables. The defaults suit a small instance and
add up to about 4.9 GiB and 4 CPUs, so one instance fits an 8 GiB server.
They are a starting point: measure each instance and tune them.

| Container | Memory variable | Default | CPU variable | Default |
|---|---|---|---|---|
| `web` | `IRONSIDE_WEB_MEMORY_LIMIT` | `128m` | `IRONSIDE_WEB_CPU_LIMIT` | `0.25` |
| `api` | `IRONSIDE_API_MEMORY_LIMIT` | `512m` | `IRONSIDE_API_CPU_LIMIT` | `0.5` |
| `worker` | `IRONSIDE_WORKER_MEMORY_LIMIT` | `1g` | `IRONSIDE_WORKER_CPU_LIMIT` | `1` |
| `postgres` | `IRONSIDE_POSTGRES_MEMORY_LIMIT` | `512m` | `IRONSIDE_POSTGRES_CPU_LIMIT` | `0.5` |
| `clickhouse` | `IRONSIDE_CLICKHOUSE_MEMORY_LIMIT` | `2g` | `IRONSIDE_CLICKHOUSE_CPU_LIMIT` | `1` |
| `redis` | `IRONSIDE_REDIS_MEMORY_LIMIT` | `256m` | `IRONSIDE_REDIS_CPU_LIMIT` | `0.25` |
| `minio` | `IRONSIDE_MINIO_MEMORY_LIMIT` | `512m` | `IRONSIDE_MINIO_CPU_LIMIT` | `0.5` |

Memory takes a Compose byte value such as `768m` or `4g`; CPU takes a number
of CPUs such as `0.5` or `2`. A container that reaches its memory limit is
killed and restarted, so raise a limit before a container gets close to it.
Watch each container's memory with `docker stats` on the server.

Two containers cap themselves below their limit and refuse work instead of
being killed:

- ClickHouse uses at most 80% of its memory limit. A query that would go over
  fails with `MEMORY_LIMIT_EXCEEDED`. The worker's lifecycle and retention
  jobs allow themselves 512 MiB each, so keep
  `IRONSIDE_CLICKHOUSE_MEMORY_LIMIT` at `2g` or more.
- Redis keeps its data under 60% of its memory limit. The rest is room for
  fragmentation and for rewriting its append-only file. When full it never
  drops queued jobs, but it refuses every write until it has room. That
  stops new queue jobs, and also owner sign-in, rate-limited API requests,
  machine-credential checks not yet cached, and credential revocation.

When an instance grows, raise these first:

1. `IRONSIDE_CLICKHOUSE_MEMORY_LIMIT`, when ClickHouse reports
   `MEMORY_LIMIT_EXCEEDED` or reads slow down as traces grow. Raise
   `IRONSIDE_CLICKHOUSE_CPU_LIMIT` with it for heavy reads.
2. `IRONSIDE_WORKER_MEMORY_LIMIT` and `IRONSIDE_WORKER_CPU_LIMIT`, when ingest
   falls behind or large exports run.
3. `IRONSIDE_API_CPU_LIMIT`, when ingest requests slow down under load.
4. `IRONSIDE_REDIS_MEMORY_LIMIT`, when the queue backs up and Redis refuses
   writes with an `OOM` error.

Changing a limit needs a redeploy of the Service, not a new Compose file.

## Release contract

Bump the root `package.json` version, merge it, and push the matching
`vX.Y.Z` tag. A mismatch fails before publishing. The workflow first runs the
complete build, typecheck, and test suite against Postgres, ClickHouse, Redis,
and MinIO. It then publishes amd64 and arm64 API/worker/web images with exact
`X.Y.Z` and `sha-<full commit>` tags, OCI metadata, provenance, and an SBOM.

After the first run, an owner must make all three GHCR packages public. Verify
anonymous pulls of every exact tag before announcing the release. Every release
note must list:

- required Compose and environment changes;
- new Postgres or ClickHouse migrations;
- object-storage or queue compatibility changes;
- backup prerequisites; and
- any step beyond changing `IRONSIDE_VERSION`.

Infrastructure images are pinned independently in the template. Upgrade them
only through a documented compatibility drill. In particular, changing a
Postgres major version is a dump/restore or `pg_upgrade` project, not an image
tag edit.

## Update an instance

Take Postgres, ClickHouse, and MinIO backups first. Then change the single
`IRONSIDE_VERSION` so API, worker, and web move together; pending migrations
apply when they start. Verify health and the primary ingest/read paths.

The release after 0.4.1 adds the [resource limits](#resource-limits). Only
that release's `deploy/coolify.yaml` sets them, so a Service saved from an
older file keeps running without limits. To add them, use the release tag's
`deploy/coolify.yaml` as the Service's Compose file and keep the environment
variables. Set any limit the instance needs above its default first: check
each container's memory with `docker stats` and give it room above what it
uses now. Its release note must list this step.

Updating from 0.4.0 to 0.4.1 changes only `IRONSIDE_VERSION`: 0.4.1 has no new
migrations and the same `deploy/coolify.yaml`.

The release after 0.4.1 adds `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS`, which
managed instances set to `false` so imports and exports cannot reach private
addresses. Only that release's `deploy/coolify.yaml` passes it to `api` and
`worker`. A Service saved from an older file does not name it, so they can
keep the default `true` whatever the Service's environment says. To turn it
off, use the release tag's `deploy/coolify.yaml` as the Service's Compose file,
keep the environment variables, and set
`ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS=false`. Its release note must list
this step.

Updating to 0.4.0 also needs the `deploy/coolify.yaml` from the `v0.4.0` tag as
the Service's Compose file. The 0.3.x file pins raw retention off; the 0.4.0 file
turns it on unless the Service's environment sets
`RAW_RETENTION_EXECUTION_ENABLED=false`, and the worker then starts deleting raw
event objects past their project's retention. Read
"Upgrading" in [the self-hosting guide](self-hosting.md#upgrading) first: it
also covers the changed export formats and webhook destinations.

A Service created before 0.3.1 also needs a newer `deploy/coolify.yaml` as its
Compose file: take it from the `v0.3.1` tag when updating to 0.3.1, or from the
tag of the release you update to. Its saved Compose names `quay.io/minio/minio`,
which MinIO no longer serves publicly, so any redeploy that pulls images fails.
0.3.1 uses Chainguard's build of MinIO (`RELEASE.2026-09-22T19-25-18Z`, a year
newer than the image it replaces), pinned by digest and run as root, which
opens the existing MinIO volume; back it up first. Keep the Service's
environment variables; only the Compose text changes.

Do not use **Pull Latest Images & Restart** for Ironside. Exact semantic-version
tags are immutable, so a normal redeploy is enough. Pulling a mutable tag can
silently combine a new app, a schema migration, and changed dependencies.

Downgrades are not supported: an older release refuses to start on a schema a
newer release migrated. To go back, restore the pre-update backups.

## Backup coverage

The template exposes standard database environment names, allowing Coolify to
schedule engine-aware backups for the Postgres and ClickHouse components.
Store copies off-host and test restores into a disposable Service.

Coolify's database backup does not protect the MinIO or Redis volumes:

- MinIO contains the raw event log and durable pending-ingest intents. Prefer
  external S3 with bucket versioning/replication, or schedule and test a MinIO
  mirror to independent storage.
- Redis is recoverable queue/cache state; the worker reconstructs accepted
  pending ingest from object storage. Its volume improves ordinary restart
  continuity but is not the source-of-truth backup.

Persistent volumes survive container recreation but are not backups. Do not
rename or remove the four `ironside_*_data` mounts during an update.

`IRONSIDE_ENCRYPTION_SECRET` decrypts destination/source credentials stored in
Postgres. A database restore without the same secret leaves those credentials
unreadable. Keep the secret in a separate recovery record, not only in Coolify.

## Local validation

Before publishing:

```sh
docker build -f apps/api/Dockerfile -t ironside-api:smoke .
docker build -f apps/worker/Dockerfile -t ironside-worker:smoke .
docker build -f apps/web/Dockerfile -t ironside-web:smoke .
IRONSIDE_VERSION=0.4.1 docker compose -f deploy/coolify.yaml config >/dev/null
```

Use the real candidate version. Compose rendering does not prove anonymous GHCR
access or recovery safety; verify both as separate release gates.
