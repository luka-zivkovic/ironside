import { createClickHouseClient, runMigrations as runChMigrations } from "@ironside/clickhouse";
import {
  closeEvaluatorLifecycleFence,
  closeLangfuseMergeLocks,
  runMigrations as runPgMigrations
} from "@ironside/db";
import { createIngestQueue, createIngestWorker } from "@ironside/queue";
import { createObjectStorage } from "@ironside/storage";
import { Pool } from "pg";
import { loadConfig } from "./config.js";
import { createWorkerMetrics } from "./metrics.js";
import {
  createBatchMaterializer,
  createIngestProcessor,
  recoverTerminalEvaluatorTraceRefs,
  settlePublishedEvaluatorTraceRefs
} from "./processors/ingest.js";
import { startReplayLoop } from "./replay/replay-runner.js";
import { startPendingIngestRecovery } from "./recovery/recovery-loop.js";
import { startRawRetentionSweep } from "./retention/raw-retention-sweep.js";
import { verifyPendingIngestStorage } from "./recovery/storage-permissions.js";
import { startScheduler } from "./scheduler.js";

const config = loadConfig();

const pgPool = new Pool({ connectionString: config.databaseUrl });
const clickhouse = createClickHouseClient(config.clickhouse);
const storage = createObjectStorage(config.storage);

await runPgMigrations(pgPool);
await runChMigrations(clickhouse);
await storage.ensureBucket();
await verifyPendingIngestStorage(storage);

// A Queue handle (producer-side API) alongside the Worker consumer — the
// metrics gauges sample queue depth via Queue.getWaitingCount() etc.,
// which the Worker class doesn't expose.
const queue = createIngestQueue(config.redisUrl);
const metrics = createWorkerMetrics(queue);

const processorDeps = {
  storage,
  clickhouse,
  pool: pgPool,
  // Always on, whatever RAW_RETENTION_EXECUTION_ENABLED says: an intent a
  // worker already started executing must never have its batch
  // re-materialized, even after deletion is switched off.
  retentionExecutionEnabled: true,
  onDeadLetter: (count: number) => metrics.eventsDeadLettered.inc(count),
  onEnvironmentRegistryOverflow: (count: number) =>
    metrics.environmentRegistryOverflow.inc({ source: "live" }, count)
};
const worker = createIngestWorker(config.redisUrl, createIngestProcessor(processorDeps));

worker.on("completed", (job) => {
  metrics.batchesProcessed.inc();
  console.log(`[ingest] batch=${job.data.batchId} processed`);
});
worker.on("failed", (job, err) => {
  metrics.batchesFailed.inc();
  console.error(`[ingest] batch=${job?.data.batchId} failed:`, err);
  if (job) {
    void settlePublishedEvaluatorTraceRefs(
      { storage, clickhouse, pool: pgPool },
      job.data
    ).catch((recoveryError) => {
      console.error(
        `[ingest] batch=${job.data.batchId} failed to settle its committed evaluator publication:`,
        recoveryError
      );
    });
  }
});

console.log("ironside-worker: ingest consumer running");

const recovery = startPendingIngestRecovery({
  storage,
  queue,
  pool: pgPool,
  // Always on; see the ingest processor above.
  retentionExecutionEnabled: true,
  intervalMs: config.ingestRecoveryIntervalMs,
  batchSize: config.ingestRecoveryBatchSize,
  beforeTerminalFailure: (message) =>
    recoverTerminalEvaluatorTraceRefs(
      { storage, clickhouse, pool: pgPool },
      message
    ),
  onResult: (result) => {
    const recovered = result.enqueued;
    if (recovered > 0) {
      metrics.batchesRecovered.inc(recovered);
      console.log(`[ingest-recovery] recovered=${recovered} examined=${result.examined}`);
    }
    metrics.schedulerRuns.inc({ subsystem: "ingest-recovery", outcome: "success" });
  },
  onError: (error) => {
    metrics.schedulerRuns.inc({ subsystem: "ingest-recovery", outcome: "error" });
    console.error("[ingest-recovery] reconciliation failed:", error);
  }
});
console.log("ironside-worker: ingest recovery running");

// Deletes raw event objects once they are past their project's retention;
// see spec/raw-retention-intents-v1.md.
const rawRetention = config.rawRetentionExecutionEnabled
  ? startRawRetentionSweep({
      pool: pgPool,
      clickhouse,
      storage,
      queue,
      defaultRetentionDays: config.defaultRetentionDays,
      intervalMs: config.rawRetentionSweepIntervalMs,
      onResult: (result) => {
        if (result.deleted > 0 || result.prepared > 0) {
          console.log(
            `[raw-retention] deleted=${result.deleted} prepared=${result.prepared} ` +
              `blocked=${result.blocked} skipped=${result.skipped} examined=${result.examined}`
          );
        }
        for (const failure of result.errors) {
          console.error(`[raw-retention] project=${failure.projectId}: ${failure.message}`);
        }
        if (result.errorCount > result.errors.length) {
          console.error(`[raw-retention] ${result.errorCount - result.errors.length} more error(s) not shown`);
        }
        metrics.schedulerRuns.inc({
          subsystem: "raw-retention",
          outcome: result.errorCount > 0 ? "error" : "success"
        });
      },
      onError: (error) => {
        metrics.schedulerRuns.inc({ subsystem: "raw-retention", outcome: "error" });
        console.error("[raw-retention] sweep failed:", error);
      }
    })
  : null;
console.log(
  config.rawRetentionExecutionEnabled
    ? "ironside-worker: raw retention sweep running"
    : "ironside-worker: raw retention disabled (RAW_RETENTION_EXECUTION_ENABLED is not true); raw events are kept"
);

// Owner-requested replays of raw batches, outside the ingest queue so live
// batches never wait behind them; see spec/replay-v1.md.
const replays = startReplayLoop({
  pool: pgPool,
  clickhouse,
  storage,
  materializeBatch: createBatchMaterializer(processorDeps),
  defaultRetentionDays: config.defaultRetentionDays,
  batchSize: config.replayBatchSize,
  intervalMs: config.replayIntervalMs,
  onResult: (result) => {
    if (result.claimed > 0) {
      console.log(`[replay] claimed=${result.claimed} replayed=${result.replayed} skipped=${result.skipped}`);
    }
    metrics.schedulerRuns.inc({ subsystem: "replay", outcome: "success" });
  },
  onError: (error) => {
    metrics.schedulerRuns.inc({ subsystem: "replay", outcome: "error" });
    console.error("[replay] tick failed:", error);
  }
});
console.log("ironside-worker: replay loop running");

// Drives scheduled exports, OTLP forwards, webhooks, and retention — see
// scheduler.ts for why a plain interval loop (not a second BullMQ queue)
// is sufficient here.
const scheduler = startScheduler({
  pool: pgPool,
  clickhouse,
  defaultRetentionDays: config.defaultRetentionDays,
  defaultTraceQuietPeriodSeconds: config.defaultTraceQuietPeriodSeconds,
  allowPrivateImportExportDestinations: config.allowPrivateImportExportDestinations,
  tickIntervalMs: config.schedulerTickIntervalMs,
  retentionIntervalMs: config.retentionIntervalMs,
  onRunOutcome: (subsystem, outcome) => metrics.schedulerRuns.inc({ subsystem, outcome }),
  onEnvironmentRegistryOverflow: (source, count) =>
    metrics.environmentRegistryOverflow.inc({ source }, count)
});
console.log("ironside-worker: scheduler running");

const metricsServer = metrics.serve(config.metricsPort, config.metricsToken);
console.log(`ironside-worker: metrics on :${config.metricsPort}/metrics`);

async function shutdown(): Promise<void> {
  scheduler.stop();
  recovery.stop();
  // Lets the replay batch in flight finish, so it does not leave its traces
  // blocked behind a barrier until another worker takes the lease over.
  const replaysStopped = replays.stop();
  rawRetention?.stop();
  metricsServer.close();
  await worker.close();
  await replaysStopped;
  await queue.close();
  await closeEvaluatorLifecycleFence(pgPool);
  await closeLangfuseMergeLocks(pgPool);
  await pgPool.end();
  await clickhouse.close();
  storage.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
