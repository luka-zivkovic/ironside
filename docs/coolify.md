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
Managed instances follow
[Roll out a release to managed instances](#roll-out-a-release-to-managed-instances).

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

## Roll out a release to managed instances

**Status:** decided, not yet run against a real server.

A release reaches managed instances by hand, through Coolify's UI, one
instance at a time. `deploy/coolify-provision.ts` refuses to change an
existing Service; a script that takes over these steps is a separate issue.

Update the internal test instance first, and wait a day before the first
customer instance. Then update each customer instance in turn, only after
the one before it passed its check. Stop the rollout at the first instance
that fails: the instances not yet updated stay on the old version.

For each instance:

1. Read the release note. Take `deploy/coolify.yaml` from the release tag if
   the note lists a Compose change.
2. Take a backup with `ironside-backup <slug> <uuid> pre-update`
   ([Back up a managed instance](#back-up-a-managed-instance)). Note the
   Service's current `IRONSIDE_VERSION` and copy its current Compose text out
   of Coolify, so you can go back to them.
3. Change `IRONSIDE_VERSION`, and the Compose text if step 1 says so, and
   redeploy.
4. Check it, within 15 minutes of the redeploy:
   - Coolify shows every container running and healthy.
   - `curl -fsS https://<domain>/health` answers 200 with `"status":"ok"`.
   - `docker inspect -f '{{.Config.Image}}' api-<uuid> worker-<uuid> web-<uuid>`
     shows the new version on all three.
   - The ingest queue is not stuck: run this twice, five minutes apart, and
     check that `ironside_ingest_queue_failed` did not grow and
     `ironside_ingest_queue_waiting` went down or stayed near zero.

     ```sh
     docker exec api-<uuid> node -e "fetch('http://127.0.0.1:8788/metrics',{headers:{authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r=>r.text()).then(console.log)" |
       grep -E '^ironside_ingest_queue_(waiting|failed)'
     ```

   - On the internal test instance, also send a trace and open it in the web
     app.

To go back, restore the pre-update backup; Ironside does not support
downgrades. Stop `api` and `worker`, restore Postgres and ClickHouse in the
same Service with steps 4 and 5 of
[Restore an instance](#restore-an-instance) using the `pre-update` copy, then
set the old `IRONSIDE_VERSION` and Compose text and redeploy. MinIO needs no
restore: the raw log only gains objects. Traces ingested between the update
and the way back are lost from ClickHouse but stay in the raw log.

## Back up a managed instance

**Status:** decided and written down, not yet run against a real server.
The first run is a [release drill](release-drills.md); fix this section
wherever a step does not work as written.

Every managed instance backs up Postgres, ClickHouse and MinIO once a day, to
a bucket off the server. Redis is not backed up: it holds the queue and a
cache, and the worker rebuilds accepted ingest from the pending-ingest intents
in MinIO.

### Why not Coolify's backups

Coolify's scheduled backups cover a Postgres database inside a Service, but
Coolify documents no ClickHouse backup inside a Service, cannot restore a
ClickHouse backup at all, and does not back up MinIO. So managed instances do
not use them. One job on the server backs up all three stores with the
commands below, with one schedule, one destination and one way to restore.

### Where the copies go

Copies go to one S3-compatible bucket at a different provider from the
Coolify servers, encrypted at rest by the provider, with versioning on. Only
the operator can read it. Each server gets its own key, which can list, read,
write and delete objects but not delete object versions, so a server that is
broken into cannot destroy earlier copies. The provider, bucket and keys are
in the operator's recovery record, not in this repository.

| Prefix | Holds | Lifecycle rule |
|---|---|---|
| `daily/<slug>/<stamp>/` | Postgres dump and ClickHouse backup, Monday to Saturday | expire after 7 days |
| `weekly/<slug>/<stamp>/` | the same, on Sunday | expire after 28 days |
| `pre-update/<slug>/<stamp>/` | the same, taken by hand before an update | expire after 28 days |
| `raw/<slug>/` | a mirror of the instance's `ironside-raw` bucket | expire noncurrent versions after 30 days |

The raw mirror follows the instance, including deletions by raw retention.
A deleted object stays in the bucket as a noncurrent version for 30 days, so
a mistaken deletion can be undone for that long, and data that retention
deleted is gone from the backups after it.

Keep a recovery record for each instance off the server too: its slug,
domain, Service uuid, version, and the value of `SERVICE_HEX_64_ENCRYPTION`,
which is the instance's `IRONSIDE_ENCRYPTION_SECRET`. Postgres holds
destination and import-source credentials encrypted with it. A restore
without the same secret leaves them unreadable, and each must be entered
again.

### Set up each server

Write the bucket's key to `/etc/ironside-backup.env`, readable only by root:

```
MC_HOST_offsite=https://<access key>:<secret key>@<s3 endpoint host>
```

Save the commands below as `/usr/local/sbin/ironside-backup`, owned by root
and executable. They use `mc` from the instance's own MinIO image, so the
server needs nothing but Docker.

```sh
#!/bin/sh
# ironside-backup <slug> <Service uuid> [daily|weekly|pre-update]
set -eu
SLUG=$1
UUID=$2
KIND=${3:-daily}
BUCKET=ironside-backups                      # the off-server bucket
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DIR=/var/backups/ironside/$SLUG/$STAMP
MC_IMAGE=$(docker inspect -f '{{.Config.Image}}' "minio-$UUID")
run_mc() { docker run --rm --user 0 --env-file /etc/ironside-backup.env --entrypoint mc "$@"; }
mkdir -p "$DIR"
trap 'rm -rf "$DIR"' EXIT

# Postgres: a custom-format dump, taken while the instance runs.
docker exec "postgres-$UUID" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
  > "$DIR/postgres.dump"

# ClickHouse: native BACKUP into the path the Compose file allows, then out of its volume.
echo "BACKUP DATABASE ironside TO File('/var/lib/clickhouse/backups/$STAMP')" |
  docker exec -i "clickhouse-$UUID" sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"'
docker cp "clickhouse-$UUID:/var/lib/clickhouse/backups/$STAMP" "$DIR/clickhouse"
docker exec "clickhouse-$UUID" rm -rf "/var/lib/clickhouse/backups/$STAMP"

run_mc -v "$DIR:/backup:ro" "$MC_IMAGE" cp --recursive /backup/ "offsite/$BUCKET/$KIND/$SLUG/$STAMP/"

# MinIO: mirror the raw bucket straight off the server, from inside the
# instance's MinIO network namespace.
MC_HOST_src="http://ironside:$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "minio-$UUID" |
  sed -n 's/^MINIO_ROOT_PASSWORD=//p')@localhost:9000"
export MC_HOST_src
run_mc --network "container:minio-$UUID" -e MC_HOST_src "$MC_IMAGE" \
  mirror --overwrite --remove src/ironside-raw "offsite/$BUCKET/raw/$SLUG/"

echo "backed up $SLUG to $KIND/$SLUG/$STAMP"
```

Container names are `<compose service>-<Service uuid>`; the uuid is in the
Service's Coolify URL, and the provisioning script prints it. Run it for each
instance from root's crontab at a quiet hour, with `weekly` on Sundays:

```sh
30 3 * * 1-6 /usr/local/sbin/ironside-backup acme <uuid> daily
30 3 * * 0   /usr/local/sbin/ironside-backup acme <uuid> weekly
```

The script stops at the first command that fails. Have cron mail its output
to the operator, and check once a week that every instance has a copy from
the day before. Writing it into the repository as a tested script is a
separate issue.

### Restore an instance

The same steps restore a backup into a disposable Service to prove it works,
and recover an instance that was lost. Restore a copy into a disposable
Service at least once a quarter, and after any change to these steps.

1. Create a new Service with the
   [provisioning script](#create-a-managed-instance-with-the-script), on the
   version the backup was taken with, such as `--slug acme-restore`. To
   recover a lost instance instead, delete its old Service in Coolify, use
   its slug and domain, then set
   `SERVICE_HEX_64_ENCRYPTION` in the new Service to the value in the
   recovery record and redeploy it. Below, `NEW` is the new Service's uuid.
2. Download the copy to the server:

   ```sh
   DIR=/var/backups/ironside/restore && mkdir -p "$DIR"
   MC_IMAGE=$(docker inspect -f '{{.Config.Image}}' "minio-$NEW")
   docker run --rm --user 0 --env-file /etc/ironside-backup.env -v "$DIR:/backup" --entrypoint mc "$MC_IMAGE" \
     cp --recursive "offsite/ironside-backups/daily/acme/<stamp>/" /backup/
   ```

3. Stop `api` and `worker`, so nothing writes while the data is replaced:
   `docker stop "api-$NEW" "worker-$NEW"`. Coolify shows the Service as
   unhealthy until step 7.
4. Restore Postgres:

   ```sh
   docker exec -i "postgres-$NEW" sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' \
     < "$DIR/postgres.dump"
   ```

5. Restore ClickHouse. The new Service already created empty tables, so drop
   the database first:

   ```sh
   docker cp "$DIR/clickhouse" "clickhouse-$NEW:/var/lib/clickhouse/backups/restore"
   ch() { docker exec -i "clickhouse-$NEW" sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"'; }
   echo "DROP DATABASE ironside SYNC" | ch
   echo "RESTORE DATABASE ironside FROM File('/var/lib/clickhouse/backups/restore')" | ch
   docker exec "clickhouse-$NEW" rm -rf /var/lib/clickhouse/backups/restore
   ```

6. Restore MinIO from the mirror, without `--remove`:

   ```sh
   export MC_HOST_dst="http://ironside:$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "minio-$NEW" |
     sed -n 's/^MINIO_ROOT_PASSWORD=//p')@localhost:9000"
   docker run --rm --user 0 --env-file /etc/ironside-backup.env -e MC_HOST_dst --network "container:minio-$NEW" \
     --entrypoint mc "$MC_IMAGE" mirror "offsite/ironside-backups/raw/acme/" dst/ironside-raw
   ```

7. Start them again with `docker start "api-$NEW" "worker-$NEW"`, wait until
   Coolify shows every container healthy, and delete `$DIR`.
8. Compare the restored instance with the one backed up. On both, count the
   rows and objects, taken from the source with no ingest running between
   its count and its backup:

   ```sh
   echo "select (select count(*) from projects), (select count(*) from machine_credentials)" |
     docker exec -i "postgres-$UUID" sh -c 'psql -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
   echo "SELECT (SELECT count() FROM ironside.traces), (SELECT count() FROM ironside.observations), (SELECT count() FROM ironside.scores)" |
     docker exec -i "clickhouse-$UUID" sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"'
   ```

   Then sign in on the restored domain with the source's owner password and
   open a trace. The proof passes when every count matches and the trace
   opens. Delete the disposable Service and its volumes in Coolify afterwards.

Persistent volumes survive container recreation but are not backups. Do not
rename or remove the four `ironside_*_data` mounts during an update.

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
