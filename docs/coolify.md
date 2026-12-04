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
   ([Back up a managed instance](#back-up-a-managed-instance)) and note the
   copy it prints, such as `pre-update/acme/20261203T101500Z`. Note the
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
     `ironside_ingest_queue_waiting` went down or stayed near zero. The
     worker serves these on its own metrics port, not the API. Each run
     prints both lines; no output means the command failed.

     ```sh
     docker exec worker-<uuid> node -e "fetch('http://127.0.0.1:9464/metrics',{headers:{authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r=>r.text()).then(console.log)" |
       grep -E '^(ironside_ingest_queue_waiting|ironside_ingest_queue_failed) '
     ```

   - On the internal test instance, also send a trace and open it in the web
     app.

To go back, restore the pre-update copy in the same Service; Ironside does
not support downgrades. Everything written to Postgres and ClickHouse since
the copy is lost, though traces ingested since then stay in the raw log.

1. Make a restore key for the instance and write it to
   `/root/ironside-restore.env` ([Restore an instance](#restore-an-instance),
   step 2). Run `ironside-restore <uuid> pre-update/<slug>/<stamp>` with the
   copy you noted before the update. It stops `api` and `worker` and replaces
   Postgres and ClickHouse with the copy. Do not start them again: the new
   release would migrate the restored database again.
2. Delete `/root/ironside-restore.env` from the server and the restore key at
   the provider, whether step 1 worked or not. If it failed, find out why and
   start again at step 1 with a new key.
3. Set the old `IRONSIDE_VERSION` and Compose text in Coolify, and redeploy.
4. Check the instance as in step 4 of the update, with the old version.

MinIO needs no restore: an update does not change the raw log.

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

Copies go to one S3-compatible bucket, `ironside-backups`, at a different
provider from the Coolify servers, encrypted at rest by the provider, with
versioning on. Three kinds of key reach it:

| Key | Prefixes | Allowed |
|---|---|---|
| one per server, in `/etc/ironside-backup.env` | `daily/<slug>/`, `weekly/<slug>/` and `pre-update/<slug>/` of each instance on that server | write objects only: no list, read or delete |
| the same | `raw/<slug>/` of each instance on that server | list, read, write and delete objects |
| one per restore, in `/root/ironside-restore.env` while the restore runs | `daily/<slug>/`, `weekly/<slug>/`, `pre-update/<slug>/` and `raw/<slug>/` of the one instance restored | list and read objects and their versions |
| the operator's, never on a server | the whole bucket | list and read objects and their versions |

No key can delete object versions or change the bucket's settings; only the
provider account can, from the operator's machine. Each server key's policy
names the slugs on that server: add a slug before the instance's first
backup. Make each restore key with the provider account just before the
restore, and delete it at the provider when the restore ends, whether it
worked or not. Where the provider can make a key expire, make it expire
within a day too. The provider must support keys limited to prefixes and
actions, as AWS S3 and MinIO policies do.

So outside a restore, a server that is broken into cannot read any dump, nor
reach the copies of instances on other servers. During a restore on it, it
can read the copies of the one instance restored, whose data that server
holds, or is about to hold, anyway. It can still overwrite its own
instances' dated copies, and delete or overwrite their raw copies. The
earlier versions stay for the noncurrent days below, 14 for a dated copy and
30 for a raw object, and the [weekly check](#check-the-copies-every-week)
finds such changes while they stay, with the one exception it names. It can
also write new copies under any stamp, and its nightly backups copy whatever
it changed in the databases. The check finds neither. If a server may have
been broken into, follow [Recover from a break-in](#recover-from-a-break-in)
at once.

| Prefix | Holds | Current versions expire | Noncurrent versions expire |
|---|---|---|---|
| `daily/<slug>/<stamp>/` | Postgres dump and ClickHouse backup, Monday to Saturday | 7 days after they were written | 14 days after |
| `weekly/<slug>/<stamp>/` | the same, on Sunday | 28 days after | 14 days after |
| `pre-update/<slug>/<stamp>/` | the same, taken by hand before an update | 28 days after | 14 days after |
| `raw/<slug>/` | a mirror of the instance's `ironside-raw` bucket | never; the mirror follows the instance | 30 days after |

With versioning on, an expired, deleted or overwritten object only becomes a
noncurrent version, and the noncurrent rule is what removes its data. Also
remove delete markers left with no versions, where the provider allows it.
A daily copy is gone from the bucket about 21 days after it was taken, and a
weekly or pre-update copy about 42 days after. The 14 noncurrent days are two
weekly checks: an overwritten copy is still there when the next check finds
it, with a week to spare. The raw mirror follows the instance, including
deletions by raw retention: a deleted object stays 30 days as a noncurrent
version, so a deletion can be undone for that long
([Restore an instance](#restore-an-instance), steps 2, 5 and 6), and data
that retention deleted is gone from the backups about 31 days after the
instance deleted it. Providers run lifecycle rules about once a day, so each
removal can come a day later.

Keep a recovery record for each instance off the server too: its slug,
domain, Service uuid, version, and the value of `SERVICE_HEX_64_ENCRYPTION`,
which is the instance's `IRONSIDE_ENCRYPTION_SECRET`. Postgres holds
destination and import-source credentials encrypted with it. A restore
without the same secret leaves them unreadable, and each must be entered
again. After a [break-in recovery](#recover-from-a-break-in), also record
that the domain has CAA records naming the proxy's ACME account, and who
holds the domain's DNS: a restore onto another server has to change them
([Restore an instance](#restore-an-instance), step 1). The provider
account, the bucket and the keys are in the operator's recovery record, not
in this repository.

### Set up each server

Write the server's key to `/etc/ironside-backup.env`, readable only by root:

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
umask 077
SLUG=$1
UUID=$2
KIND=${3:-daily}
BUCKET=ironside-backups                      # the off-server bucket
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DIR=/var/backups/ironside/$SLUG/$STAMP
COUNT=/var/lib/ironside-backup/$SLUG.raw-objects   # raw objects at the last backup
MC_IMAGE=$(docker inspect -f '{{.Config.Image}}' "minio-$UUID")
run_mc() { docker run --rm --user 0 --env-file /etc/ironside-backup.env --entrypoint mc "$@"; }
mkdir -p "$DIR" /var/lib/ironside-backup
trap 'rm -rf "$DIR"' EXIT
trap 'exit 1' HUP INT TERM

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
# instance's MinIO network namespace. --remove carries raw retention's
# deletions to the copy. A bucket whose data was lost comes back empty when
# api or worker restarts, and mirroring it would empty the copy too, so stop
# when it holds less than half the objects it held at the last backup.
MC_HOST_src="http://ironside:$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "minio-$UUID" |
  sed -n 's/^MINIO_ROOT_PASSWORD=//p')@localhost:9000"
export MC_HOST_src
run_mc --network "container:minio-$UUID" -e MC_HOST_src "$MC_IMAGE" \
  ls --recursive src/ironside-raw > "$DIR/raw-objects"
HAVE=$(wc -l < "$DIR/raw-objects")
LAST=$(cat "$COUNT" 2>/dev/null || echo 0)
if [ $((HAVE * 2)) -lt "$LAST" ] && [ "${IRONSIDE_BACKUP_ALLOW_SHRINK:-}" != yes ]; then
  echo "ironside-raw holds $HAVE objects, $LAST at the last backup: not mirroring it" >&2
  exit 1
fi
run_mc --network "container:minio-$UUID" -e MC_HOST_src "$MC_IMAGE" \
  mirror --overwrite --remove src/ironside-raw "offsite/$BUCKET/raw/$SLUG/"
echo "$HAVE" > "$COUNT"

echo "backed up $SLUG to $KIND/$SLUG/$STAMP; ironside-raw holds $HAVE objects"
```

Container names are `<compose service>-<Service uuid>`; the uuid is in the
Service's Coolify URL, and the provisioning script prints it. Run it for each
instance from root's crontab at a quiet hour, with `weekly` on Sundays:

```sh
30 3 * * 1-6 /usr/local/sbin/ironside-backup acme <uuid> daily
30 3 * * 0   /usr/local/sbin/ironside-backup acme <uuid> weekly
```

The script stops at the first command that fails. Have cron mail its output
to the operator. If it stops because `ironside-raw` shrank, find out why
before it mirrors again. After the instance lost its MinIO data, restore the
raw log ([Restore an instance](#restore-an-instance), steps 2, 5 and 6).
After a project's raw retention was shortened, run it once by hand with
`IRONSIDE_BACKUP_ALLOW_SHRINK=yes`.

Writing the backup and restore into the repository as tested scripts is a
separate issue.

### Check the copies every week

Every week, from your own machine with the operator's key in `mc`'s
`offsite` alias:

1. Check that every instance has a copy from the day before, with
   `mc ls offsite/ironside-backups/daily/<slug>/`, or `weekly/` on a Monday.
2. Check that
   `mc ls --recursive offsite/ironside-backups/raw/<slug>/ | wc -l` is close
   to the number of objects the last backup of that instance printed. Far
   fewer means objects were deleted from the copy.
3. List every dated file and every raw event object stored more than once:

   ```sh
   mc ls --versions --recursive offsite/ironside-backups/ |
     awk '$(NF-1) == "PUT" { print $NF }' |
     grep -E '^((daily|weekly|pre-update)/|raw/[^/]+/raw/)' | sort | uniq -d
   ```

   It must print nothing. The backup writes each copy once, under a new
   stamp, and an instance writes each raw event object once, under its batch
   id, so a key printed here was overwritten. `mc ls --versions` ends each
   line with `PUT` or `DEL` and the key; delete markers are not counted.
   One exception: after you restore an instance's raw log (step 5 of the
   restore), its next backup uploads every restored object again, because
   the restore gave them a newer time. For the 30 days those versions stay,
   the step lists that instance's raw objects and cannot find overwrites
   among them; step 2 still finds deletions.

If step 2 or 3 finds anything, treat the server as broken into and follow
[Recover from a break-in](#recover-from-a-break-in) within the week: the
earlier versions are gone 14 days after a dated copy was overwritten, and 30
days after a raw object was.

### Restore an instance

The same steps restore a backup into a disposable Service to prove it works,
and recover an instance that was lost. Prove it with copies of the internal
test instance, at least once a quarter and after any change to these steps.
Restore a customer's copy only to recover that customer's instance. After a
break-in, follow [Recover from a break-in](#recover-from-a-break-in), which
changes steps 1, 3, 4, 5 and 7.

Save these commands as `/usr/local/sbin/ironside-restore` on each server,
owned by root and executable:

```sh
#!/bin/sh
# ironside-restore <Service uuid> <copy, such as daily/acme/20261201T033000Z> [UTC time, such as 2026-12-02T00:00:00Z]
# Replaces the Service's Postgres and ClickHouse with the copy, or with the
# copy as it was at that time by the provider's write times, and leaves its
# api and worker stopped. Reads the restore key from
# /root/ironside-restore.env and leaves it there.
set -eu
umask 077
UUID=$1
COPY=$2
REWIND=${3:-}
BUCKET=ironside-backups
mkdir -p /var/backups/ironside
DIR=$(mktemp -d /var/backups/ironside/restore.XXXXXX)
MC_IMAGE=$(docker inspect -f '{{.Config.Image}}' "minio-$UUID")
ch() { docker exec -i "clickhouse-$UUID" sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"'; }
trap 'rm -rf "$DIR"' EXIT
trap 'exit 1' HUP INT TERM

docker run --rm --user 0 --env-file /root/ironside-restore.env -v "$DIR:/backup" --entrypoint mc "$MC_IMAGE" \
  cp --recursive ${REWIND:+--rewind "$REWIND"} "offsite/$BUCKET/$COPY/" /backup/
test -s "$DIR/postgres.dump"
test -d "$DIR/clickhouse"
# The dump must read before anything is dropped.
docker exec -i "postgres-$UUID" pg_restore --list < "$DIR/postgres.dump" > /dev/null

# ClickHouse: stage the copy before anything is dropped. A new Service has no
# backups directory yet, and the copy must belong to the server's user, which
# reads it.
docker exec "clickhouse-$UUID" sh -c 'rm -rf /var/lib/clickhouse/backups/restore && mkdir -p /var/lib/clickhouse/backups'
docker cp "$DIR/clickhouse" "clickhouse-$UUID:/var/lib/clickhouse/backups/restore"
docker exec "clickhouse-$UUID" chown -R clickhouse:clickhouse /var/lib/clickhouse/backups

# Nothing may write while the data is replaced.
docker stop "api-$UUID" "worker-$UUID"

# Postgres: create the database again, then load the dump. pg_restore --clean
# would keep the tables a newer release added, which breaks the next upgrade.
docker exec "postgres-$UUID" sh -c 'dropdb -U "$POSTGRES_USER" --force "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker exec -i "postgres-$UUID" sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --single-transaction' \
  < "$DIR/postgres.dump"

# ClickHouse: drop the database, so no table a newer release added survives,
# then restore the staged copy. IF EXISTS lets a failed run be run again.
echo "DROP DATABASE IF EXISTS ironside SYNC" | ch
echo "RESTORE DATABASE ironside FROM File('/var/lib/clickhouse/backups/restore')" | ch
docker exec "clickhouse-$UUID" rm -rf /var/lib/clickhouse/backups/restore

echo "restored $COPY into $UUID; api and worker are stopped"
```

1. Create a new Service with the
   [provisioning script](#create-a-managed-instance-with-the-script), on the
   version the backup was taken with. For a proof, create it on the test
   instance's server, with a new slug, such as `--slug test-restore`, and a
   domain only the operator uses. To recover a lost instance instead, first
   comment out its lines in root's crontab, then delete its old Service in
   Coolify, use its slug and domain, set `SERVICE_HEX_64_ENCRYPTION` in the
   new Service to the value in the recovery record and redeploy it. If it
   runs on another server now, point the domain at it. If the recovery
   record notes CAA records for the domain, from a
   [break-in recovery](#recover-from-a-break-in), they let only the old
   server's proxy account order a certificate for it, and refuse the new
   proxy's order. The new proxy registers its account, if it has none, when
   it first tries. Then read the account's URL with
   `jq -r '.[].Account.Registration.uri' /data/coolify/proxy/acme.json` on
   the new server, and replace the old one in the first CAA record with it,
   or ask whoever holds the domain's DNS to. Once
   `dig +short CAA <domain> @1.1.1.1` returns the new record and the old
   record's TTL has passed, restart the proxy in Coolify, and update the
   recovery record. Below, `NEW` is the new Service's uuid: `NEW=<uuid>`.
2. With the provider account, make a restore key that can list and read
   objects and their versions under `daily/<slug>/`, `weekly/<slug>/`,
   `pre-update/<slug>/` and `raw/<slug>/` of the instance whose copy you
   restore, and nothing else
   ([Where the copies go](#where-the-copies-go)). Write it, in the same
   `MC_HOST_offsite=...` form as the server's key, to
   `/root/ironside-restore.env` on the server, readable only by root.
3. Run `ironside-restore "$NEW" daily/<slug>/<stamp>`, or a `weekly` or
   `pre-update` copy. Coolify shows the Service as unhealthy until step 7.
4. For a proof only, turn off every scheduled export, OTLP forward, webhook
   and import in the copy, and ask any raw batch replay still queued or
   running to cancel. The worker would otherwise run the source's: a forward
   without an auth header needs no secret, so it would send the copy's traces
   to the source's collector, and a replay would rewrite the copy's rows. The
   worker ends a replay asked to cancel at its first claim, before it replays
   a batch, once it has released any traces an interrupted batch left
   blocked ([`spec/replay-v1.md`](../spec/replay-v1.md)).

   ```sh
   echo "update export_configs set enabled = false; update otlp_forward_rules set enabled = false; update webhook_rules set enabled = false; update import_sources set enabled = false; update ingest_replays set cancel_requested = true where status in ('queued', 'running');" |
     docker exec -i "postgres-$NEW" sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
   ```

5. Restore MinIO from the mirror, without `--remove`, and check that the
   two counts match:

   ```sh
   MC_IMAGE=$(docker inspect -f '{{.Config.Image}}' "minio-$NEW")
   export MC_HOST_dst="http://ironside:$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "minio-$NEW" |
     sed -n 's/^MINIO_ROOT_PASSWORD=//p')@localhost:9000"
   run_mc() { docker run --rm --user 0 --env-file /root/ironside-restore.env -e MC_HOST_dst --network "container:minio-$NEW" --entrypoint mc "$MC_IMAGE" "$@"; }
   run_mc mirror "offsite/ironside-backups/raw/<slug>/" dst/ironside-raw
   run_mc ls --recursive "offsite/ironside-backups/raw/<slug>/raw/" | wc -l
   run_mc ls --recursive dst/ironside-raw/raw/ | wc -l
   ```

   To bring the raw log back as it was at an earlier time in the last 30
   days, such as before objects were deleted from the copy, copy it with
   `--rewind` instead of the mirror, and count it as it was then. `AT` is
   that time in UTC, such as `AT=2026-12-02T00:00:00Z`:

   ```sh
   run_mc cp --recursive --rewind "$AT" "offsite/ironside-backups/raw/<slug>/" dst/ironside-raw/
   run_mc ls --recursive --rewind "$AT" "offsite/ironside-backups/raw/<slug>/raw/" | wc -l
   run_mc ls --recursive dst/ironside-raw/raw/ | wc -l
   ```
6. Delete `/root/ironside-restore.env` from the server and the restore key
   at the provider. Do this whether steps 3 to 5 worked or not; to try
   again, make a new key.
7. Start them again with `docker start "api-$NEW" "worker-$NEW"` and wait
   until Coolify shows every container healthy. After recovering a lost
   instance, put its crontab lines back with the new uuid, on the server it
   now runs on, and check that `curl -sS -o /dev/null https://<domain>/`
   prints nothing. It fails while the proxy serves its default certificate,
   as when CAA records refused its order (step 1).
8. For a proof, compare the restored instance with the source. Set `SRC` to
   the source's uuid, and send no traces to it between the backup and this
   count:

   ```sh
   for U in "$SRC" "$NEW"; do
     echo "select (select count(*) from projects), (select count(*) from machine_credentials)" |
       docker exec -i "postgres-$U" sh -c 'psql -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
     echo "SELECT (SELECT count() FROM ironside.traces FINAL WHERE is_deleted = 0), (SELECT count() FROM ironside.observations FINAL WHERE is_deleted = 0), (SELECT count() FROM ironside.scores FINAL WHERE is_deleted = 0)" |
       docker exec -i "clickhouse-$U" sh -c 'clickhouse-client --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD"'
   done
   ```

   Then sign in on the restored domain with the test instance's owner
   password and open a trace. The proof passes when every count matches and
   the trace opens. Delete the disposable Service and its volumes in Coolify
   the same day.

Persistent volumes survive container recreation but are not backups. Do not
rename or remove the four `ironside_*_data` mounts during an update.

### Recover from a break-in

Recover every instance on a server that may have been broken into, whether
the [weekly check](#check-the-copies-every-week) or something else found it.
Use only copies as they were before the break-in. A copy written after it
may hold the attacker's changes, such as owner accounts, credentials,
webhooks or forwards they added, or be a dump they wrote themselves, which
`pg_restore` would run as the database's superuser. The stamp in a copy's
name proves nothing, because the server's key can write any name. The write
time the provider stores with each file does.

1. Delete the server's key at the provider at once. Snapshot the server's
   disk at its provider, then cut the server off the network from the
   provider's side, with a provider firewall that drops all traffic or by
   powering it off. A firewall inside the server is not enough: the
   attacker controls it. Until then, a client that still resolves the
   domain to the old address can reach a proxy that holds the domain's
   key, and SDKs do not check whether a certificate was revoked. Its
   instances stay down until they are recovered. Do not use the server
   again until it is rebuilt.
2. Find the earliest time the server may have been broken into, from its
   logs in the snapshot and from the write times of the versions the weekly
   check listed
   (`mc ls --versions offsite/ironside-backups/<key>` prints them). It is no
   later than the first overwrite. When unsure, take an earlier time: an
   older copy loses more data, but a newer one may carry the break-in.
   Below, `AT` is that time in UTC, such as `AT=2026-12-02T00:00:00Z`.
3. With the operator's key, list the instance's copies as they were at
   `AT`:

   ```sh
   for KIND in daily weekly pre-update; do
     mc ls --recursive --rewind "$AT" "offsite/ironside-backups/$KIND/<slug>/"
   done
   ```

   `--rewind` shows each file as it was at `AT`, by its stored write time,
   and leaves out every file written after `AT`, whatever stamp its name
   holds. Choose the newest copy listed with both its `postgres.dump` and its
   `clickhouse/` files, all written well before `AT` by the times `mc`
   prints: a backup that was uploading at `AT` lists only part of its
   `clickhouse/` files. If none is listed, every copy from before the
   break-in has expired, and each one left may carry it: restore none of
   them, and tell the customer.
4. Restore that copy ([Restore an instance](#restore-an-instance)) with
   these changes:
   - Step 1: create the new Service on another server
     (`COOLIFY_SERVER_UUID`), [set that server up](#set-up-each-server), add
     the slug to its key, and point the domain at it. Do not set
     `SERVICE_HEX_64_ENCRYPTION` to the recorded value, which the attacker
     could read: keep the one Coolify generates, and record it instead.
   - Step 3: run `ironside-restore "$NEW" <copy> "$AT"`, so every file is read
     as it was at `AT`. A copy written after `AT` has no file then, and the
     restore stops before it drops anything. If `RESTORE` fails because a
     file of the backup is missing or damaged, as when the copy was still
     uploading at `AT`, run it again with the next older copy. After any
     other error, such as a full disk, fix the cause and run it again with
     the same copy.
   - Step 4: instead of turning off the scheduled rules, revoke every owner
     session and machine credential in the copy, and lock the owner
     password, before `api` starts. Their tokens and the password are
     checked against hashes in Postgres, so any the attacker captured on the
     old server would work again on the new one.

     ```sh
     echo "update owner_sessions set revoked_at = now() where revoked_at is null; update machine_credentials set revoked_at = now(), revoked_by_username = 'operator' where revoked_at is null; update owner_principals set password_hash = 'locked', updated_at = now();" |
       docker exec -i "postgres-$NEW" sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
     ```

     No password matches `locked`, so nobody can sign in until the customer
     claims owner recovery (step 6 below). The customer's SDKs and
     integrations are refused until they have new machine credentials.
   - Step 5: copy the raw log as it was at `AT` with `--rewind "$AT"`, as
     that step shows, instead of mirroring it.
   - Step 7: put the crontab lines back only after step 5 below.
5. With the provider account's key in `mc`'s `provider` alias, delete every
   version written after `AT` under the instance's `daily/<slug>/`,
   `weekly/<slug>/` and `pre-update/<slug>/`.
   `mc ls --versions --recursive` prints each version's write time and id;
   delete one with `mc rm --version-id <id> provider/ironside-backups/<key>`.
   The operator's `offsite` key cannot delete versions. That removes the
   copies the attacker wrote or changed, so no later restore can choose one,
   and the weekly check stops listing their keys. The raw copy needs
   nothing: the next backup mirrors the restored raw log over it.
6. Replace everything the attacker could read on the server, or capture
   there, where Coolify's proxy decrypted every request. Start with the
   certificates, because the rest reaches the customer through them. Send
   the customer nothing below until the domain resolves only to the new
   server from several public resolvers, such as
   `dig +short <domain> @1.1.1.1`, `@8.8.8.8` and `@9.9.9.9`, and the old
   record's TTL has passed since you changed it:
   - The domain's TLS certificates. The old server's proxy held their keys,
     and while the domain pointed at it the attacker could have more
     issued, with the old proxy's ACME account or with one of their own.
     A CA reuses an account's validation of the domain without checking the
     server again, Let's Encrypt for up to 30 days, so either account could
     still order certificates, with new keys, after the domain moved. Stop
     both accounts, then revoke every certificate the new server's proxy did
     not order, from your own machine with `certbot`. The new server's proxy
     has its own ACME account and issues a certificate with a new key: never
     copy the old server's `/data/coolify/proxy/` to it.

     Coolify's Traefik proxy keeps its ACME account's key and URL, and each
     certificate with its key, in `/data/coolify/proxy/acme.json`. Copy that
     file from the snapshot of step 1 to your machine. First deactivate the
     old proxy's account (RFC 8555, section 7.3.6), so that nothing can be
     ordered with it again: save this script as `deactivate-account.mjs`,
     run `node deactivate-account.mjs acme.json`, and check that it prints
     `deactivated` after the account's URL, and that the URL starts with
     `https://acme-v02.api.letsencrypt.org/acme/acct/`: the attacker could
     have changed it in `acme.json`. The old proxy had one account for all
     its instances, so do this once per old server; a refusal that says the
     account is already deactivated is expected for its other instances. If
     the request goes elsewhere or is refused for another reason, go on: the
     CAA records below stop that account too.

     ```js
     // node deactivate-account.mjs <acme.json>: deactivates each ACME account in a Traefik acme.json.
     import { createPrivateKey, sign } from "node:crypto";
     import { readFileSync } from "node:fs";

     const base64url = (data) => Buffer.from(data).toString("base64url");
     for (const { Account } of Object.values(JSON.parse(readFileSync(process.argv[2], "utf8")))) {
       if (!Account) continue;
       const url = Account.Registration.uri;
       // Traefik stores the account key as base64 PKCS#1 DER, an RSA key.
       const key = createPrivateKey({ key: Buffer.from(Account.PrivateKey, "base64"), format: "der", type: "pkcs1" });
       // Let's Encrypt serves its directory at /directory on the account URL's host.
       const directory = await (await fetch(new URL("/directory", url))).json();
       const nonce = (await fetch(directory.newNonce, { method: "HEAD" })).headers.get("replay-nonce");
       const header = base64url(JSON.stringify({ alg: "RS256", kid: url, nonce, url }));
       const payload = base64url(JSON.stringify({ status: "deactivated" }));
       const signature = base64url(sign("sha256", Buffer.from(`${header}.${payload}`), key));
       const response = await fetch(url, {
         method: "POST",
         headers: { "content-type": "application/jose+json" },
         body: JSON.stringify({ protected: header, payload, signature })
       });
       const body = await response.json();
       if (body.status === "deactivated") {
         console.log(url, "deactivated");
       } else {
         console.error(url, response.status, JSON.stringify(body));
         process.exitCode = 1;
       }
     }
     ```

     Then revoke the certificate the old proxy last held, signed with its
     own key, so that Let's Encrypt records `keyCompromise` and refuses the
     key from then on. Run these commands, note the serial `openssl` prints,
     and then delete `acme.json`, `old.pem` and `old.key`:

     ```sh
     jq -r '.[].Certificates[]? | select(.domain.main == "<domain>") | .certificate' acme.json | base64 -d | openssl x509 > old.pem
     jq -r '.[].Certificates[]? | select(.domain.main == "<domain>") | .key' acme.json | base64 -d > old.key
     openssl x509 -noout -serial -in old.pem
     certbot revoke --cert-path old.pem --key-path old.key --reason keyCompromise
     ```

     Next let only the new proxy's account and yours order certificates for
     the domain, with CAA records (RFC 8657). The new proxy registers its
     account when it first orders a certificate, once the domain points at
     it. Read that account's URL on the new server, and your own with
     `certbot show_account` (run `certbot register` first if you have none):

     ```sh
     ssh root@<new server> cat /data/coolify/proxy/acme.json | jq -r '.[].Account.Registration.uri'
     certbot show_account
     ```

     Publish these three records for the domain, replacing any CAA records it
     has. If the customer holds the domain's DNS, ask them to. Check them
     with `dig +short CAA <domain> @1.1.1.1`, `@8.8.8.8` and `@9.9.9.9`.

     ```
     <domain>. CAA 0 issue "letsencrypt.org; accounturi=<the new proxy's account URL>"
     <domain>. CAA 0 issue "letsencrypt.org; accounturi=<your account URL>"
     <domain>. CAA 0 issuewild ";"
     ```

     If `https://<domain>` still serves Traefik's default certificate, as
     when CAA records from an earlier move refused the new proxy's order,
     restart the new server's proxy in Coolify once the records resolve.
     Then note the serial of the new proxy's certificate:

     ```sh
     ssh root@<new server> cat /data/coolify/proxy/acme.json | jq -r '.[].Certificates[]? | select(.domain.main == "<domain>") | .certificate' | base64 -d | openssl x509 -noout -serial
     ```

     A CA must check the records before it issues, so no other account and
     no other CA can order a certificate for the domain, and nobody a
     wildcard. Keep them, and note them in the instance's
     [recovery record](#where-the-copies-go), with who holds the domain's
     DNS. When the domain later moves to another server, or the proxy's
     `acme.json` is lost, the new proxy's first order is refused until its
     account's URL replaces the old one in the first record, as above
     ([Restore an instance](#restore-an-instance), step 1). A CA may still
     issue on a validation up to 8 hours old without checking CAA again, and
     a resolver keeps the CAA answer it cached until that answer's TTL ends:
     the TTL of the records you replaced or, if there were none, the
     negative-caching time, the last field of the zone's SOA record. Wait
     until 8 hours have passed since you cut the old server off in step 1,
     and that TTL since you published the records.

     Then revoke every other unexpired certificate, whenever it was issued,
     by proving control of the domain. This lists them, with the download
     link and issuer of each; `crt.sh` prints serials in lower case and
     `openssl` in capitals. Skip the new proxy's serial and the one already
     revoked.

     ```sh
     curl -fsS 'https://crt.sh/?q=<domain>&exclude=expired&deduplicate=Y&output=json' |
       jq -r '.[] | "\(.serial_number) https://crt.sh/?d=\(.id) \(.issuer_name)"'
     ```

     Run `certbot certonly --manual --preferred-challenges dns -d <domain>`,
     then run
     `certbot revoke --cert-path <certificate from crt.sh> --reason cessationOfOperation`
     for each one listed. Last, revoke and delete the certificate your own
     run issued, with
     `certbot revoke --cert-name <domain> --reason superseded --delete-after-revoke`.
     Let's Encrypt records a certificate your account did not order as
     `cessationOfOperation`, whatever reason you ask for, and blocks no key.
     Chrome, which does not pass every revocation reason on to its users,
     may go on trusting such a certificate until it expires. For a
     certificate from another CA, which `crt.sh` names as its issuer, use
     that CA's own revocation process: the CAA records may stop you proving
     control of the domain there. `crt.sh` can list a certificate hours
     after it was issued, so list them again just before you run
     `owner-recovery.js` below, and revoke any new one as above.
   - The owner password, locked in step 4. Run
     `docker exec "api-$NEW" node apps/api/dist/src/scripts/owner-recovery.js`
     and send the customer the code and the `/recover` link it prints. The
     code works until the `Expires` time it prints, 15 minutes after it was
     issued; if the customer misses it, run the script again. Recovery sets
     a new password and signs out every session.
   - Machine credentials, revoked in step 4. Once the customer has claimed
     recovery, ask them to issue a new one for each SDK and integration and
     set it there.
   - Export, forward, webhook and import-source credentials. The new
     encryption secret cannot read them, so their scheduled runs fail with a
     decryption error. Ask the customer to make new credentials at each
     provider and revoke the old ones, then delete and recreate each export,
     forward, webhook and import source with the new ones. A recreated webhook
     gets a new signing secret.
7. 31 days after you cut the old server off in step 1, when every
   validation of the domain from before has expired at Let's Encrypt, list
   the domain's unexpired certificates on `crt.sh` again, as in step 6.
   Revoke as there each one you did not revoke then, except the new
   proxy's: the serial you noted, and the one its `acme.json` holds now if
   it has renewed since. Any you revoke now may have impersonated the domain
   while step 6 sent the customer their code and credentials: find out how
   it was issued, and replace the owner password and machine credentials
   again as step 6 does.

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
