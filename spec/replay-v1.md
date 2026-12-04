# Raw batch replay v1

Status: implemented. Owner: `apps/worker/src/replay/replay-runner.ts`,
`apps/worker/src/processors/ingest.ts` (`replay` option),
`packages/db/src/ingest-replays.ts`,
`packages/db/migrations/0007_ingest_replays.sql`,
`apps/api/src/routes/replays.ts`, `packages/shared/src/replay.ts`.

## Purpose

Raw batches are immutable in object storage at
`raw/<projectId>/<yyyy>/<mm>/<dd>/<batchId>.json` (`spec/ingest-recovery-v1.md`).
After a mapper fix, such as reading new OpenTelemetry attributes, the rows
already stored keep their old projection. A replay processes chosen batches
again with today's code, through the same materialization step live ingest
uses, so the stored rows become what today's code writes for them.

## Routes

Owner session only, under the project (`spec/project-session-routing-v1.md`).
A foreign or unknown project, or a replay id from another project, is the same
`404`. Machine credentials cannot reach these routes.

- `POST /api/v1/projects/:projectId/replays` creates a replay. The body holds
  exactly one selection:
  - `{ "receivedFrom": "<ISO 8601>", "receivedTo": "<ISO 8601>" }`: every batch
    of the project whose `receivedAt` is in `[receivedFrom, receivedTo)`.
    `receivedFrom` must be before `receivedTo`, and the range at most 366 days.
  - `{ "batchIds": ["<ULID>", ...] }`: 1 to 1,000 distinct batch ids, each a
    26-character upper-case ULID, as the API generates them.

  The response is `201` with the replay. A second replay while one is
  `queued` or `running` for the project is `409`
  `{ "error": "a replay is already in progress for this project", "replayId": ... }`.
  An invalid body is `400` with the validation issues.
- `GET /api/v1/projects/:projectId/replays?limit=<1-100, default 20>` lists the
  project's replays, newest first.
- `GET /api/v1/projects/:projectId/replays/:replayId` returns one replay.
- `POST /api/v1/projects/:projectId/replays/:replayId/cancel` cancels it. A
  queued replay is cancelled at once. A running one gets `cancelRequested` and
  stops after the batch it is processing; that batch finishes, since its
  writes are idempotent. Cancelling a cancelled replay returns it unchanged;
  cancelling a succeeded or failed one is `409`.

A replay (`ingestReplaySchema`) carries `id` (`replay_<ulid>`), `projectId`,
`status` (`queued`, `running`, `succeeded`, `failed` or `cancelled`), its
selection (`receivedFrom` and `receivedTo`, or `batchIds`), progress
(`batchesReplayed`, `batchesSkipped` by reason, `lastBatchId`,
`lastReceivedAt`), `limitReached`, `error`, `cancelRequested`, `createdAt`,
`startedAt` and `finishedAt`. There is no web screen.

## What is replayed, in what order

- **Range.** The worker lists the project's day prefixes from the day of
  `receivedFrom`, or of the retention cutoff when that is later, to the day of
  `receivedTo`, in UTC, oldest first, and each day's batches in key order.
  Days wholly before the cutoff are not listed or counted. Keys are batch ULIDs, so this is the order the API
  received them in. Only direct children named `<batchId>.json` are batches;
  `.retention-probes/` objects are ignored. A batch whose `receivedAt` falls
  outside the range is passed over and not counted.
- **Batch ids.** Ids are replayed in sorted order, which is ULID time order. A
  ULID gives the time the API generated it, a few milliseconds from the
  batch's `receivedAt`, so the worker looks for the object under that UTC day,
  then the day before and the day after. Only this project's prefix is
  searched.
- Batches are processed one at a time, never in parallel within a replay.

A batch is skipped, and counted under its reason, when:

| Reason | When |
|---|---|
| `missing` | No raw object exists for the id under the project's prefix (wrong id, another project's id, or already deleted). |
| `pending` | Its `pending-ingest/` intent still exists. Live ingest has not finished it and will process it with today's code; replaying it too would only race that job. |
| `expired` | Its `receivedAt` is before the project's retention cutoff (now minus `retentionDays`, or `DEFAULT_RETENTION_DAYS`), or raw retention has started or finished deleting it (`spec/raw-retention-intents-v1.md`). |
| `invalid` | The object fails the batch schema, or names another project. |

A replay stops after it has examined 10,000 batches (`MAX_REPLAY_BATCHES`,
replayed plus skipped). It then succeeds with `limitReached: true`; the owner
starts another replay from `lastReceivedAt` to go on. A list never reaches the
limit.

## What replaying a batch does

The worker runs the batch through the live materialization step
(`createBatchMaterializer`, `apps/worker/src/processors/ingest.ts`), with the
batch's original `receivedAt`, under the same LangFuse merge locks, evaluator
write fence and raw-retention object lock. It writes the same rows, raw-event
references, dead letters and environment observations a live job would.
It differs from a live job in three ways: it does not delete a pending-ingest
intent, it publishes evaluator activity under its own id, and it raises an
evaluator barrier (below).

Every write is an upsert versioned by the batch's `receivedAt`, so a replay
converges to what today's code would have written had the batch first arrived
now:

- A whole-row trace, observation or score upsert replaces the stored row of
  the same version. ClickHouse's ReplacingMergeTree keeps the most recently
  inserted row when versions tie, so the replayed row wins.
- When a stored row is newer than the batch (a later batch wrote the record),
  the replayed row is stale and is not written (`moved-rows.ts`). Only the
  newest batch that wrote a record decides its row. Replaying an older batch
  alone does not change a record a later batch rewrote; replay that later
  batch too. A replay never adds batches the owner did not select.
- LangFuse-compatible rows merge field by field (`spec/langfuse-compat-v1.md`).
  A field the replayed batch sent wins unless a later batch sent it too, since
  field times tie with the replayed batch's own.
- Cost is derived again from today's project prices and price table
  (`spec/cost-pricing-v1.md`). A client-sent cost is never touched.
- Rows that the old code wrote and today's code no longer produces, such as an
  observation under an id the mapper no longer generates, are left in place.
  A replay writes; it never deletes.

**Scores.** Score upserts follow the same rules. Scores on traces the batch
did not otherwise touch move the trace score feed, so scheduled exports send
those scores again. Evaluator score receipts are marked materialized again,
which changes nothing.

**Dead letters.** Events that still fail mapping are recorded again with new
ids, as a retried batch records them (`spec/dead-letters-v1.md`). An event a
mapper fix now accepts is written; its old dead-letter row stays until the
30-day purge.

## Downstream consumers

A replayed trace or observation is new evaluator-visible content, so the
worker publishes a new trace version (`spec/evaluator-integration-v1.md`)
under activity id `replay:<replayId>:<batchId>`. A retry of the same batch in
the same replay reuses that id and publishes nothing more; a later replay of
the batch publishes again. `sourceActivityAt` is the batch's `receivedAt`, so
the settlement clock does not move and an old trace is settled at once.

Scheduled exports, OTLP forwards and webhooks read the same feed
(`settled-trace-feed.ts`), so every trace a replayed batch touches is sent to
them again under its new version, as for any later write to the trace. This
happens whether or not the replay changed the trace's rows.

**Evaluator barrier.** Live ingest stops evaluator reads of a trace while its
rows are written by marking the batch's raw-event reference pending. A
reference the live job already applied cannot be marked pending again, since
ClickHouse keeps the highest `applied`. A replay instead inserts one
`ingest_replay_barriers` row per trace the batch touches, with the batch's
raw object key, before its first ClickHouse write, and deletes them after
publication and the applied raw-event references.
`listPendingEvaluatorImportTraceIds` returns these traces with the pending
pull imports, so the evaluator routes, exports, forwards and webhooks treat
them as pending (`409`, or a blocked feed page) for that window. The replay
still writes the pending references a live job writes. They change nothing
for a reference already applied, but they are the only reference of a trace
today's mapper produces from the batch for the first time, and they keep raw
retention off the object while its rows are written.

A batch that throws or whose worker dies leaves its barrier rows up, and can
leave such a first reference pending. The worker settles the rows each time
it claims the replay, and again when the replay ends with any status. Under
the batch's raw-retention object lock, it publishes those traces under
`replay:<replayId>:settle:<ulid>`, a fresh id each time so each settlement is
a new version, writes their references to the batch's object as applied,
then deletes the rows. It writes no reference when retention has started or
finished deleting the object; the batch wrote none there, because retention
skips an object with a pending reference. The content the batch already
wrote therefore gets a version even when the retried batch is then skipped
(for example, it has passed the retention cutoff), and no trace stays
blocked, behind the barrier or a pending reference. Only the lease holder
settles: a worker renews its lease first and stops if it lost it.

## Retention

- A batch received before the project's retention cutoff is skipped, even
  when its raw object still exists (the sweep runs every 15 minutes, and raw
  deletion can be off). This keeps a replay from bringing back data that
  ClickHouse retention dropped by partition.
- A batch whose raw-retention intent is `executing` or `complete` is skipped
  under the per-object lock, as live ingest skips it.
- A row retention tombstoned carries a newer version than any batch, so a
  replayed row never replaces a tombstone.
- A batch received inside the window can hold a trace whose own timestamp is
  older than the cutoff. Live ingest writes such a trace and the next retention
  pass removes it; a replay does the same.

## Limits

The project's quotas are its retention window (above) and its
`rateLimitPerMinute` override (`spec/rate-limiting-quotas-retention-v1.md`);
there is no volume quota. A replay is bounded by:

- one `queued` or `running` replay per project, enforced by a partial unique
  index;
- 1,000 ids per list, a 366-day range, and 10,000 examined batches per replay;
- a processing rate (`replayPace`). Each claim processes at most
  `REPLAY_BATCH_SIZE` batches (default 50), and the replay is not claimed
  again for `REPLAY_INTERVAL_MS` (default 10,000), so with the defaults a
  project replays at most 300 batches a minute however many workers run. A
  project with a `rateLimitPerMinute` override replays no faster than that
  many batches a minute: a claim takes `floor(rateLimitPerMinute ×
  REPLAY_INTERVAL_MS / 60,000)` batches (at least 1, at most
  `REPLAY_BATCH_SIZE`) and the next claim waits until that many batches fit
  in the limit. A project without an override is paced by the worker
  settings alone, because `DEFAULT_RATE_LIMIT_PER_MINUTE` is an API setting
  the worker does not read.

Replays do not go through the ingest queue, so live batches never wait behind
them, and they do not count against the project's HTTP rate limit.

## Running

Each worker runs a replay loop every `REPLAY_INTERVAL_MS`. A tick claims due
replays one at a time (`claimDueIngestReplay`: `queued` or `running`,
`next_run_at` reached, lease free or expired; `for update skip locked`), takes
a five-minute lease with a fresh token, settles any barrier left from an
earlier claim, and processes up to the paced number of batches. After each batch it saves the cursor (the last
raw key for a range, the last batch id for a list) and the counters, and
renews the lease, all fenced by the lease token. A worker that lost its lease
stops without writing. A crashed worker's replay is taken over when the lease
expires and resumes after the saved cursor; the interrupted batch is replayed
again, which is idempotent. A batch that outlives the lease can overlap with
the worker that took over; both write the same rows.

A batch that throws ends the tick and is tried again on the next one. After 5
failed attempts at the same batch the replay ends `failed`, with
`batch <batchId>: <message>` as its `error`; `lastBatchId` is the last batch
that finished. A failure outside a batch, such as looking up raw objects,
settling a barrier or saving progress, frees the lease and records its
message as `error`, and counts as an attempt too: the claim after the fifth
ends the replay `failed`, once it has settled the barrier.

A worker that is shutting down finishes the batch in flight, frees the lease
and stops before it closes its connections, so the batch releases its own
barrier and the next claim carries on from the cursor.

## Verified

`apps/worker/test/replay-runner.test.ts` runs against Postgres, ClickHouse and
MinIO, in its own schema and database. It covers:

- a trace whose stored row came from an older mapper being rewritten by a
  replay, with a new evaluator version, and the batch releasing its own
  barrier;
- the barrier held over every ClickHouse write of a batch;
- a trace first mapped by a batch whose row write keeps failing: after the
  replay fails, its reference is applied and nothing is left pending;
- a range replayed in receivedAt order that leaves a batch outside the range
  alone, and another project's batch id counted `missing` with that
  project's trace unchanged;
- `pending`, `expired`, `missing` and `invalid` skips;
- a range resuming after its cursor on each claim, across days, and a list
  resuming after its cursor;
- a cancel during a claim stopping after the batch in flight, and a cancel
  between claims ending the replay at the next claim;
- a leased replay left to its holder until the lease expires;
- five failed attempts at a batch ending the replay `failed`, with the
  barrier blocking evaluator reads until it is settled;
- a barrier left by an interrupted batch being settled at the next claim,
  while the replay goes on, when the batch is then skipped;
- five failures outside a batch ending the replay `failed`;
- a stopped loop finishing the batch in flight and freeing the lease.

`apps/worker/test/replay-config.test.ts` covers the settings, their presence
in all three Compose files, and the pace a `rateLimitPerMinute` override
sets.

`apps/api/test/replays.test.ts` covers create, list, get and cancel, `401`
without a session, `409` for a second active replay and for cancelling a
finished one, `404` for another project's replay id and for another
organization's project, and `400` for invalid selections.
`packages/shared/test/replay.test.ts` covers the request schema and the key
helpers.
