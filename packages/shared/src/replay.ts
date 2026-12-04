import { z } from "zod";
import { isoDateTime } from "./iso-datetime.js";
import { rawDayPrefix, rawObjectKey } from "./envelope.js";

// Owner contract for raw batch replay (spec/replay-v1.md): re-run chosen
// immutable raw batches of one project through the ingest materialization
// step, so stored rows become what today's code writes for them.

/** Batch ids per list replay. */
export const MAX_REPLAY_BATCH_IDS = 1_000;
/** Longest receivedAt range a replay may select. */
export const MAX_REPLAY_RANGE_DAYS = 366;
/** Batches one replay examines (replayed plus skipped) before it stops with limitReached. */
export const MAX_REPLAY_BATCHES = 10_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Upper-case Crockford base32 ULID, as the API generates batch ids. No slash can reach an object key. */
export const replayBatchIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "must be a batch id (ULID)");

export const createIngestReplayRequestSchema = z.union([
  z
    .object({
      receivedFrom: isoDateTime({ offset: true }),
      receivedTo: isoDateTime({ offset: true })
    })
    .strict()
    .refine((range) => Date.parse(range.receivedFrom) < Date.parse(range.receivedTo), {
      message: "receivedFrom must be before receivedTo",
      path: ["receivedTo"]
    })
    .refine(
      (range) => Date.parse(range.receivedTo) - Date.parse(range.receivedFrom) <= MAX_REPLAY_RANGE_DAYS * DAY_MS,
      { message: `the range must be at most ${MAX_REPLAY_RANGE_DAYS} days`, path: ["receivedTo"] }
    ),
  z
    .object({
      batchIds: z
        .array(replayBatchIdSchema)
        .min(1)
        .max(MAX_REPLAY_BATCH_IDS)
        .refine((ids) => new Set(ids).size === ids.length, "batch ids must be distinct")
    })
    .strict()
]);
export type CreateIngestReplayRequest = z.infer<typeof createIngestReplayRequestSchema>;

export const ingestReplayStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type IngestReplayStatus = z.infer<typeof ingestReplayStatusSchema>;

export const replaySkipReasons = ["missing", "pending", "expired", "invalid"] as const;
export type ReplaySkipReason = (typeof replaySkipReasons)[number];

export const replaySkipCountsSchema = z.object({
  missing: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  invalid: z.number().int().nonnegative()
});
export type ReplaySkipCounts = z.infer<typeof replaySkipCountsSchema>;

export const ingestReplaySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  status: ingestReplayStatusSchema,
  receivedFrom: z.string().nullable(),
  receivedTo: z.string().nullable(),
  batchIds: z.array(z.string()).nullable(),
  batchesReplayed: z.number().int().nonnegative(),
  batchesSkipped: replaySkipCountsSchema,
  lastBatchId: z.string().nullable(),
  lastReceivedAt: z.string().nullable(),
  limitReached: z.boolean(),
  error: z.string().nullable(),
  cancelRequested: z.boolean(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable()
});
export type IngestReplay = z.infer<typeof ingestReplaySchema>;

export const listIngestReplaysQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20)
});

export const listIngestReplaysResponseSchema = z.object({
  replays: z.array(ingestReplaySchema)
});
export type ListIngestReplaysResponse = z.infer<typeof listIngestReplaysResponseSchema>;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The millisecond time encoded in a ULID's first 10 characters. */
export function ulidTime(id: string): Date {
  let time = 0;
  for (const char of id.slice(0, 10)) {
    const value = CROCKFORD.indexOf(char);
    if (value === -1) throw new Error(`invalid ULID ${id}`);
    time = time * 32 + value;
  }
  return new Date(time);
}

/**
 * Raw object keys a listed batch id can have under this project, most likely
 * first: the UTC day of the ULID's time, then the day before and after, since
 * the API generates the id a few milliseconds from the batch's receivedAt.
 */
export function replayRawKeyCandidates(projectId: string, batchId: string): string[] {
  const time = ulidTime(batchId).getTime();
  return [time, time - DAY_MS, time + DAY_MS].map((at) => rawObjectKey(projectId, new Date(at), batchId));
}

/** The project's raw day prefixes covering [from, to), oldest first. */
export function replayDayPrefixes(projectId: string, from: Date, to: Date): string[] {
  const prefixes: string[] = [];
  const last = new Date(to.getTime() - 1);
  const lastDay = Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), last.getUTCDate());
  for (
    let day = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
    day <= lastDay;
    day += DAY_MS
  ) {
    prefixes.push(rawDayPrefix(projectId, new Date(day)));
  }
  return prefixes;
}
