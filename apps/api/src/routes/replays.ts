import {
  cancelIngestReplay,
  createIngestReplay,
  getIngestReplay,
  IngestReplayConflictError,
  listIngestReplays,
  type IngestReplayRecord
} from "@ironside/db";
import {
  createIngestReplayRequestSchema,
  listIngestReplaysQuerySchema,
  type IngestReplay,
  type ListIngestReplaysResponse
} from "@ironside/shared";
import { Hono } from "hono";
import type { Pool } from "pg";
import { ulid } from "ulid";
import type { OwnerProjectEnv } from "../middleware/owner-session.js";

export interface ReplaysDeps {
  pool: Pool;
}

// Owner-requested replays of the project's raw batches (spec/replay-v1.md).
// The API only records the request; worker replay loops do the work. Every
// lookup is by the authorized project and the replay id, so another
// project's replay is the same 404 as a missing one.
function toResponse(replay: IngestReplayRecord): IngestReplay {
  const { cursor: _cursor, failedAttempts: _failedAttempts, ...response } = replay;
  return response;
}

export function replaysRoutes(deps: ReplaysDeps): Hono<OwnerProjectEnv> {
  const app = new Hono<OwnerProjectEnv>();

  app.post("/replays", async (c) => {
    const parsed = createIngestReplayRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "invalid replay request", issues: parsed.error.issues }, 400);
    }
    const projectId = c.get("projectId");
    const selection =
      "batchIds" in parsed.data
        ? { batchIds: parsed.data.batchIds }
        : {
            receivedFrom: new Date(parsed.data.receivedFrom).toISOString(),
            receivedTo: new Date(parsed.data.receivedTo).toISOString()
          };
    try {
      const replay = await createIngestReplay(deps.pool, { id: `replay_${ulid()}`, projectId, ...selection });
      return c.json(toResponse(replay), 201);
    } catch (error) {
      if (!(error instanceof IngestReplayConflictError)) throw error;
      return c.json({ error: error.message, replayId: error.activeReplayId }, 409);
    }
  });

  app.get("/replays", async (c) => {
    const parsed = listIngestReplaysQuerySchema.safeParse({ limit: c.req.query("limit") });
    if (!parsed.success) {
      return c.json({ error: "invalid query", issues: parsed.error.issues }, 400);
    }
    const replays = await listIngestReplays(deps.pool, c.get("projectId"), parsed.data.limit);
    const response: ListIngestReplaysResponse = { replays: replays.map(toResponse) };
    return c.json(response, 200);
  });

  app.get("/replays/:replayId", async (c) => {
    const replay = await getIngestReplay(deps.pool, c.get("projectId"), c.req.param("replayId"));
    if (!replay) return c.json({ error: "replay not found" }, 404);
    return c.json(toResponse(replay), 200);
  });

  app.post("/replays/:replayId/cancel", async (c) => {
    const replay = await cancelIngestReplay(deps.pool, c.get("projectId"), c.req.param("replayId"));
    if (!replay) return c.json({ error: "replay not found" }, 404);
    if (replay.status === "succeeded" || replay.status === "failed") {
      return c.json({ error: `replay already ${replay.status}`, replay: toResponse(replay) }, 409);
    }
    return c.json(toResponse(replay), 200);
  });

  return app;
}
