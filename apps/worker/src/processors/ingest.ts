import type { ClickHouseClient } from "@ironside/clickhouse";
import {
  deleteMovedObservationRows,
  deleteMovedScoreRows,
  deleteMovedTraceRows,
  hasPendingRawObjectRefs,
  insertObservations,
  insertRawEventRefs,
  insertScores,
  insertTraces
} from "@ironside/clickhouse";
import {
  getRawRetentionIntent,
  hasUnmaterializedEvaluatorScoreReceiptBatch,
  holdIngestReplayBarrier,
  listEvaluatorPublishedTraceIdsForActivity,
  markEvaluatorScoreReceiptMaterialized,
  publishEvaluatorTraceActivities,
  publishTraceScoreActivity,
  recordIngestFailures,
  recordLangfuseFieldSentAt,
  releaseIngestReplayBarrier,
  withLangfuseMergeLocks,
  withEvaluatorDataWriteFence,
  withRawRetentionObjectLock,
  type RecordIngestFailureInput
} from "@ironside/db";
import {
  mapLangfuseIngestionRequest,
  mapNativeEvents,
  mapOtlpTraceRequest,
  type MappedLangfuseRows
} from "@ironside/mappers";
import type { IngestBatch, Observation, QueueMessage, Score, Trace } from "@ironside/shared";
import {
  ingestBatchSchema,
  langfuseIngestionRequestSchema,
  otlpExportTraceServiceRequestSchema,
  pendingIngestObjectKeyForRaw
} from "@ironside/shared";
import type { ObjectStorage } from "@ironside/storage";
import type { Job } from "bullmq";
import type { Pool } from "pg";
import { ulid } from "ulid";
import { observeTraceEnvironments } from "../environments/environment-registry.js";
import { enrichObservationCosts } from "./cost-enrichment.js";
import { foldLangfuseRows, langfuseEntities, mergeLangfuseRows } from "./langfuse-merge.js";
import { resolveMovedRows } from "./moved-rows.js";

export interface IngestProcessorDeps {
  storage: ObjectStorage;
  clickhouse: ClickHouseClient;
  pool: Pool;
  /** Enables the Postgres coordination/tombstone guard only during an intentional raw-retention rollout. */
  retentionExecutionEnabled?: boolean;
  /** Metrics hook — called once per batch that dead-lettered anything, with the count. */
  onDeadLetter?: (count: number) => void;
  /** Bounded-cardinality metric hook; values/project ids are never labels. */
  onEnvironmentRegistryOverflow?: (count: number) => void;
}

/**
 * A job can fail after its evaluator publication committed but before the
 * final raw-ref acknowledgement. The worker failure hook calls this recovery
 * step so an exhausted post-publication retry cannot leave the feed blocked.
 */
export async function settlePublishedEvaluatorTraceRefs(
  deps: Pick<IngestProcessorDeps, "storage" | "clickhouse" | "pool">,
  message: QueueMessage
): Promise<number> {
  const traceIds = await listEvaluatorPublishedTraceIdsForActivity(deps.pool, {
    projectId: message.projectId,
    activityId: message.batchId
  });
  if (traceIds.length === 0) return 0;
  const batch = ingestBatchSchema.parse(await deps.storage.getJson(message.objectKey));
  await insertRawEventRefs(
    deps.clickhouse,
    traceIds.map((traceId) => ({
      projectId: message.projectId,
      traceId,
      objectKey: message.objectKey,
      receivedAt: batch.receivedAt
    })),
    batch.receivedAt,
    true
  );
  return traceIds.length;
}

/**
 * Terminal jobs with an evaluator publication can safely settle and move to
 * diagnostics. A pre-publication job that already wrote a pending snapshot
 * ref must instead be retried: quarantining its durable intent would strand
 * the trace behind that marker forever.
 */
export async function recoverTerminalEvaluatorTraceRefs(
  deps: Pick<IngestProcessorDeps, "storage" | "clickhouse" | "pool">,
  message: QueueMessage
): Promise<"quarantine" | "retry"> {
  if (await settlePublishedEvaluatorTraceRefs(deps, message) > 0) {
    return "quarantine";
  }
  if (await hasUnmaterializedEvaluatorScoreReceiptBatch(deps.pool, {
    projectId: message.projectId,
    batchId: message.batchId
  })) {
    return "retry";
  }
  return await hasPendingRawObjectRefs(
    deps.clickhouse,
    message.projectId,
    message.objectKey
  ) ? "retry" : "quarantine";
}

/**
 * Consumes one queued batch reference: fetch the raw envelope from object
 * storage, map each source's events to domain rows, and batch-insert into
 * ClickHouse. Unmappable individual events are dead-lettered (persisted to
 * ingest_event_failures with a pointer to the raw batch object) and
 * skipped rather than failing the whole batch — one malformed event must
 * not block the rest of a project's traces. The LangFuse compat route's
 * 207 response still optimistically reports every event accepted once the
 * outer envelope parses (the API edge can't see this worker-side mapping
 * outcome — see spec/langfuse-compat-v1.md); the dead-letter table is now
 * the queryable record of what was actually dropped and why.
 *
 * Dead-letter persistence is best-effort: a failure writing the failure
 * rows themselves must never fail the batch (the trace data DID insert) —
 * it logs and falls back to the old log-only behavior for that batch.
 *
 * A storage/ClickHouse failure throws so BullMQ retries the whole job.
 * Retries are safe *for the same batch* because domain rows and raw-event
 * refs use the batch's fixed receivedAt (not wall-clock time) and their
 * ReplacingMergeTree keys eventually collapse duplicates. Dead-letter rows use a per-attempt ulid
 * id, so a retried batch CAN record the same event's failure twice — accepted:
 * duplicates in a diagnostics table are better than inventing a cross-retry
 * idempotency scheme for rows whose whole purpose is "look at me".
 */
export function createIngestProcessor(deps: IngestProcessorDeps) {
  const materializeBatch = createBatchMaterializer(deps);
  return async function processIngestBatch(job: Job<QueueMessage>): Promise<void> {
    await materializeBatch(job.data);
  };
}

export interface MaterializeOptions {
  /**
   * Set when an owner's replay re-runs an already processed batch
   * (spec/replay-v1.md). The batch's evaluator activity is published under
   * `replay:<replayId>:<batchId>`, its traces sit behind a replay barrier
   * while their rows are rewritten, and no pending-ingest intent is deleted.
   */
  replay?: { replayId: string };
  /** The batch, when the caller already read it from `message.objectKey`. */
  batch?: IngestBatch;
}

/** `retention` when raw retention has started or finished deleting the batch, which is then left alone. */
export type MaterializeOutcome = "materialized" | "retention";

/** Evaluator activity id of a batch materialized by a replay. */
export function replayActivityId(replayId: string, batchId: string): string {
  return `replay:${replayId}:${batchId}`;
}

/**
 * The materialization step shared by live ingest jobs and replays: map one
 * stored batch and write its rows, raw references and publications.
 */
export function createBatchMaterializer(deps: IngestProcessorDeps) {
  return async function materializeBatch(
    message: QueueMessage,
    options: MaterializeOptions = {}
  ): Promise<MaterializeOutcome> {
    const { projectId, objectKey } = message;
    const { replay } = options;
    const processUnlocked = async (): Promise<void> => {
      const batch = options.batch ?? ((await deps.storage.getJson(objectKey)) as IngestBatch);

    const failures: RecordIngestFailureInput[] = [];
    function deadLetter(eventId: string, source: string, eventType: string, error: string): void {
      console.error(`[ingest] batch=${message.batchId} event=${eventId} skipped: ${error}`);
      failures.push({
        id: `ingfail_${ulid()}`,
        projectId,
        batchId: batch.batchId,
        objectKey,
        eventId,
        source,
        eventType,
        error
      });
    }

    const { rows: nativeRows, errors } = mapNativeEvents(projectId, batch.events);
    const eventTypeById = new Map(batch.events.map((e) => [e.id, e.type]));
    for (const error of errors) {
      deadLetter(error.eventId, "native", eventTypeById.get(error.eventId) ?? "unknown", error.message);
    }

    const otlpTraces: Trace[] = [];
    const otlpObservations: Observation[] = [];
    const langfuseMapped: MappedLangfuseRows[] = [];

    for (const event of batch.events) {
      if (event.source === "otlp" && event.type === "otlp-export") {
        const parsed = otlpExportTraceServiceRequestSchema.safeParse(event.body);
        if (!parsed.success) {
          deadLetter(event.id, "otlp", event.type, "invalid OTLP export body");
          continue;
        }
        const mapped = mapOtlpTraceRequest(projectId, parsed.data);
        otlpTraces.push(...mapped.traces);
        otlpObservations.push(...mapped.observations);
      } else if (event.source === "langfuse" && event.type === "langfuse-ingestion") {
        const parsed = langfuseIngestionRequestSchema.safeParse(event.body);
        if (!parsed.success) {
          deadLetter(event.id, "langfuse", event.type, "invalid LangFuse ingestion body");
          continue;
        }
        const { rows, response } = mapLangfuseIngestionRequest(projectId, parsed.data);
        for (const error of response.errors) {
          // LangFuse batches nest many SDK events inside ONE envelope
          // event; the failure's eventId is the inner LangFuse event's id
          // (what the SDK's 207 response would key on), the most useful
          // identifier for correlating with the raw payload.
          deadLetter(
            String(error.id),
            "langfuse",
            "langfuse-ingestion",
            error.message ?? "event failed LangFuse mapping (no detail provided)"
          );
        }
        langfuseMapped.push(rows);
      }
    }

    // LangFuse rows merge into the stored rows field by field. The per-record
    // locks are held until the merged rows are written and their field times
    // recorded, so batches for one record never merge concurrently and their
    // processing order does not matter (langfuse-merge.ts).
    const langfuse = foldLangfuseRows(langfuseMapped);
    await withLangfuseMergeLocks(deps.pool, projectId, langfuseEntities(langfuse), async () => {
      // Merge into stored rows before cost enrichment, which needs the merged
      // model and usage.
      const merged = await mergeLangfuseRows(deps, {
        projectId,
        receivedAt: batch.receivedAt,
        rows: langfuse
      });
      // A score without a timestamp takes the batch's receive time rather than
      // the insert time, so a retried batch writes it under the same sort key.
      const incomingScores = [...nativeRows.scores, ...langfuse.scores].map((score) =>
        score.timestamp ? score : { ...score, timestamp: batch.receivedAt }
      );
      // Records written again on another day: delete their old rows, or skip
      // this batch's row when a stored one is newer (moved-rows.ts).
      const resolved = await resolveMovedRows(deps.clickhouse, {
        projectId,
        receivedAt: batch.receivedAt,
        traces: [...nativeRows.traces, ...otlpTraces],
        observations: [...nativeRows.observations, ...otlpObservations],
        scores: incomingScores,
        merged: { traces: merged.traces, observations: merged.observations, rowEventTs: merged.rowEventTs }
      });
      const traces = [...resolved.traces, ...merged.traces];
      const observations = [...resolved.observations, ...merged.observations];
      const scores = resolved.scores;
      // Every trace this batch touched, including through rows left out as
      // stale: its raw object still holds their events.
      const batchTraces = [...nativeRows.traces, ...otlpTraces, ...merged.traces];
      const batchObservations = [...nativeRows.observations, ...otlpObservations, ...merged.observations];

      // Derive cost where the source reported usage and a model but no cost.
      // Client-sent cost is never touched; a project override or the vendored
      // price table fills the gap so direct SDK/OTLP/native ingest gets the
      // same cost coverage imports already carry (spec/cost-pricing-v1.md).
      await enrichObservationCosts(deps.pool, projectId, observations);

      const traceIds = [
        ...new Set([
          ...batchTraces.map((trace) => trace.id),
          ...batchObservations.map((observation) => observation.traceId),
          ...incomingScores.map((score) => score.traceId)
        ])
      ];

      const rawRefs = traceIds.map((traceId) => ({
        projectId,
        traceId,
        objectKey,
        receivedAt: batch.receivedAt
      }));
      const snapshotTraceIds = new Set([
        ...batchTraces.map((trace) => trace.id),
        ...batchObservations.map((observation) => observation.traceId)
      ]);
      const snapshotRawRefs = rawRefs.filter((ref) => snapshotTraceIds.has(ref.traceId));
      const annotationOnlyRawRefs = rawRefs.filter((ref) => !snapshotTraceIds.has(ref.traceId));

      await withEvaluatorDataWriteFence(deps.pool, async () => {
        // A ref the live job already applied cannot become pending again, so
        // a replayed batch's traces wait behind a replay barrier instead. If
        // the batch does not finish, the replay settles the barrier, which
        // also applies the refs marked pending below (spec/replay-v1.md).
        if (replay) {
          await holdIngestReplayBarrier(deps.pool, {
            projectId,
            replayId: replay.replayId,
            objectKey,
            traceIds: [...snapshotTraceIds],
            sourceActivityAt: batch.receivedAt
          });
        }
        // Mark only snapshot-affecting refs pending before domain rows become
        // visible. Existing complete traces therefore become conservatively
        // incomplete during the short write window. Score-only refs start applied
        // because annotations never alter evaluator snapshots.
        await Promise.all([
          insertRawEventRefs(deps.clickhouse, snapshotRawRefs, batch.receivedAt, false),
          // Annotation-only rows never affect a trace snapshot, so their raw
          // references can be retention-visible immediately without making
          // evaluator reads wait for score materialization.
          insertRawEventRefs(deps.clickhouse, annotationOnlyRawRefs, batch.receivedAt, true)
        ]);

        const insertOptions = { eventTs: batch.receivedAt };
        const traceOptions = { ...insertOptions, rowEventTs: merged.rowEventTs.traces };
        const observationOptions = { ...insertOptions, rowEventTs: merged.rowEventTs.observations };
        await Promise.all([
          insertTraces(deps.clickhouse, traces, traceOptions),
          insertObservations(deps.clickhouse, observations, observationOptions),
          insertScores(deps.clickhouse, scores, insertOptions)
        ]);
        // Then the rows these records left under another day, with the
        // version of the row that replaces them (moved-rows.ts). A failure in
        // between leaves a duplicate until the retry, never a missing record.
        await Promise.all([
          deleteMovedTraceRows(deps.clickhouse, resolved.deletions.traces, insertOptions),
          deleteMovedObservationRows(deps.clickhouse, resolved.deletions.observations, insertOptions),
          deleteMovedScoreRows(deps.clickhouse, resolved.deletions.scores, insertOptions),
          deleteMovedTraceRows(deps.clickhouse, resolved.mergedDeletions.traces, traceOptions),
          deleteMovedObservationRows(deps.clickhouse, resolved.mergedDeletions.observations, observationOptions)
        ]);
        // Evaluator score receipts suppress later HTTP retries only after the
        // durable ingest intent exists. Record the second commit point once its
        // ClickHouse score row is actually present; terminal recovery keeps an
        // unmaterialized staged batch retryable.
        await markEvaluatorScoreReceiptMaterialized(deps.pool, {
          projectId,
          batchId: batch.batchId
        });
        // Scores for traces this batch did not otherwise touch never move the
        // trace feed, so scheduled exports learn about them from the score feed.
        await publishTraceScoreActivity(deps.pool, {
          projectId,
          traceIds: annotationOnlyRawRefs.map((ref) => ref.traceId)
        });

        // Discovery is derived, but it is part of this job's durable materialize
        // step: a failure retries the idempotent ClickHouse writes rather than
        // silently leaving the picker stale until a future rebuild.
        await observeTraceEnvironments(
          deps.pool,
          projectId,
          traces,
          deps.onEnvironmentRegistryOverflow
        );

        // Publish only trace/observation activity after every ClickHouse row and
        // its pending raw reference is durable. Scores are downstream annotations
        // and must never reopen or republish an evaluator snapshot. The batch id
        // makes this publication idempotent if final cleanup later makes the job
        // retry. Keep the raw reference pending until after publication so exact
        // evaluator reads cannot observe changed ClickHouse rows under the prior
        // snapshot version.
        await publishEvaluatorTraceActivities(deps.pool, {
          projectId,
          traceIds: [
            ...snapshotTraceIds
          ],
          sourceActivityAt: batch.receivedAt,
          activityId: replay ? replayActivityId(replay.replayId, batch.batchId) : batch.batchId
        });

        // Applied refs are written last. Until this succeeds evaluator detail
        // reads return 409 and the feed cursor remains retryable. A retry repeats
        // ClickHouse writes but does not mint another feed version.
        await insertRawEventRefs(deps.clickhouse, snapshotRawRefs, batch.receivedAt, true);
        if (replay) {
          await releaseIngestReplayBarrier(deps.pool, {
            projectId,
            replayId: replay.replayId,
            objectKey,
            traceIds: [...snapshotTraceIds]
          });
        }
      });
      await recordLangfuseFieldSentAt(deps.pool, projectId, merged.sentAt);
    });

    if (failures.length > 0) {
      deps.onDeadLetter?.(failures.length);
      try {
        await recordIngestFailures(deps.pool, failures);
      } catch (error) {
        // Best-effort only — the trace data inserted fine; a diagnostics
        // write must not fail the batch and trigger a full retry.
        console.error(
          `[ingest] batch=${message.batchId} failed to persist ${failures.length} dead-letter rows:`,
          error
        );
      }
    }

    // Removing the durable queue intent is the final commit point for this
    // batch. If deletion fails, let BullMQ retry: domain writes are
    // idempotent and leaving the marker behind correctly says recovery is
    // still required. S3 DeleteObject is itself idempotent. A replay has
    // no intent of its own: one that exists belongs to the live job.
      if (!replay) await deps.storage.delete(pendingIngestObjectKeyForRaw(objectKey));
    };

    if (deps.retentionExecutionEnabled !== true) {
      await processUnlocked();
      return "materialized";
    }

    return await withRawRetentionObjectLock(deps.pool, projectId, objectKey, async () => {
      const retentionIntent = await getRawRetentionIntent(deps.pool, projectId, objectKey);
      if (retentionIntent?.state === "executing" || retentionIntent?.state === "complete") {
        // An executing intent has crossed the irreversible marker boundary;
        // a complete intent has deleted the raw object. Treat either as a
        // terminal no-op so a delayed/recovered queue job cannot resurrect
        // derived rows after retention. Pending cleanup remains idempotent.
        if (!replay) await deps.storage.delete(pendingIngestObjectKeyForRaw(objectKey));
        return "retention";
      }
      await processUnlocked();
      return "materialized";
    });
  };
}
