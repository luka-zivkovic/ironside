# Running Ironside in production

This guide covers what an installation needs beyond
[installing it](self-hosting.md): TLS, secrets, object storage, scaling and
monitoring. Each statement names the code or the spec that makes it true.
Where the code does not settle a question, the guide says so instead of
guessing.

It applies to the two server deployments:

- the generic single-host bundle, [`deploy/self-host/compose.yaml`](../deploy/self-host/compose.yaml)
  ([Self-hosting](self-hosting.md#generic-single-host-release-bundle));
- the Coolify service, [`deploy/coolify.yaml`](../deploy/coolify.yaml)
  ([Coolify](coolify.md)).

The checked-in `docker-compose.yml` is a local stack with fixed development
credentials. Do not run it in production.

## Variable names

A setting can have three names. The API and the worker read the code name.
Each Compose file maps its own name onto it.

| Code name (`apps/api/src/config.ts`, `apps/worker/src/config.ts`) | Self-host bundle | Coolify |
|---|---|---|
| Password in `DATABASE_URL` | `IRONSIDE_POSTGRES_PASSWORD` | `SERVICE_PASSWORD_POSTGRES` |
| `CLICKHOUSE_PASSWORD` | `IRONSIDE_CLICKHOUSE_PASSWORD` | `SERVICE_PASSWORD_CLICKHOUSE` |
| Password in `REDIS_URL` | `IRONSIDE_REDIS_PASSWORD` | `SERVICE_PASSWORD_REDIS` |
| `S3_SECRET_KEY` | `IRONSIDE_MINIO_PASSWORD` | `SERVICE_PASSWORD_MINIO` |
| `METRICS_TOKEN` | `IRONSIDE_METRICS_TOKEN` | `SERVICE_PASSWORD_64_METRICS` |
| `IRONSIDE_ENCRYPTION_SECRET` (read in `packages/shared/src/encryption.ts`) | `IRONSIDE_ENCRYPTION_SECRET` | `SERVICE_HEX_64_ENCRYPTION` |
| `WEB_ORIGINS` | `IRONSIDE_PUBLIC_URL` | `SERVICE_URL_WEB` |
| `AUTH_INSECURE_COOKIES` | `IRONSIDE_AUTH_INSECURE_COOKIES` | fixed at `"false"` |
| `AUTH_TRUST_PROXY` | fixed at `"true"` | fixed at `"true"` |

A setting a Compose file does not map cannot be set through that file's
environment. Add it to the service in `compose.override.yaml` for the
self-host bundle, which trustctl preserves
([`spec/self-host-release-v1.md`](../spec/self-host-release-v1.md)). For
Coolify, it means editing the saved Compose text, which each update replaces
([Coolify](coolify.md#update-an-instance)).

`apps/worker/test/production-guide.test.ts` checks that every variable this
guide names is read by the code or set in one of the Compose files.

## TLS and origins

Nothing in Ironside terminates TLS. The `api` listens on plain HTTP on port
8788 and the `web` container's nginx on port 80
([`apps/web/nginx.conf`](../apps/web/nginx.conf)). Put TLS in front of `web`.

- **One public origin.** nginx in `web` serves the browser app and proxies
  `/api/`, `/v1/` and `/health` to `api`. The browser app calls the API by
  relative paths ([`spec/self-host-release-v1.md`](../spec/self-host-release-v1.md)),
  and SDKs and OTLP exporters can use the same origin. Neither server
  deployment publishes `api`: the self-host bundle publishes only `web`, on
  `IRONSIDE_BIND_ADDRESS` (default `127.0.0.1`) and `IRONSIDE_PORT` (default
  `8080`), and Coolify gives a domain only to `web`, behind its own proxy
  (Traefik), which terminates TLS ([Coolify](coolify.md#status-and-support-boundary)).
- **Self-host bundle.** Run a reverse proxy on the host (Caddy, nginx, a
  cloud load balancer) that terminates TLS and forwards to
  `127.0.0.1:8080`. Keep `IRONSIDE_BIND_ADDRESS` at `127.0.0.1`, so the
  plain-HTTP port is not reachable from outside.
- **`WEB_ORIGINS`** is the list of exact browser origins, comma-separated,
  such as `https://ironside.example.com`: scheme, host and port, with no path
  and no wildcard. Any other value stops the API at startup (`exactWebOrigins`
  in `apps/api/src/config.ts`). Only these origins get credentialed CORS, and
  every owner sign-in and every owner-session `POST`, `PATCH` or `DELETE`
  from another origin gets `403` `untrusted request origin`
  (`trustedBrowserMutation` in `apps/api/src/middleware/owner-session.ts`;
  [`spec/owner-auth-v1.md`](../spec/owner-auth-v1.md)). Once TLS is on, it
  must be the `https://` origin. The self-host bundle sets it from
  `IRONSIDE_PUBLIC_URL`, and Coolify from `SERVICE_URL_WEB`.
- **Secure cookies.** The owner session cookie is `HttpOnly`,
  `SameSite=Lax`, and `Secure` unless `AUTH_INSECURE_COOKIES` is exactly
  `true` (`setOwnerSessionCookie` in
  `apps/api/src/middleware/owner-session.ts`). The self-host bundle defaults
  `IRONSIDE_AUTH_INSECURE_COOKIES` to `true`, so a plain-HTTP first start
  works. **Set `IRONSIDE_AUTH_INSECURE_COOKIES=false` once TLS is on.**
  Coolify sets `AUTH_INSECURE_COOKIES` to `"false"`.
- **`AUTH_TRUST_PROXY`** makes the setup, login and recovery limit
  (`AUTH_RATE_LIMIT_PER_15_MINUTES`, default 10 attempts per client address
  per 15 minutes) key on the first `X-Forwarded-For` entry, or else
  `X-Real-IP`, instead of the connecting address
  (`ownerAuthClientAddress` in `apps/api/src/lib/owner-auth-rate-limit.ts`).
  Both Compose files set it to `"true"`, because `web`'s nginx is the only
  way in to `api` and it replaces both headers with the address it sees
  (`apps/web/nginx.conf`). If you expose `api` some other way, keep it
  `true` only when your proxy is the only way in and it replaces
  `X-Forwarded-For` rather than appending to it. Otherwise a client chooses
  its own limiter address.
- **Known limit: one limiter address behind a proxy.** With a TLS proxy in
  front of `web`, the address nginx sees, and passes on, is the proxy's. All
  clients then share one limiter address: after 10 login attempts from
  anyone in a 15-minute window, sign-in is refused for everyone, the owner
  included, until the window ends. This is so on Coolify, where Traefik connects to
  `web`. The `web` image has no setting to trust the proxy's
  `X-Forwarded-For`. [`spec/owner-auth-v1.md`](../spec/owner-auth-v1.md)
  says login has no username-wide bucket so that a remote caller cannot lock
  the owner out; behind a proxy, the shared address has that effect.
  Setup and recovery have limits of their own, keyed the same way.

## Secrets

These are the secrets an installation needs. Generate each one as 32 random
bytes, written as hex:

```sh
openssl rand -hex 32
```

Use hex, or another value with only letters and digits: the self-host
bundle writes the Postgres and Redis passwords into `DATABASE_URL` and
`REDIS_URL` without escaping them (`deploy/self-host/compose.yaml`).
Coolify generates every one of them from the `SERVICE_PASSWORD_*` and
`SERVICE_HEX_*` names in its Compose file; `deploy/coolify-provision.ts`
only checks that each has a value. For the self-host bundle, trustctl
generates them ([Self-hosting](self-hosting.md#generic-single-host-release-bundle)).

| Secret | Used for | Changing it |
|---|---|---|
| Postgres password | `DATABASE_URL` for `api` and `worker`; `POSTGRES_PASSWORD` for the `postgres` container | The `postgres` image applies `POSTGRES_PASSWORD` only when it first creates the data volume. Change the role's password in Postgres first (`ALTER ROLE ironside PASSWORD ...`), then the variable. Not tested here |
| ClickHouse password | `CLICKHOUSE_PASSWORD` for `api`, `worker` and the `clickhouse` container | Ironside has no procedure for this and none was tested. Check the `clickhouse/clickhouse-server` image's documentation first |
| Redis password | `REDIS_URL` for `api` and `worker`; `--requirepass` for `redis` | `redis` reads it on every start (its `command` in both Compose files), so change the variable and restart all of them together |
| MinIO root password | `S3_SECRET_KEY` for `api` and `worker`; `MINIO_ROOT_PASSWORD` for `minio` | Ironside has no procedure for this and none was tested. Check MinIO's documentation first |
| Metrics token | `METRICS_TOKEN`: the bearer token for the API's `GET /metrics` and the worker's listener ([`spec/metrics-v1.md`](../spec/metrics-v1.md)) | Change it on `api`, `worker` and your Prometheus together. The worker's health check reads it from the container's own environment |
| Encryption secret | `IRONSIDE_ENCRYPTION_SECRET` for `api` and `worker` | Cannot be rotated; see below |

Other credentials are not environment variables. The owner password and
owner sessions, and machine credentials, are stored in Postgres as hashes
([`spec/owner-auth-v1.md`](../spec/owner-auth-v1.md),
[`spec/scoped-machine-credentials-v1.md`](../spec/scoped-machine-credentials-v1.md)).
Rotate a machine credential by creating a new one and revoking the old
([Self-hosting](self-hosting.md#fresh-install)). Browser feedback tokens are
signed with a machine credential's hash, so revoking the credential ends
them ([`spec/feedback-v1.md`](../spec/feedback-v1.md)).

### The encryption secret

`IRONSIDE_ENCRYPTION_SECRET` seals the credentials owners give Ironside for
outbound work: an export's S3 secret key, an OTLP forward's auth header, a
webhook's signing secret, and an import source's LangFuse or LangSmith
credentials (`encryptSecret` callers in `apps/api/src/routes/exports.ts`,
`forwards.ts`, `webhooks.ts` and `import-sources.ts`).

- **How it is used.** `packages/shared/src/encryption.ts` derives an AES-256
  key as the SHA-256 of the secret's text, and seals each value with
  AES-256-GCM and a random 12-byte IV. Any non-empty text is accepted, so
  its strength is the strength of the text: use 32 random bytes. Coolify's
  `SERVICE_HEX_64_ENCRYPTION` is 64 hex characters.
- **Where it must be set.** `api` encrypts when an owner saves a credential,
  and `worker` decrypts on each scheduled run
  ([`spec/scheduler-v1.md`](../spec/scheduler-v1.md)), so both need the same
  value. `api` starts without it, but saving a credential then fails. The
  self-host bundle refuses to start without it.
- **It cannot be rotated.** A stored value is
  `aes-256-gcm:v1:<iv>:<tag>:<ciphertext>`. The prefix names the cipher, not
  a key, and `decryptSecret` tries only the current secret. With a different
  secret, the GCM tag check fails and every scheduled run of a stored
  credential fails with a decryption error. There is no re-encryption
  command and no second key.
- **Changing it anyway** means entering every stored credential again.
  `PATCH` cannot change a credential
  ([`spec/scheduled-destinations-crud-v1.md`](../spec/scheduled-destinations-crud-v1.md),
  [`spec/import-source-scheduling-v1.md`](../spec/import-source-scheduling-v1.md)),
  so delete and create each export, OTLP forward, webhook and import source
  again. A new export, forward or webhook starts at the beginning of the
  trace feed, so it sends every matching trace still in retention once more.
  A new webhook gets a new signing secret, which its receiver must be given.
  A reconnected import source resumes from its saved checkpoint.
- **Back it up apart from the database.** A Postgres backup restored with
  another secret has the same problem
  ([Backups and restore](self-hosting.md#backups-and-restore)). Coolify
  generates it once; do not regenerate it during an update
  ([Coolify](coolify.md#install)), and keep it in each instance's recovery
  record ([Coolify](coolify.md#where-the-copies-go)).

## Object storage

One bucket, `S3_BUCKET` (default `ironside-raw`), holds the raw event log
(`raw/`), pending-ingest intents (`pending-ingest/`), ingest diagnostics
(`failed-ingest/`) and uploaded media (`media/`)
([`spec/ingest-recovery-v1.md`](../spec/ingest-recovery-v1.md),
[`spec/media-v1.md`](../spec/media-v1.md)). It is the only copy of the raw
log, so losing it loses replay and reprocessing
([Backups and restore](self-hosting.md#backups-and-restore)).

### Bundled MinIO

Both server deployments run one MinIO container with one data volume, and
point `S3_ENDPOINT` at `http://minio:9000` with the access key `ironside`
and the MinIO root password as the secret key. That key can do everything
in the bucket, and MinIO keeps one copy of the data, in one volume. Back it
up as in [Backups and restore](self-hosting.md#backups-and-restore) or
[Coolify](coolify.md#back-up-a-managed-instance).

### AWS S3 and compatible services

Point `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` and
`S3_BUCKET` at the service, on both `api` and `worker`.

- **Only the bucket and region are mapped.** Both Compose files fix
  `S3_ENDPOINT` to `http://minio:9000`, `S3_ACCESS_KEY` to `ironside` and
  `S3_SECRET_KEY` to the MinIO root password. The self-host bundle maps
  `IRONSIDE_S3_BUCKET` and `IRONSIDE_S3_REGION`, and Coolify maps
  `S3_BUCKET` and `S3_REGION`. To use another service with the self-host
  bundle, set all five in `compose.override.yaml` on `api` and `worker`.
  Coolify has no supported way: it means editing the saved Compose text on
  every update.
- **Keep the `minio` service.** Both Compose files make `api` and `worker`
  wait for `minio` to be healthy, so they do not start without it. It keeps
  running, unused.
- **Path-style requests.** The client always uses path-style URLs
  (`forcePathStyle: true` in `packages/storage/src/index.ts`), which MinIO
  needs. A service that accepts only virtual-hosted-style URLs will not
  work.
- **Create the bucket yourself.** At startup `api` and `worker` each call
  `ensureBucket`: a `HeadBucket`, then a `CreateBucket` if that fails
  ([`spec/self-host-release-v1.md`](../spec/self-host-release-v1.md)).
  Neither credential needs to create buckets if the bucket exists. Both
  need `HeadBucket`, which `/health` also uses (`healthCheck` in
  `packages/storage/src/index.ts`); on AWS that is `s3:ListBucket` on the
  bucket.
- **Use two credentials** with these object permissions, by prefix:

  | Prefix | `api` | `worker` |
  |---|---|---|
  | `raw/*` | `PutObject`, `GetObject` | `GetObject`; with raw retention on, also `DeleteObject` |
  | `raw/{project}/{yyyy}/{mm}/{dd}/.retention-probes/*` | none | with raw retention on, `PutObject`, `HeadObject`, `DeleteObject` |
  | `pending-ingest/*` | `PutObject` | `PutObject`, `GetObject`, `HeadObject`, `DeleteObject` |
  | `failed-ingest/*` | none | `PutObject`, `GetObject`, `DeleteObject` |
  | `media/*` | `PutObject`, `GetObject` | none |

  The worker also lists the bucket (`ListObjectsV2`). `api` writes raw
  batches and pending intents
  (`apps/api/src/lib/persist-ingest-batch.ts`), reads raw batches for the raw
  events view (`apps/api/src/lib/raw-events.ts`), and writes and reads media
  (`apps/api/src/routes/media.ts`). The worker refuses to take ingest jobs
  until it has checked its pending-intent permissions with a probe under
  `pending-ingest/.internal/` (`verifyPendingIngestStorage`,
  [`spec/ingest-recovery-v1.md`](../spec/ingest-recovery-v1.md)). Raw
  retention is on by default; the sweep and its probes are in
  [`spec/raw-retention-intents-v1.md`](../spec/raw-retention-intents-v1.md).
  To keep the raw log as an archive, set `RAW_RETENTION_EXECUTION_ENABLED`
  to `false` on every worker and deny `DeleteObject` on `raw/*`.
- **No bucket-wide Object Lock.** A bucket-wide write-once default is not
  compatible with raw retention or with the pending and failed prefixes,
  which the worker deletes from. Use prefix-scoped immutability for `raw/` if
  you turn raw retention off.
- **Versioning and replication** are the storage service's own features;
  Ironside neither needs nor checks them. Turn on versioning to recover from
  a deletion, and expect deleted raw objects to stay as old versions until
  your lifecycle rules remove them.

Export destinations are separate buckets with their own credentials, set
per export by owners
([`spec/scheduled-export-v1.md`](../spec/scheduled-export-v1.md)). When
`ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS` is `false`, their endpoints, and
import base URLs, may not be private addresses
([Configuration](self-hosting.md#configuration)). That setting does not
apply to `S3_ENDPOINT`.

## Scaling

### What can run as more than one replica

- **`api`.** Every piece of shared state is in Postgres or Redis: the
  per-project rate limit and the owner-auth limit are Redis counters, so all
  replicas share one count
  ([`spec/rate-limiting-quotas-retention-v1.md`](../spec/rate-limiting-quotas-retention-v1.md),
  `apps/api/src/lib/owner-auth-rate-limit.ts`), and owner sessions are rows
  in Postgres ([`spec/owner-auth-v1.md`](../spec/owner-auth-v1.md)).
  Concurrent starts are safe: Postgres migrations run in one transaction
  under an advisory lock, ClickHouse migrations are safe to run twice, and
  two `ensureBucket` calls racing to create the bucket both succeed
  ([`spec/self-host-release-v1.md`](../spec/self-host-release-v1.md)).
  `web`'s nginx proxies to the name `api` with a fixed `proxy_pass` and no
  `resolver` (`apps/web/nginx.conf`), so nginx looks the name up when it
  starts: restart `web` after changing how many `api` replicas run.
- **`worker`.** Ingest jobs come from one BullMQ queue in Redis, and a job's
  id is its batch id, so the same batch is never queued twice
  (`enqueueBatch` in `packages/queue/src/index.ts`). Every replica also runs
  all seven periodic loops ([`spec/scheduler-v1.md`](../spec/scheduler-v1.md)),
  and each loop is safe to run on several replicas:

  | Loop | Why it is safe on several replicas |
  |---|---|
  | Exports, OTLP forwards, webhooks | Rows are claimed with `for update skip locked`. A run that outlasts its interval can be claimed again by another replica; a feed position is saved only if it has not moved, so a duplicate run can repeat an upload or a webhook but never goes back ([`spec/scheduler-v1.md`](../spec/scheduler-v1.md), [`spec/webhooks-v1.md`](../spec/webhooks-v1.md)) |
  | Imports | Claimed with `for update skip locked`; a run whose checkpoint another live run holds returns at once ([`spec/import-source-scheduling-v1.md`](../spec/import-source-scheduling-v1.md)) |
  | Environment registry | Claimed with `for update skip locked` and a 5-minute lease ([`spec/scheduler-v1.md`](../spec/scheduler-v1.md)) |
  | ClickHouse retention | Each replica runs a pass on start and every `RETENTION_INTERVAL_MS`; passes take an exclusive Postgres advisory lock, so they run one at a time ([`spec/rate-limiting-quotas-retention-v1.md`](../spec/rate-limiting-quotas-retention-v1.md)) |
  | Ingest recovery | Several replicas may find the same intent; stable job ids make that harmless ([`spec/ingest-recovery-v1.md`](../spec/ingest-recovery-v1.md)) |
  | Raw retention sweep | One advisory lock lets one replica delete at a time; the others stop and try at their next interval ([`spec/raw-retention-intents-v1.md`](../spec/raw-retention-intents-v1.md)) |
  | Replays | Claimed with `for update skip locked` and a lease, one active replay per project ([`spec/replay-v1.md`](../spec/replay-v1.md)) |

  Set every worker setting the same on every replica, in particular
  `RAW_RETENTION_EXECUTION_ENABLED`, `DEFAULT_RETENTION_DAYS` and
  `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS`.
- **`web`** serves static files and proxies; it holds no state.

### What runs as one instance

Postgres, ClickHouse, Redis and MinIO each run as one container in both
Compose files, and nothing in Ironside sets up replication or failover for
them.

- **ClickHouse** tables are plain `MergeTree` and `ReplacingMergeTree`, with
  no `ON CLUSTER` and no `Replicated` engines (`packages/clickhouse/migrations/`).
  Running it as a cluster is not supported.
- **Redis** is reached at one host and port. The queue connection reads the
  host, port, user, password and database from `REDIS_URL` and ignores its
  scheme (`connectionFromUrl` in `packages/queue/src/index.ts`), so a
  `rediss://` URL does not turn on TLS for the queue. Nothing configures
  Sentinel or Redis Cluster. Losing Redis loses queued jobs, which ingest
  recovery rebuilds from the pending intents in object storage
  ([`spec/ingest-recovery-v1.md`](../spec/ingest-recovery-v1.md)).
- **Postgres** is reached through `DATABASE_URL`. A managed Postgres works
  in principle, but no deployment here is tested against one.
- **MinIO** is one container; for redundancy use a storage service, as
  above.

### What limits throughput

- **Ingest jobs per worker.** Each worker processes 4 ingest jobs at once.
  This is set in code, not by a variable (`createIngestWorker` in
  `packages/queue/src/index.ts`, called without `concurrency` in
  `apps/worker/src/index.ts`). Add worker replicas to process more. A failed
  job is tried 5 times, backing off from 1 second.
- **Per-project write rate.** Ingest, OTLP, media uploads and score writes
  share one budget per project per minute, `DEFAULT_RATE_LIMIT_PER_MINUTE`
  (default 300), which an owner can change per project; a request over it
  gets `429`
  ([`spec/rate-limiting-quotas-retention-v1.md`](../spec/rate-limiting-quotas-retention-v1.md)).
- **Request size.** The API refuses bodies over 10 MiB with `413`
  (`MAX_REQUEST_BODY_BYTES` in `apps/api/src/app.ts`). Requests through
  `web` meet a lower limit first: `apps/web/nginx.conf` sets no
  `client_max_body_size`, so nginx's default of 1 MiB applies, and nginx
  answers `413` to a larger ingest batch or media upload. Send large
  batches in smaller pieces.
- **Scheduled work.** Each tick claims at most 25 rows per table, runs them
  one after another, and starts every `SCHEDULER_TICK_INTERVAL_MS` (default
  30 seconds) ([`spec/scheduler-v1.md`](../spec/scheduler-v1.md)). An export
  run sends at most 10,000 traces and a forward run 5,000; the rest goes on
  the next tick ([`spec/scheduled-export-v1.md`](../spec/scheduled-export-v1.md),
  [`spec/otlp-forwarding-v1.md`](../spec/otlp-forwarding-v1.md)).
- **Replays** run at most `REPLAY_BATCH_SIZE` batches per project every
  `REPLAY_INTERVAL_MS`, however many workers run
  ([`spec/replay-v1.md`](../spec/replay-v1.md)).
- **Postgres connections.** Each `api` and `worker` process has a main
  connection pool and two lock pools (`packages/db/src/langfuse-field-provenance.ts`,
  `packages/db/src/evaluator-lifecycle-fence.ts`), with node-postgres's
  default of 10 connections each, so one process can hold up to 30. The
  Compose files leave Postgres at its default of 100 connections. Count 30
  per replica before adding replicas.
- **Container limits.** The Coolify service gives each container a memory
  and a CPU limit, with small-instance defaults; ClickHouse uses at most 80%
  of its limit and Redis 60% ([Coolify](coolify.md#resource-limits)). When
  Redis reaches its cap it refuses writes instead of dropping jobs, so
  ingest requests fail until the queue drains: the rate limiter and the
  queue both write to Redis. The self-host bundle sets no limits, and its
  Redis has no memory cap.
- **No measured figures.** No throughput numbers are recorded for any size
  of instance. `load/` has a latency smoke test and a burst script
  (`load/heavy-burst.mjs`, used by the [release drills](release-drills.md))
  to measure your own.

## Monitoring

### Endpoints

- **`GET /health`** on `api`, also reachable through `web`, returns `200`
  when Postgres, ClickHouse, Redis and object storage all answer, and `503`
  with each store's status when one does not (`checkHealth` in
  `apps/api/src/health.ts`). Point an external uptime check at
  `https://<your domain>/health`.
- **`GET /metrics`** on `api`'s port is off (`404`) until `METRICS_TOKEN` is
  set, and then needs `Authorization: Bearer <token>`. Through `web` it is
  not reachable: nginx proxies only `/api/`, `/v1/` and `/health`.
- **The worker's listener** serves `GET /metrics` on `METRICS_PORT` (default
  `9464`) and is the worker's container health check. Unlike the API, it
  needs the token only when `METRICS_TOKEN` is set, and without it serves
  metrics to anyone (`serve` in `apps/worker/src/metrics.ts`). Both server
  deployments always set the token.
- **Scrape on the Compose network.** Neither server deployment publishes
  either port. Scrape `api:8788` and `worker:9464` from a Prometheus on the
  Compose network ([`spec/metrics-v1.md`](../spec/metrics-v1.md)). You may
  publish the worker's port instead, with `METRICS_TOKEN` set, bound to a
  private address: Docker-published ports bypass host firewalls such as ufw.
- **Do not publish `api`'s port 8788.** Both Compose files set
  `AUTH_TRUST_PROXY` to `"true"`, so a client that reaches 8788 directly
  sends its own `X-Forwarded-For` and gets a fresh sign-in limit on every
  attempt, and owner sign-in goes over plain HTTP
  ([TLS and origins](#tls-and-origins)). If you must publish it, bind it to
  a private address and set `AUTH_TRUST_PROXY` to `"false"` on `api` in the
  self-host bundle's `compose.override.yaml`. Sign-in through `web` is then
  limited by `web`'s address, one address for every client, as it already
  is behind a TLS proxy.

With several replicas, scrape each one. Counters are per process. The queue
gauges are read from Redis at scrape time, so every worker reports the same
queue-wide numbers: use `max`, not `sum`, across replicas.

### Alerts worth setting

Ironside ships no alert rules or dashboards
([`spec/metrics-v1.md`](../spec/metrics-v1.md)). The metric names below are
from that spec; the thresholds are suggestions to tune for your traffic.

| Signal | Suggested alert | What it means |
|---|---|---|
| `/health` from outside | Not `200` for 2 minutes | A store is down, or `api` or the proxy is. The response names the store |
| `ironside_ingest_queue_waiting` | `max` above 0 for 15 minutes | Workers are not keeping up. Add worker replicas, or check that workers are running |
| `ironside_ingest_queue_failed` | Any increase over 15 minutes | Jobs used up their 5 attempts. Failed jobs are kept (`removeOnFail: false` in `packages/queue/src/index.ts`), so this gauge only grows: alert on change, not on value |
| `ironside_worker_batches_failed_total` | Rate above 0 for 15 minutes | Ingest jobs are failing and being retried |
| `ironside_ingest_events_dead_lettered_total` | Any increase | Events the worker could not map. Owners list them with `GET /api/v1/projects/:projectId/ingest-failures`, which points to each raw payload; rows are purged after 30 days ([`spec/dead-letters-v1.md`](../spec/dead-letters-v1.md)) |
| `ironside_scheduler_runs_total{outcome="error"}` | Any increase, by `subsystem` | An export, forward, webhook, import, retention pass, recovery pass, raw retention sweep or replay failed. A decryption error here usually means the encryption secret changed |
| `ironside_scheduler_runs_total{outcome="success"}` | No increase for `subsystem="ingest-recovery"` in 10 minutes | Ingest recovery, which runs every 30 seconds by default, has stopped succeeding, or no worker is running |
| `ironside_ingest_batches_recovered_total` | Any increase, as a warning | Queue jobs were lost, such as by a Redis restart, and recovery queued them again |
| `ironside_http_requests_total` | `status=~"5.."` above 1% of requests for 10 minutes | The API is failing requests |
| `ironside_http_requests_total` | `status="429"` rising | Projects are reaching their write rate limit, or sign-in attempts their limit |
| `ironside_http_request_duration_seconds` | p95 of ingest routes above 0.5 s for 10 minutes | Slow ingest acknowledgements; they normally take 5–50 ms ([`spec/metrics-v1.md`](../spec/metrics-v1.md)) |
| `ironside_environment_registry_overflow_total` | Any increase, as a warning | A project has more than 100 environment names ([`spec/environments-v1.md`](../spec/environments-v1.md)) |

Ironside exports no metrics for Postgres, ClickHouse, Redis or MinIO, nor
for disk space. Watch the volumes' free space and Redis memory with your
host's monitoring or each store's own exporter. On Coolify, Redis at its cap
refuses writes, and ingest with it.

## What the code does not settle

- How to change the ClickHouse or MinIO password on a running installation.
- Running Postgres, ClickHouse, Redis or MinIO as more than one node.
- Throughput for a given instance size.
- Trusting a proxy's `X-Forwarded-For` in `web`'s nginx, so the owner-auth
  limit keys on the real client behind a TLS proxy.
- HTTP security headers, such as HSTS: neither nginx in `web` nor the API
  sets them. Add them at your TLS proxy if you want them.
