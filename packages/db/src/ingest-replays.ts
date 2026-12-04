import type { IngestReplay, IngestReplayStatus, ReplaySkipCounts } from "@ironside/shared";
import type { Pool } from "pg";

// Owner-requested raw batch replays (spec/replay-v1.md). The API creates and
// cancels rows; worker replay loops claim one under a lease, save the cursor
// and counters after every batch, and finish it. Every worker write is fenced
// by the lease token, so a worker that lost its lease never overwrites the
// worker that took over.

export interface IngestReplayRecord extends IngestReplay {
  /** Last raw key (range) or batch id (list) the worker finished. */
  cursor: string | null;
  /** Failed attempts at the batch after `cursor`. */
  failedAttempts: number;
}

export interface ClaimedIngestReplay extends IngestReplayRecord {
  leaseToken: string;
}

export class IngestReplayConflictError extends Error {
  constructor(readonly activeReplayId: string) {
    super("a replay is already in progress for this project");
    this.name = "IngestReplayConflictError";
  }
}

interface IngestReplayRow {
  id: string;
  project_id: string;
  status: IngestReplayStatus;
  received_from: Date | null;
  received_to: Date | null;
  batch_ids: string[] | null;
  cursor: string | null;
  batches_replayed: number;
  batches_skipped: Partial<ReplaySkipCounts>;
  last_batch_id: string | null;
  last_received_at: Date | null;
  limit_reached: boolean;
  failed_attempts: number;
  error: string | null;
  cancel_requested: boolean;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

const COLUMNS = `id, project_id, status, received_from, received_to, batch_ids, cursor,
  batches_replayed, batches_skipped, last_batch_id, last_received_at, limit_reached,
  failed_attempts, error, cancel_requested, created_at, started_at, finished_at`;

function fromRow(row: IngestReplayRow): IngestReplayRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    status: row.status,
    receivedFrom: row.received_from?.toISOString() ?? null,
    receivedTo: row.received_to?.toISOString() ?? null,
    batchIds: row.batch_ids,
    batchesReplayed: row.batches_replayed,
    batchesSkipped: {
      missing: row.batches_skipped.missing ?? 0,
      pending: row.batches_skipped.pending ?? 0,
      expired: row.batches_skipped.expired ?? 0,
      invalid: row.batches_skipped.invalid ?? 0
    },
    lastBatchId: row.last_batch_id,
    lastReceivedAt: row.last_received_at?.toISOString() ?? null,
    limitReached: row.limit_reached,
    error: row.error,
    cancelRequested: row.cancel_requested,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
    cursor: row.cursor,
    failedAttempts: row.failed_attempts
  };
}

export async function createIngestReplay(
  pool: Pool,
  input: { id: string; projectId: string } & (
    | { receivedFrom: string; receivedTo: string }
    | { batchIds: string[] }
  )
): Promise<IngestReplayRecord> {
  const range = "batchIds" in input ? null : input;
  try {
    const result = await pool.query<IngestReplayRow>(
      `insert into ingest_replays (id, project_id, received_from, received_to, batch_ids)
       values ($1, $2, $3, $4, $5)
       returning ${COLUMNS}`,
      [
        input.id,
        input.projectId,
        range?.receivedFrom ?? null,
        range?.receivedTo ?? null,
        "batchIds" in input ? input.batchIds : null
      ]
    );
    return fromRow(result.rows[0]!);
  } catch (error) {
    if ((error as { constraint?: string }).constraint !== "ingest_replays_one_active_per_project") throw error;
    const active = await pool.query<{ id: string }>(
      `select id from ingest_replays where project_id = $1 and status in ('queued', 'running')`,
      [input.projectId]
    );
    throw new IngestReplayConflictError(active.rows[0]?.id ?? "");
  }
}

export async function listIngestReplays(
  pool: Pool,
  projectId: string,
  limit: number
): Promise<IngestReplayRecord[]> {
  const result = await pool.query<IngestReplayRow>(
    `select ${COLUMNS} from ingest_replays
      where project_id = $1
      order by created_at desc, id desc
      limit $2`,
    [projectId, limit]
  );
  return result.rows.map(fromRow);
}

export async function getIngestReplay(
  pool: Pool,
  projectId: string,
  replayId: string
): Promise<IngestReplayRecord | null> {
  const result = await pool.query<IngestReplayRow>(
    `select ${COLUMNS} from ingest_replays where project_id = $1 and id = $2`,
    [projectId, replayId]
  );
  return result.rows[0] ? fromRow(result.rows[0]) : null;
}

/**
 * Cancels a queued replay at once and asks a running one to stop after its
 * current batch, which a worker sees at its next checkpoint or claim.
 * Returns null for an unknown id, and the replay unchanged when it has
 * already finished.
 */
export async function cancelIngestReplay(
  pool: Pool,
  projectId: string,
  replayId: string
): Promise<IngestReplayRecord | null> {
  const result = await pool.query<IngestReplayRow>(
    `update ingest_replays
        set status = case when status = 'queued' then 'cancelled' else status end,
            finished_at = case when status = 'queued' then now() else finished_at end,
            cancel_requested = true
      where project_id = $1 and id = $2 and status in ('queued', 'running')
      returning ${COLUMNS}`,
    [projectId, replayId]
  );
  if (result.rows[0]) return fromRow(result.rows[0]);
  return getIngestReplay(pool, projectId, replayId);
}

/**
 * Claims the replay that has waited longest among those due and not leased,
 * and leases it to the caller with a fresh token. `excludeIds` are replays
 * the caller already ran this tick.
 */
export async function claimDueIngestReplay(
  pool: Pool,
  input: { leaseToken: string; leaseMs: number; excludeIds?: string[] }
): Promise<ClaimedIngestReplay | null> {
  const result = await pool.query<IngestReplayRow>(
    `update ingest_replays
        set status = 'running',
            started_at = coalesce(started_at, now()),
            lease_token = $1,
            lease_expires_at = now() + ($2 * interval '1 millisecond')
      where id = (
        select id from ingest_replays
         where status in ('queued', 'running')
           and next_run_at <= now()
           and (lease_expires_at is null or lease_expires_at <= now())
           and id <> all($3::text[])
         order by next_run_at asc, id asc
         limit 1
         for update skip locked
      )
      returning ${COLUMNS}`,
    [input.leaseToken, input.leaseMs, input.excludeIds ?? []]
  );
  return result.rows[0] ? { ...fromRow(result.rows[0]), leaseToken: input.leaseToken } : null;
}

export interface IngestReplayProgress {
  cursor: string | null;
  batchesReplayed: number;
  batchesSkipped: ReplaySkipCounts;
  lastBatchId: string | null;
  lastReceivedAt: string | null;
}

/**
 * Saves progress after a batch and renews the lease. Returns null when the
 * caller no longer holds the lease, otherwise whether cancellation was asked.
 */
export async function checkpointIngestReplay(
  pool: Pool,
  input: { id: string; leaseToken: string; leaseMs: number; progress: IngestReplayProgress }
): Promise<{ cancelRequested: boolean } | null> {
  const { progress } = input;
  const result = await pool.query<{ cancel_requested: boolean }>(
    `update ingest_replays
        set cursor = $3,
            batches_replayed = $4,
            batches_skipped = $5::jsonb,
            last_batch_id = $6,
            last_received_at = $7,
            failed_attempts = 0,
            lease_expires_at = now() + ($8 * interval '1 millisecond')
      where id = $1 and lease_token = $2 and status = 'running'
      returning cancel_requested`,
    [
      input.id,
      input.leaseToken,
      progress.cursor,
      progress.batchesReplayed,
      JSON.stringify(progress.batchesSkipped),
      progress.lastBatchId,
      progress.lastReceivedAt,
      input.leaseMs
    ]
  );
  return result.rows[0] ? { cancelRequested: result.rows[0].cancel_requested } : null;
}

/** Renews the caller's lease; false when another worker holds the replay now. */
export async function renewIngestReplayLease(
  pool: Pool,
  input: { id: string; leaseToken: string; leaseMs: number }
): Promise<boolean> {
  const result = await pool.query(
    `update ingest_replays
        set lease_expires_at = now() + ($3 * interval '1 millisecond')
      where id = $1 and lease_token = $2 and status = 'running'`,
    [input.id, input.leaseToken, input.leaseMs]
  );
  return result.rowCount === 1;
}

/**
 * Ends a tick without finishing the replay: frees the lease and makes the
 * replay due again after `nextRunInMs`, which caps its processing rate
 * across workers. A failed tick records its attempt.
 */
export async function releaseIngestReplay(
  pool: Pool,
  input: { id: string; leaseToken: string; nextRunInMs: number; failedAttempts?: number; error?: string }
): Promise<boolean> {
  const result = await pool.query(
    `update ingest_replays
        set lease_token = null,
            lease_expires_at = null,
            next_run_at = now() + ($3 * interval '1 millisecond'),
            failed_attempts = coalesce($4, failed_attempts),
            error = coalesce($5, error)
      where id = $1 and lease_token = $2 and status = 'running'`,
    [input.id, input.leaseToken, input.nextRunInMs, input.failedAttempts ?? null, input.error ?? null]
  );
  return result.rowCount === 1;
}

export async function finishIngestReplay(
  pool: Pool,
  input: {
    id: string;
    leaseToken: string;
    status: Extract<IngestReplayStatus, "succeeded" | "failed" | "cancelled">;
    error?: string | null;
    limitReached?: boolean;
  }
): Promise<boolean> {
  const result = await pool.query(
    `update ingest_replays
        set status = $3,
            error = $4,
            limit_reached = $5,
            finished_at = now(),
            lease_token = null,
            lease_expires_at = null
      where id = $1 and lease_token = $2 and status = 'running'`,
    [input.id, input.leaseToken, input.status, input.error ?? null, input.limitReached ?? false]
  );
  return result.rowCount === 1;
}

/**
 * Marks traces a replayed batch, stored at `objectKey`, is about to rewrite.
 * Evaluator reads treat them as pending (listPendingEvaluatorImportTraceIds)
 * until released.
 */
export async function holdIngestReplayBarrier(
  pool: Pool,
  input: { projectId: string; replayId: string; objectKey: string; traceIds: string[]; sourceActivityAt: string }
): Promise<void> {
  const traceIds = [...new Set(input.traceIds)].filter(Boolean);
  if (traceIds.length === 0) return;
  await pool.query(
    `insert into ingest_replay_barriers (project_id, trace_id, replay_id, object_key, source_activity_at)
     select $1, trace_id, $3, $4, $5::timestamptz from unnest($2::text[]) as trace_id
     on conflict (project_id, trace_id, replay_id, object_key) do nothing`,
    [input.projectId, traceIds, input.replayId, input.objectKey, input.sourceActivityAt]
  );
}

export async function releaseIngestReplayBarrier(
  pool: Pool,
  input: { projectId: string; replayId: string; objectKey: string; traceIds: string[] }
): Promise<void> {
  const traceIds = [...new Set(input.traceIds)].filter(Boolean);
  if (traceIds.length === 0) return;
  await pool.query(
    `delete from ingest_replay_barriers
      where project_id = $1 and replay_id = $2 and object_key = $3 and trace_id = any($4::text[])`,
    [input.projectId, input.replayId, input.objectKey, traceIds]
  );
}

/** Barrier rows a replay left behind, from a batch that did not finish. */
export async function listIngestReplayBarrier(
  pool: Pool,
  replayId: string
): Promise<{ projectId: string; traceId: string; objectKey: string; sourceActivityAt: string }[]> {
  const result = await pool.query<{
    project_id: string;
    trace_id: string;
    object_key: string;
    source_activity_at: Date;
  }>(
    `select project_id, trace_id, object_key, source_activity_at
       from ingest_replay_barriers
      where replay_id = $1
      order by object_key, trace_id`,
    [replayId]
  );
  return result.rows.map((row) => ({
    projectId: row.project_id,
    traceId: row.trace_id,
    objectKey: row.object_key,
    sourceActivityAt: row.source_activity_at.toISOString()
  }));
}
