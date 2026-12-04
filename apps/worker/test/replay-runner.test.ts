import {
  createClickHouseClient,
  getTrace,
  getTraceRawIndex,
  insertTraces,
  listPendingTraceRawRefIds,
  runMigrations as runChMigrations
} from "@ironside/clickhouse";
import { mapNativeEvents } from "@ironside/mappers";
import {
  cancelIngestReplay,
  createIngestReplay,
  getEvaluatorTracePublications,
  getIngestReplay,
  holdIngestReplayBarrier,
  listEvaluatorPublishedTraceIdsForActivity,
  listIngestReplayBarrier,
  listPendingEvaluatorImportTraceIds,
  runMigrations as runPgMigrations
} from "@ironside/db";
import {
  INGEST_SCHEMA_VERSION,
  pendingIngestObjectKey,
  rawObjectKey,
  type IngestBatch,
  type QueueMessage
} from "@ironside/shared";
import { createObjectStorage } from "@ironside/storage";
import { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  createBatchMaterializer,
  createIngestProcessor,
  type MaterializeOptions
} from "../src/processors/ingest.js";
import {
  REPLAY_MAX_ATTEMPTS,
  runReplayTick,
  startReplayLoop,
  type ReplayRunnerDeps
} from "../src/replay/replay-runner.js";

vi.setConfig({ testTimeout: 30_000 });

// Replays of raw batches (spec/replay-v1.md) against real Postgres,
// ClickHouse and MinIO. A replay tick claims every due replay in its
// database, so this file has its own Postgres schema and ClickHouse database,
// as scheduler.test.ts does.

const config = loadConfig();
const namespace = `replay_test_${ulid().toLowerCase()}`;
const adminPool = new Pool({ connectionString: config.databaseUrl });
const pool = new Pool({ connectionString: config.databaseUrl, options: `-c search_path=${namespace}` });
const adminClickhouse = createClickHouseClient(config.clickhouse);
const clickhouse = createClickHouseClient({ ...config.clickhouse, database: namespace });
const storage = createObjectStorage(config.storage);
const processorDeps = { storage, clickhouse, pool, retentionExecutionEnabled: true };
const materializeBatch = createBatchMaterializer(processorDeps);
const processLive = createIngestProcessor(processorDeps);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
let organizationId: string;

beforeAll(async () => {
  await adminPool.query(`create schema ${namespace}`);
  await adminClickhouse.command({ query: `create database ${namespace}` });
  await runPgMigrations(pool);
  await runChMigrations(clickhouse);
  await storage.ensureBucket();
  organizationId = `org_${ulid()}`;
  await pool.query("insert into organizations (id, name) values ($1, $2)", [organizationId, "replay-test-org"]);
});

afterAll(async () => {
  await pool.end();
  await clickhouse.close();
  storage.close();
  try {
    await adminPool.query(`drop schema if exists ${namespace} cascade`);
    await adminClickhouse.command({ query: `drop database if exists ${namespace} sync` });
  } finally {
    await adminPool.end();
    await adminClickhouse.close();
  }
});

async function createProject(retentionDays: number | null = null): Promise<string> {
  const projectId = `proj_${ulid()}`;
  await pool.query(
    "insert into projects (id, organization_id, name, retention_days) values ($1, $2, $3, $4)",
    [projectId, organizationId, "replay-test", retentionDays]
  );
  return projectId;
}

function traceBatch(projectId: string, traceId: string, receivedAt: Date, name: string): IngestBatch {
  return {
    batchId: ulid(receivedAt.getTime()),
    projectId,
    receivedAt: receivedAt.toISOString(),
    events: [
      {
        id: ulid(),
        type: "trace-upsert",
        source: "native",
        schemaVersion: INGEST_SCHEMA_VERSION,
        idempotencyKey: ulid(),
        body: { id: traceId, name, timestamp: receivedAt.toISOString() }
      }
    ]
  };
}

function messageFor(batch: IngestBatch): QueueMessage {
  return {
    batchId: batch.batchId,
    projectId: batch.projectId,
    objectKey: rawObjectKey(batch.projectId, new Date(batch.receivedAt), batch.batchId),
    eventCount: batch.events.length
  };
}

/** Stores a batch and processes it as live ingest does, leaving no pending intent. */
async function ingestLive(batch: IngestBatch): Promise<void> {
  const message = messageFor(batch);
  await storage.putJson(message.objectKey, batch);
  await storage.putJson(pendingIngestObjectKey(batch.batchId), message);
  await processLive({ data: message } as Parameters<typeof processLive>[0]);
}

/**
 * Rewrites the trace's stored row as an older mapper might have written it:
 * same id and version (the batch's receivedAt), different content. Inserted
 * last, it is the row ClickHouse returns.
 */
async function storeOldProjection(batch: IngestBatch, oldName: string): Promise<void> {
  const event = batch.events[0]!;
  const old = mapNativeEvents(batch.projectId, [
    { ...event, body: { ...(event.body as Record<string, unknown>), name: oldName } }
  ]);
  await insertTraces(clickhouse, old.rows.traces, { eventTs: batch.receivedAt });
}

function runnerDeps(overrides: Partial<ReplayRunnerDeps> = {}): ReplayRunnerDeps {
  return {
    pool,
    clickhouse,
    storage,
    materializeBatch,
    defaultRetentionDays: 90,
    batchSize: 50,
    intervalMs: 0,
    ...overrides
  };
}

/** Traces a replay's barrier settlements published. */
async function settledTraceIds(projectId: string, replayId: string): Promise<string[]> {
  const result = await pool.query<{ trace_id: string }>(
    `select distinct trace_id from evaluator_trace_feed_activities
      where project_id = $1 and activity_id like $2
      order by trace_id`,
    [projectId, `replay:${replayId}:settle:%`]
  );
  return result.rows.map((row) => row.trace_id);
}

/**
 * The ClickHouse client, with `beforeInsert` awaited before every insert, so
 * a test can look at the state a write sees or make the write fail.
 */
function clickhouseWith(beforeInsert: (table: string) => Promise<void>): typeof clickhouse {
  return new Proxy(clickhouse, {
    get(target, property) {
      if (property === "insert") {
        return async (params: Parameters<typeof clickhouse.insert>[0]) => {
          await beforeInsert(params.table);
          return target.insert(params);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

/** 00:00 UTC on the day `daysAgo` days before today. */
function dayStart(daysAgo: number): number {
  return Math.floor((Date.now() - daysAgo * DAY_MS) / DAY_MS) * DAY_MS;
}

function traceIdOf(batch: IngestBatch): string {
  return (batch.events[0]!.body as { id: string }).id;
}

async function traceName(projectId: string, traceId: string): Promise<string | null | undefined> {
  return (await getTrace(clickhouse, projectId, traceId))?.name;
}

describe("replay runner", () => {
  it("rewrites a trace whose stored row came from an older mapper, and publishes a new evaluator version", async () => {
    const projectId = await createProject();
    const traceId = `trace_${ulid()}`;
    const batch = traceBatch(projectId, traceId, new Date(Date.now() - 60_000), "checkout");
    await ingestLive(batch);
    await storeOldProjection(batch, "old-projection");
    expect(await traceName(projectId, traceId)).toBe("old-projection");
    const before = (await getEvaluatorTracePublications(pool, projectId, [traceId])).get(traceId);
    expect(before).toBeDefined();

    const replay = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [batch.batchId] });
    const result = await runReplayTick(runnerDeps());

    expect(result.finished).toEqual([{ id: replay.id, status: "succeeded" }]);
    expect(await traceName(projectId, traceId)).toBe("checkout");
    const after = (await getEvaluatorTracePublications(pool, projectId, [traceId])).get(traceId);
    expect(after!.traceVersion > before!.traceVersion).toBe(true);
    expect(
      await listEvaluatorPublishedTraceIdsForActivity(pool, {
        projectId,
        activityId: `replay:${replay.id}:${batch.batchId}`
      })
    ).toEqual([traceId]);
    // The batch released its own barrier: nothing was left for the replay to settle.
    expect(await listIngestReplayBarrier(pool, replay.id)).toEqual([]);
    expect(await settledTraceIds(projectId, replay.id)).toEqual([]);
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "succeeded",
      batchesReplayed: 1,
      batchesSkipped: { missing: 0, pending: 0, expired: 0, invalid: 0 },
      lastBatchId: batch.batchId,
      lastReceivedAt: batch.receivedAt,
      limitReached: false,
      error: null
    });
  });

  it("holds the barrier over every ClickHouse write of the batch", async () => {
    const projectId = await createProject();
    const traceId = `trace_${ulid()}`;
    const batch = traceBatch(projectId, traceId, new Date(Date.now() - 60_000), "held");
    await ingestLive(batch);
    // Whether evaluator reads saw the trace as pending, at each insert.
    const writes: [string, boolean][] = [];
    const watching = createBatchMaterializer({
      ...processorDeps,
      clickhouse: clickhouseWith(async (table) => {
        writes.push([table, (await listPendingEvaluatorImportTraceIds(pool, projectId, [traceId])).has(traceId)]);
      })
    });
    const replay = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [batch.batchId] });
    await runReplayTick(runnerDeps({ materializeBatch: watching }));

    expect((await getIngestReplay(pool, projectId, replay.id))?.status).toBe("succeeded");
    // The pending ref, the trace row, then the applied ref after publication.
    expect(writes).toEqual([
      ["raw_event_refs", true],
      ["traces", true],
      ["raw_event_refs", true]
    ]);
    expect(await listPendingEvaluatorImportTraceIds(pool, projectId, [traceId])).toEqual(new Set());
    expect(await settledTraceIds(projectId, replay.id)).toEqual([]);
  });

  it("applies the raw ref of a trace first mapped by a batch that never finished", async () => {
    const projectId = await createProject();
    const traceId = `trace_${ulid()}`;
    // Stored but never mapped, as when a mapper fix now accepts the batch's
    // event: no row or raw ref holds the trace yet.
    const batch = traceBatch(projectId, traceId, new Date(Date.now() - 60_000), "first-mapped");
    const { objectKey } = messageFor(batch);
    await storage.putJson(objectKey, batch);
    const failing = createBatchMaterializer({
      ...processorDeps,
      clickhouse: clickhouseWith(async (table) => {
        if (table === "traces") throw new Error("clickhouse unavailable");
      })
    });
    const replay = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [batch.batchId] });

    await runReplayTick(runnerDeps({ materializeBatch: failing }));
    // The batch marked the trace's only ref pending before its row write failed.
    expect(await listPendingTraceRawRefIds(clickhouse, projectId, [traceId])).toEqual(new Set([traceId]));
    for (let attempt = 2; attempt <= REPLAY_MAX_ATTEMPTS; attempt += 1) {
      await runReplayTick(runnerDeps({ materializeBatch: failing }));
    }

    expect((await getIngestReplay(pool, projectId, replay.id))?.status).toBe("failed");
    expect(await listIngestReplayBarrier(pool, replay.id)).toEqual([]);
    expect(await settledTraceIds(projectId, replay.id)).toEqual([traceId]);
    // No ref is left pending, so exports, forwards, webhooks and evaluator
    // reads are not held at the trace.
    expect(await listPendingTraceRawRefIds(clickhouse, projectId, [traceId])).toEqual(new Set());
    expect((await getTraceRawIndex(clickhouse, projectId, traceId, 10)).objectKeys).toEqual([objectKey]);
  });

  it("replays a range in receivedAt order and never reads or writes another project's batches", async () => {
    const projectId = await createProject();
    const otherProjectId = await createProject();
    const now = Date.now();
    // The range starts at noon two days ago and ends 30 seconds ago. `early`
    // and `late` sit on its first and last days but outside it, so only the
    // per-batch receivedAt check keeps them out.
    const firstDay = Math.floor((now - 2 * DAY_MS) / DAY_MS) * DAY_MS;
    const receivedFrom = firstDay + 12 * 60 * 60 * 1000;
    const receivedTo = now - 30_000;
    const early = traceBatch(projectId, `trace_${ulid()}`, new Date(firstDay + 60 * 60 * 1000), "early");
    const yesterday = traceBatch(projectId, `trace_${ulid()}`, new Date(now - DAY_MS), "yesterday");
    const today = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 60_000), "today");
    const late = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 10_000), "late");
    const outside = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 3 * DAY_MS), "outside");
    const foreign = traceBatch(otherProjectId, `trace_${ulid()}`, new Date(now - 120_000), "foreign");
    for (const batch of [early, yesterday, today, late, outside, foreign]) {
      await ingestLive(batch);
      await storeOldProjection(batch, "old");
    }

    const seen: string[] = [];
    const recording: ReplayRunnerDeps["materializeBatch"] = (message, options) => {
      seen.push(message.batchId);
      expect(message.projectId).toBe(projectId);
      return materializeBatch(message, options);
    };
    const range = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      receivedFrom: new Date(receivedFrom).toISOString(),
      receivedTo: new Date(receivedTo).toISOString()
    });
    await runReplayTick(runnerDeps({ materializeBatch: recording }));
    expect(seen).toEqual([yesterday.batchId, today.batchId]);
    expect(await getIngestReplay(pool, projectId, range.id)).toMatchObject({
      status: "succeeded",
      batchesReplayed: 2,
      batchesSkipped: { missing: 0, pending: 0, expired: 0, invalid: 0 },
      lastBatchId: today.batchId
    });

    // Asking for the other project's batch id finds nothing under this
    // project's prefix.
    const list = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [foreign.batchId] });
    await runReplayTick(runnerDeps({ materializeBatch: recording }));
    expect(await getIngestReplay(pool, projectId, list.id)).toMatchObject({
      status: "succeeded",
      batchesReplayed: 0,
      batchesSkipped: { missing: 1, pending: 0, expired: 0, invalid: 0 }
    });

    expect(seen).toEqual([yesterday.batchId, today.batchId]);
    expect(await traceName(projectId, traceIdOf(yesterday))).toBe("yesterday");
    expect(await traceName(projectId, traceIdOf(today))).toBe("today");
    expect(await traceName(projectId, traceIdOf(outside))).toBe("old");
    expect(await traceName(projectId, traceIdOf(early))).toBe("old");
    expect(await traceName(projectId, traceIdOf(late))).toBe("old");
    expect(await traceName(otherProjectId, traceIdOf(foreign))).toBe("old");
  });

  it("skips pending, expired, missing and invalid batches", async () => {
    const projectId = await createProject(2);
    const now = Date.now();
    const pending = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 60_000), "pending");
    const pendingMessage = messageFor(pending);
    await storage.putJson(pendingMessage.objectKey, pending);
    await storage.putJson(pendingIngestObjectKey(pending.batchId), pendingMessage);
    const expired = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 3 * DAY_MS), "expired");
    await storage.putJson(messageFor(expired).objectKey, expired);
    // Stored under this project's prefix but naming another project.
    const invalid = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 30_000), "invalid");
    await storage.putJson(messageFor(invalid).objectKey, { ...invalid, projectId: "proj_other" });

    const materialize = vi.fn(materializeBatch);
    const replay = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      batchIds: [pending.batchId, expired.batchId, invalid.batchId, ulid()]
    });
    await runReplayTick(runnerDeps({ materializeBatch: materialize }));

    expect(materialize).not.toHaveBeenCalled();
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "succeeded",
      batchesReplayed: 0,
      batchesSkipped: { missing: 1, pending: 1, expired: 1, invalid: 1 }
    });
    expect(await storage.exists(pendingIngestObjectKey(pending.batchId))).toBe(true);
    await storage.delete(pendingIngestObjectKey(pending.batchId));
  });

  it("resumes a range after its cursor on each claim, across days", async () => {
    const projectId = await createProject();
    const firstDay = dayStart(2);
    // Two batches on each of two days.
    const batches = [1, 2, 25, 26].map((hours) =>
      traceBatch(projectId, `trace_${ulid()}`, new Date(firstDay + hours * HOUR_MS), `h${hours}`)
    );
    for (const batch of batches) await ingestLive(batch);
    const seen: string[] = [];
    const recording: ReplayRunnerDeps["materializeBatch"] = (message, options) => {
      seen.push(message.batchId);
      return materializeBatch(message, options);
    };
    const replay = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      receivedFrom: new Date(firstDay).toISOString(),
      receivedTo: new Date(firstDay + 2 * DAY_MS).toISOString()
    });

    for (let tick = 1; tick <= batches.length; tick += 1) {
      await runReplayTick(runnerDeps({ materializeBatch: recording, batchSize: 1 }));
      // Each claim takes the next batch: none is replayed twice or passed over.
      expect(seen).toEqual(batches.slice(0, tick).map((batch) => batch.batchId));
    }
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "succeeded",
      batchesReplayed: 4,
      lastBatchId: batches[3]!.batchId
    });
  });

  it("stops after the batch in flight when cancelled during a claim", async () => {
    const projectId = await createProject();
    const now = Date.now();
    const batches = [3, 2, 1].map((minutes) =>
      traceBatch(projectId, `trace_${ulid()}`, new Date(now - minutes * 60_000), `c${minutes}`)
    );
    for (const batch of batches) await ingestLive(batch);
    const replay = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      batchIds: batches.map((batch) => batch.batchId)
    });
    const seen: string[] = [];
    const cancelling: ReplayRunnerDeps["materializeBatch"] = async (message, options) => {
      seen.push(message.batchId);
      await cancelIngestReplay(pool, projectId, replay.id);
      return materializeBatch(message, options);
    };

    const result = await runReplayTick(runnerDeps({ materializeBatch: cancelling }));
    expect(result.finished).toEqual([{ id: replay.id, status: "cancelled" }]);
    expect(seen).toEqual([batches[0]!.batchId]);
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "cancelled",
      batchesReplayed: 1,
      lastBatchId: batches[0]!.batchId
    });
  });

  it("resumes after its cursor on the next claim, and a cancel between claims ends it there", async () => {
    const projectId = await createProject();
    const now = Date.now();
    const batches = [3, 2, 1].map((minutes) =>
      traceBatch(projectId, `trace_${ulid()}`, new Date(now - minutes * 60_000), `b${minutes}`)
    );
    for (const batch of batches) await ingestLive(batch);
    const seen: string[] = [];
    const recording: ReplayRunnerDeps["materializeBatch"] = (message, options) => {
      seen.push(message.batchId);
      return materializeBatch(message, options);
    };
    const replay = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      batchIds: batches.map((batch) => batch.batchId)
    });

    await runReplayTick(runnerDeps({ materializeBatch: recording, batchSize: 1 }));
    expect(seen).toEqual([batches[0]!.batchId]);
    expect((await getIngestReplay(pool, projectId, replay.id))?.status).toBe("running");

    await runReplayTick(runnerDeps({ materializeBatch: recording, batchSize: 1 }));
    expect(seen).toEqual([batches[0]!.batchId, batches[1]!.batchId]);

    expect((await cancelIngestReplay(pool, projectId, replay.id))?.cancelRequested).toBe(true);
    const result = await runReplayTick(runnerDeps({ materializeBatch: recording, batchSize: 1 }));
    expect(result.finished).toEqual([{ id: replay.id, status: "cancelled" }]);
    expect(seen).toHaveLength(2);
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "cancelled",
      batchesReplayed: 2,
      lastBatchId: batches[1]!.batchId
    });
  });

  it("lets only the lease holder run a replay", async () => {
    const projectId = await createProject();
    const batch = traceBatch(projectId, `trace_${ulid()}`, new Date(Date.now() - 60_000), "leased");
    await ingestLive(batch);
    const replay = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [batch.batchId] });
    await pool.query(
      `update ingest_replays set status = 'running', lease_token = 'other', lease_expires_at = now() + interval '1 minute'
        where id = $1`,
      [replay.id]
    );
    expect((await runReplayTick(runnerDeps())).claimed).toBe(0);

    await pool.query("update ingest_replays set lease_expires_at = now() - interval '1 second' where id = $1", [
      replay.id
    ]);
    expect((await runReplayTick(runnerDeps())).finished).toEqual([{ id: replay.id, status: "succeeded" }]);
  });

  it(`fails after ${REPLAY_MAX_ATTEMPTS} attempts at one batch and publishes the traces its barrier still holds`, async () => {
    const projectId = await createProject();
    const traceId = `trace_${ulid()}`;
    const batch = traceBatch(projectId, traceId, new Date(Date.now() - 60_000), "fails");
    await ingestLive(batch);
    // Holds the barrier as a batch interrupted after its first write would.
    const failing = async (message: QueueMessage, options: MaterializeOptions) => {
      await holdIngestReplayBarrier(pool, {
        projectId: message.projectId,
        replayId: options.replay!.replayId,
        objectKey: message.objectKey,
        traceIds: [traceId],
        sourceActivityAt: batch.receivedAt
      });
      throw new Error("clickhouse unavailable");
    };
    const replay = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [batch.batchId] });

    await runReplayTick(runnerDeps({ materializeBatch: failing }));
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "running",
      error: `batch ${batch.batchId}: clickhouse unavailable`
    });
    // Evaluator reads treat the trace as pending while the barrier is up.
    expect(await listPendingEvaluatorImportTraceIds(pool, projectId, [traceId])).toEqual(new Set([traceId]));

    for (let attempt = 2; attempt <= REPLAY_MAX_ATTEMPTS; attempt += 1) {
      await runReplayTick(runnerDeps({ materializeBatch: failing }));
    }
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "failed",
      batchesReplayed: 0,
      error: `batch ${batch.batchId}: clickhouse unavailable`
    });
    expect(await listIngestReplayBarrier(pool, replay.id)).toEqual([]);
    expect(await listPendingEvaluatorImportTraceIds(pool, projectId, [traceId])).toEqual(new Set());
    expect(await settledTraceIds(projectId, replay.id)).toEqual([traceId]);
  });

  it("settles an interrupted batch's barrier on the next claim, even when the batch is then skipped", async () => {
    const projectId = await createProject();
    const traceId = `trace_${ulid()}`;
    const now = Date.now();
    const batch = traceBatch(projectId, traceId, new Date(now - 120_000), "interrupted");
    const next = traceBatch(projectId, `trace_${ulid()}`, new Date(now - 60_000), "next");
    await ingestLive(batch);
    await ingestLive(next);
    const interrupted = async (message: QueueMessage, options: MaterializeOptions) => {
      await holdIngestReplayBarrier(pool, {
        projectId: message.projectId,
        replayId: options.replay!.replayId,
        objectKey: message.objectKey,
        traceIds: [traceId],
        sourceActivityAt: batch.receivedAt
      });
      throw new Error("worker stopped");
    };
    const replay = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      batchIds: [batch.batchId, next.batchId]
    });
    await runReplayTick(runnerDeps({ materializeBatch: interrupted, batchSize: 1 }));
    expect(await listIngestReplayBarrier(pool, replay.id)).toHaveLength(1);

    // On the retry the batch is pending again, so it is skipped, not
    // rewritten, and the claim ends before the replay does.
    await storage.putJson(pendingIngestObjectKey(batch.batchId), messageFor(batch));
    await runReplayTick(runnerDeps({ batchSize: 1 }));
    await storage.delete(pendingIngestObjectKey(batch.batchId));

    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "running",
      batchesReplayed: 0,
      batchesSkipped: { missing: 0, pending: 1, expired: 0, invalid: 0 }
    });
    expect(await listIngestReplayBarrier(pool, replay.id)).toEqual([]);
    expect(await listPendingEvaluatorImportTraceIds(pool, projectId, [traceId])).toEqual(new Set());
    expect(await settledTraceIds(projectId, replay.id)).toEqual([traceId]);

    const result = await runReplayTick(runnerDeps({ batchSize: 1 }));
    expect(result.finished).toEqual([{ id: replay.id, status: "succeeded" }]);
    expect((await getIngestReplay(pool, projectId, replay.id))?.batchesReplayed).toBe(1);
  });

  it(`counts a failure outside a batch as an attempt, and ends the replay failed after ${REPLAY_MAX_ATTEMPTS}`, async () => {
    const projectId = await createProject();
    const replay = await createIngestReplay(pool, { id: `replay_${ulid()}`, projectId, batchIds: [ulid()] });
    // Looking for the listed batch's raw object fails before any batch runs.
    const refusing = {
      ...storage,
      exists: async () => {
        throw new Error("storage refused HEAD");
      }
    };

    await runReplayTick(runnerDeps({ storage: refusing }));
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "running",
      failedAttempts: 1,
      error: "storage refused HEAD"
    });
    // The lease is freed, so each tick claims the replay again.
    for (let attempt = 2; attempt <= REPLAY_MAX_ATTEMPTS; attempt += 1) {
      expect((await runReplayTick(runnerDeps({ storage: refusing }))).claimed).toBe(1);
    }
    expect((await getIngestReplay(pool, projectId, replay.id))?.failedAttempts).toBe(REPLAY_MAX_ATTEMPTS);

    const result = await runReplayTick(runnerDeps({ storage: refusing }));
    expect(result.finished).toEqual([{ id: replay.id, status: "failed" }]);
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "failed",
      error: "storage refused HEAD"
    });
  });

  it("stops the loop after the batch in flight, and leaves the rest to the next claim", async () => {
    const projectId = await createProject();
    const now = Date.now();
    const batches = [2, 1].map((minutes) =>
      traceBatch(projectId, `trace_${ulid()}`, new Date(now - minutes * 60_000), `s${minutes}`)
    );
    for (const batch of batches) await ingestLive(batch);
    const replay = await createIngestReplay(pool, {
      id: `replay_${ulid()}`,
      projectId,
      batchIds: batches.map((batch) => batch.batchId)
    });
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const seen: string[] = [];
    const gated: ReplayRunnerDeps["materializeBatch"] = async (message, options) => {
      seen.push(message.batchId);
      entered();
      await gate;
      return materializeBatch(message, options);
    };

    const loop = startReplayLoop(runnerDeps({ materializeBatch: gated, intervalMs: 60_000 }));
    await inFlight;
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    release();
    await stopping;

    expect(seen).toEqual([batches[0]!.batchId]);
    expect(await getIngestReplay(pool, projectId, replay.id)).toMatchObject({
      status: "running",
      batchesReplayed: 1,
      lastBatchId: batches[0]!.batchId
    });
    expect(await listIngestReplayBarrier(pool, replay.id)).toEqual([]);
    const lease = await pool.query<{ lease_token: string | null }>(
      "select lease_token from ingest_replays where id = $1",
      [replay.id]
    );
    expect(lease.rows[0]?.lease_token).toBeNull();

    await pool.query("update ingest_replays set next_run_at = now() where id = $1", [replay.id]);
    const result = await runReplayTick(runnerDeps());
    expect(result.finished).toEqual([{ id: replay.id, status: "succeeded" }]);
    expect((await getIngestReplay(pool, projectId, replay.id))?.batchesReplayed).toBe(2);
  });
});
