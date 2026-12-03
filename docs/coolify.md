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
   Never use `latest`, `main`, or another floating value.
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
