import { insertRawEventRefs, type ClickHouseClient } from "@ironside/clickhouse";
import {
  checkpointIngestReplay,
  claimDueIngestReplay,
  finishIngestReplay,
  getProject,
  getRawRetentionIntent,
  listIngestReplayBarrier,
  publishEvaluatorTraceActivities,
  releaseIngestReplay,
  releaseIngestReplayBarrier,
  renewIngestReplayLease,
  withEvaluatorDataWriteFence,
  withRawRetentionObjectLock,
  type ClaimedIngestReplay,
  type IngestReplayProgress
} from "@ironside/db";
import {
  ingestBatchSchema,
  MAX_REPLAY_BATCHES,
  parseRawObjectKey,
  pendingIngestObjectKey,
  replayDayPrefixes,
  replayRawKeyCandidates,
  type IngestBatch,
  type QueueMessage,
  type ReplaySkipReason
} from "@ironside/shared";
import { InvalidJsonObjectError, isObjectNotFoundError, type ObjectStorage } from "@ironside/storage";
import type { Pool } from "pg";
import { ulid } from "ulid";
import type { MaterializeOptions, MaterializeOutcome } from "../processors/ingest.js";

// Runs owner-requested replays of raw batches (spec/replay-v1.md). A tick
// claims each due replay under a lease and replays up to `batchSize` of its
// batches, one at a time and in receivedAt order, through the same
// materialization step live ingest jobs use. Progress is saved after every
// batch, so a replay taken over from a crashed worker resumes after its
// last finished batch.

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
/** Failed attempts at one batch before the replay ends `failed`. */
export const REPLAY_MAX_ATTEMPTS = 5;

export interface ReplayRunnerDeps {
  pool: Pool;
  clickhouse: ClickHouseClient;
  storage: ObjectStorage;
  /** The live materialization step (createBatchMaterializer). */
  materializeBatch: (message: QueueMessage, options: MaterializeOptions) => Promise<MaterializeOutcome>;
  defaultRetentionDays: number;
  /** Batches of one replay processed per claim. */
  batchSize: number;
  /** How long a replay waits after a claim before it is due again. */
  intervalMs: number;
  leaseMs?: number;
  now?: () => Date;
  /** True once the worker is shutting down: the tick ends after the batch in flight. */
  stopping?: () => boolean;
}

export interface ReplayTickResult {
  /** Replays claimed this tick. */
  claimed: number;
  replayed: number;
  skipped: number;
  /** Replays that ended this tick, by their final status. */
  finished: { id: string; status: "succeeded" | "failed" | "cancelled" }[];
}

/** One batch the replay will look at, with the cursor value that passes it. */
interface Candidate {
  cursor: string;
  batchId: string;
  /** The raw object key, or null when no object exists for a listed id. */
  objectKey: string | null;
}

type BatchOutcome =
  | { kind: "replayed"; receivedAt: string }
  | { kind: "skipped"; reason: ReplaySkipReason; receivedAt?: string }
  | { kind: "outside" };

export async function runReplayTick(deps: ReplayRunnerDeps): Promise<ReplayTickResult> {
  const result: ReplayTickResult = { claimed: 0, replayed: 0, skipped: 0, finished: [] };
  const seen: string[] = [];
  while (!deps.stopping?.()) {
    // Each replay runs at most once per tick, whatever its interval.
    const replay = await claimDueIngestReplay(deps.pool, {
      leaseToken: ulid(),
      leaseMs: deps.leaseMs ?? DEFAULT_LEASE_MS,
      excludeIds: seen
    });
    if (!replay) break;
    seen.push(replay.id);
    result.claimed += 1;
    await runClaimedReplay(deps, replay, result);
  }
  return result;
}

async function runClaimedReplay(
  deps: ReplayRunnerDeps,
  replay: ClaimedIngestReplay,
  result: ReplayTickResult
): Promise<void> {
  try {
    await processClaimedReplay(deps, replay, result);
  } catch (error) {
    // A failure outside a batch, such as listing raw objects, settling a
    // barrier or saving progress, is a failed attempt too. The lease is freed
    // and the error shown, and the claim after the last attempt ends the
    // replay `failed`.
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[replay] replay=${replay.id} ${message}`);
    await releaseIngestReplay(deps.pool, {
      id: replay.id,
      leaseToken: replay.leaseToken,
      nextRunInMs: deps.intervalMs,
      failedAttempts: replay.failedAttempts + 1,
      error: message
    }).catch((releaseError: unknown) => console.error(`[replay] replay=${replay.id} release failed:`, releaseError));
  }
}

async function processClaimedReplay(
  deps: ReplayRunnerDeps,
  replay: ClaimedIngestReplay,
  result: ReplayTickResult
): Promise<void> {
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const finish = async (
    status: "succeeded" | "failed" | "cancelled",
    extra: { error?: string | null; limitReached?: boolean } = {}
  ): Promise<void> => {
    // Only the lease holder may publish and clear the barrier: a worker that
    // took the replay over may be writing behind it.
    if (!(await renewIngestReplayLease(deps.pool, { id: replay.id, leaseToken: replay.leaseToken, leaseMs }))) return;
    await settleReplayBarrier(deps, replay.id);
    if (await finishIngestReplay(deps.pool, { id: replay.id, leaseToken: replay.leaseToken, status, ...extra })) {
      result.finished.push({ id: replay.id, status });
      console.log(`[replay] replay=${replay.id} project=${replay.projectId} ${status}`);
    }
  };

  // A batch interrupted on an earlier claim can have left its barrier up. It
  // is tried again below, but may now be skipped (past retention, or pending
  // again), so publish what it already wrote before going on.
  await settleReplayBarrier(deps, replay.id);
  if (replay.cancelRequested) return finish("cancelled");
  if (replay.failedAttempts >= REPLAY_MAX_ATTEMPTS) return finish("failed", { error: replay.error });

  const project = await getProject(deps.pool, replay.projectId);
  if (!project) return finish("failed", { error: "project not found" });
  const pace = replayPace(deps.batchSize, deps.intervalMs, project.rateLimitPerMinute);
  const now = (deps.now ?? (() => new Date()))();
  const retentionCutoff = new Date(now.getTime() - (project.retentionDays ?? deps.defaultRetentionDays) * DAY_MS);

  const progress: IngestReplayProgress = {
    cursor: replay.cursor,
    batchesReplayed: replay.batchesReplayed,
    batchesSkipped: { ...replay.batchesSkipped },
    lastBatchId: replay.lastBatchId,
    lastReceivedAt: replay.lastReceivedAt
  };
  const examined = () =>
    progress.batchesReplayed + Object.values(progress.batchesSkipped).reduce((sum, count) => sum + count, 0);

  let processed = 0;
  for await (const candidate of candidates(deps.storage, replay, retentionCutoff)) {
    // Shutting down, or this claim's share is done: free the lease, and the
    // next claim carries on from the cursor.
    if (deps.stopping?.() || processed >= pace.batchesPerClaim) {
      await releaseIngestReplay(deps.pool, { id: replay.id, leaseToken: replay.leaseToken, nextRunInMs: pace.nextRunInMs });
      return;
    }
    if (examined() >= MAX_REPLAY_BATCHES) return finish("succeeded", { limitReached: true });
    processed += 1;

    let outcome: BatchOutcome;
    try {
      outcome = await replayBatch(deps, replay, candidate, retentionCutoff);
    } catch (error) {
      const message = `batch ${candidate.batchId}: ${error instanceof Error ? error.message : String(error)}`;
      console.error(`[replay] replay=${replay.id} ${message}`);
      const failedAttempts = replay.failedAttempts + 1;
      if (failedAttempts >= REPLAY_MAX_ATTEMPTS) return finish("failed", { error: message });
      await releaseIngestReplay(deps.pool, {
        id: replay.id,
        leaseToken: replay.leaseToken,
        nextRunInMs: pace.nextRunInMs,
        failedAttempts,
        error: message
      });
      return;
    }

    progress.cursor = candidate.cursor;
    if (outcome.kind === "replayed") {
      progress.batchesReplayed += 1;
      result.replayed += 1;
    } else if (outcome.kind === "skipped") {
      progress.batchesSkipped[outcome.reason] += 1;
      result.skipped += 1;
    }
    if (outcome.kind !== "outside") {
      progress.lastBatchId = candidate.batchId;
      progress.lastReceivedAt = outcome.receivedAt ?? progress.lastReceivedAt;
    }
    const checkpoint = await checkpointIngestReplay(deps.pool, {
      id: replay.id,
      leaseToken: replay.leaseToken,
      leaseMs,
      progress
    });
    // Another worker took the replay over; it carries on from the cursor.
    if (!checkpoint) return;
    if (checkpoint.cancelRequested) return finish("cancelled");
    replay.failedAttempts = 0;
  }
  return finish("succeeded");
}

/**
 * Batches per claim, and the wait before the next claim. A project with a
 * rateLimitPerMinute override replays no faster than that many batches a
 * minute; otherwise the worker settings alone set the pace.
 */
export function replayPace(
  batchSize: number,
  intervalMs: number,
  rateLimitPerMinute: number | null
): { batchesPerClaim: number; nextRunInMs: number } {
  if (rateLimitPerMinute === null) return { batchesPerClaim: batchSize, nextRunInMs: intervalMs };
  const batchesPerClaim = Math.max(1, Math.min(batchSize, Math.floor((rateLimitPerMinute * intervalMs) / 60_000)));
  return {
    batchesPerClaim,
    nextRunInMs: Math.max(intervalMs, Math.ceil((batchesPerClaim * 60_000) / rateLimitPerMinute))
  };
}

async function replayBatch(
  deps: ReplayRunnerDeps,
  replay: ClaimedIngestReplay,
  candidate: Candidate,
  retentionCutoff: Date
): Promise<BatchOutcome> {
  if (!candidate.objectKey) return { kind: "skipped", reason: "missing" };
  let batch: IngestBatch;
  try {
    const parsed = ingestBatchSchema.safeParse(await deps.storage.getJson(candidate.objectKey));
    if (!parsed.success) return { kind: "skipped", reason: "invalid" };
    batch = parsed.data;
  } catch (error) {
    if (isObjectNotFoundError(error)) return { kind: "skipped", reason: "missing" };
    if (error instanceof InvalidJsonObjectError) return { kind: "skipped", reason: "invalid" };
    throw error;
  }
  // Keys are only ever built under this project's prefix; a stored batch
  // naming another project or batch is not this project's to replay.
  if (batch.projectId !== replay.projectId || batch.batchId !== candidate.batchId) {
    return { kind: "skipped", reason: "invalid" };
  }
  const receivedAt = batch.receivedAt;
  if (
    replay.receivedFrom !== null &&
    replay.receivedTo !== null &&
    (Date.parse(receivedAt) < Date.parse(replay.receivedFrom) || Date.parse(receivedAt) >= Date.parse(replay.receivedTo))
  ) {
    return { kind: "outside" };
  }
  if (await deps.storage.exists(pendingIngestObjectKey(batch.batchId))) {
    return { kind: "skipped", reason: "pending", receivedAt };
  }
  if (Date.parse(receivedAt) < retentionCutoff.getTime()) {
    return { kind: "skipped", reason: "expired", receivedAt };
  }
  const outcome = await deps.materializeBatch(
    {
      batchId: batch.batchId,
      projectId: replay.projectId,
      objectKey: candidate.objectKey,
      eventCount: batch.events.length
    },
    { replay: { replayId: replay.id }, batch }
  );
  return outcome === "retention"
    ? { kind: "skipped", reason: "expired", receivedAt }
    : { kind: "replayed", receivedAt };
}

/** The replay's batches after its cursor, in receivedAt order. */
async function* candidates(
  storage: ObjectStorage,
  replay: ClaimedIngestReplay,
  retentionCutoff: Date
): AsyncGenerator<Candidate> {
  if (replay.batchIds) {
    for (const batchId of [...replay.batchIds].sort()) {
      if (replay.cursor !== null && batchId <= replay.cursor) continue;
      let objectKey: string | null = null;
      for (const key of replayRawKeyCandidates(replay.projectId, batchId)) {
        if (await storage.exists(key)) {
          objectKey = key;
          break;
        }
      }
      yield { cursor: batchId, batchId, objectKey };
    }
    return;
  }
  // Days wholly before the retention cutoff hold nothing a replay may write,
  // so listing starts at the cutoff's day; see spec/replay-v1.md.
  const from = new Date(Math.max(Date.parse(replay.receivedFrom!), retentionCutoff.getTime()));
  const to = new Date(Date.parse(replay.receivedTo!));
  if (from >= to) return;
  for (const prefix of replayDayPrefixes(replay.projectId, from, to)) {
    if (replay.cursor !== null && replay.cursor >= prefix && !replay.cursor.startsWith(prefix)) continue;
    const startAfter = replay.cursor?.startsWith(prefix) ? replay.cursor : undefined;
    for await (const key of storage.list(prefix, startAfter ? { startAfter } : undefined)) {
      const parsed = parseRawObjectKey(key);
      // Only direct children named <batchId>.json are batches.
      if (!parsed || parsed.projectId !== replay.projectId || !key.startsWith(prefix)) continue;
      yield { cursor: key, batchId: parsed.batchId, objectKey: key };
    }
  }
}

/**
 * Publishes and clears the barrier a replay left when a batch did not finish,
 * so the rows it had already written get a version and no trace stays
 * blocked (spec/replay-v1.md).
 */
export async function settleReplayBarrier(
  deps: Pick<ReplayRunnerDeps, "pool" | "clickhouse">,
  replayId: string
): Promise<number> {
  const { pool } = deps;
  const rows = await listIngestReplayBarrier(pool, replayId);
  const groups = new Map<string, { projectId: string; objectKey: string; sourceActivityAt: string; traceIds: string[] }>();
  for (const row of rows) {
    const key = JSON.stringify([row.projectId, row.objectKey, row.sourceActivityAt]);
    const group = groups.get(key) ?? {
      projectId: row.projectId,
      objectKey: row.objectKey,
      sourceActivityAt: row.sourceActivityAt,
      traceIds: []
    };
    group.traceIds.push(row.traceId);
    groups.set(key, group);
  }
  for (const { projectId, objectKey, sourceActivityAt, traceIds } of groups.values()) {
    // Under the batch's raw-retention object lock, as the batch wrote.
    await withRawRetentionObjectLock(pool, projectId, objectKey, async () => {
      const retention = await getRawRetentionIntent(pool, projectId, objectKey);
      await withEvaluatorDataWriteFence(pool, async () => {
        await publishEvaluatorTraceActivities(pool, {
          projectId,
          traceIds,
          sourceActivityAt,
          // A fresh id per settlement, so each one mints a new version.
          activityId: `replay:${replayId}:settle:${ulid()}`
        });
        // The batch may have marked these refs pending before it stopped. A
        // trace today's mapper made from the batch for the first time has no
        // other ref, so it would stay pending for good. An object retention
        // has started deleting gets no new ref: retention skips an object
        // with a pending ref, so this batch wrote none there.
        if (retention?.state !== "executing" && retention?.state !== "complete") {
          await insertRawEventRefs(
            deps.clickhouse,
            traceIds.map((traceId) => ({ projectId, traceId, objectKey, receivedAt: sourceActivityAt })),
            sourceActivityAt,
            true
          );
        }
        await releaseIngestReplayBarrier(pool, { projectId, replayId, objectKey, traceIds });
      });
    });
  }
  return rows.length;
}

export interface ReplayLoop {
  /** Stops the loop after the batch in flight; resolves once its tick has ended. */
  stop(): Promise<void>;
}

export function startReplayLoop(
  deps: ReplayRunnerDeps & {
    onResult?: (result: ReplayTickResult) => void;
    onError?: (error: unknown) => void;
  }
): ReplayLoop {
  let stopped = false;
  let running: Promise<void> | null = null;
  async function tick(): Promise<void> {
    try {
      // Not inlined in the optional call, which would skip the tick without onResult.
      const result = await runReplayTick({ ...deps, stopping: () => stopped });
      deps.onResult?.(result);
    } catch (error) {
      deps.onError?.(error);
    } finally {
      running = null;
    }
  }
  function start(): void {
    if (stopped || running) return;
    running = tick();
  }
  const timer = setInterval(start, deps.intervalMs);
  timer.unref?.();
  start();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    }
  };
}
