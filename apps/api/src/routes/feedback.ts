import type { ObjectStorage } from "@ironside/storage";
import {
  FEEDBACK_MAX_BODY_BYTES,
  FEEDBACK_MAX_SCORES_PER_TRACE,
  FEEDBACK_TRACE_WINDOW_SECONDS,
  INGEST_SCHEMA_VERSION,
  feedbackRequestSchema,
  feedbackScoreBody,
  parseFeedbackToken,
  type FeedbackRequest,
  type FeedbackResponse,
  type FeedbackTokenClaims,
  type IngestBatch,
  type QueueMessage
} from "@ironside/shared";
import type { Queue } from "bullmq";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { ulid } from "ulid";
import { findFeedbackSigner } from "../lib/feedback-tokens.js";
import { persistAndEnqueueIngestBatch } from "../lib/persist-ingest-batch.js";
import type { AuthEnv } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";

export interface FeedbackDeps {
  pool: Pool;
  redis: Redis;
  storage: ObjectStorage;
  queue: Queue<QueueMessage>;
  /** The project's feedback limit when it has no `rate_limit_per_minute` of its own. */
  defaultRateLimitPerMinute: number;
}

export interface FeedbackEnv {
  Variables: AuthEnv["Variables"] & {
    feedback: { claims: FeedbackTokenClaims; request: FeedbackRequest };
  };
}

const TRACE_LIMIT_PREFIX = "feedback:trace:";

/**
 * Checks the body, then the token, and binds the request to the project of
 * the credential that signed it. Nothing in the body can choose a project
 * or a trace.
 */
function feedbackTokenAuth(deps: FeedbackDeps): MiddlewareHandler<FeedbackEnv> {
  return async (c, next) => {
    const parsed = feedbackRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "invalid feedback", issues: parsed.error.issues }, 400);
    }
    const token = parseFeedbackToken(parsed.data.token);
    const signer = token ? await findFeedbackSigner(deps.pool, deps.redis, token) : null;
    if (!token || !signer) {
      return c.json({ error: "invalid feedback token" }, 401);
    }
    c.set("projectId", signer.projectId);
    c.set("credentialId", signer.credentialId);
    c.set("feedback", { claims: token.claims, request: parsed.data });
    await next();
  };
}

// KEYS[1] is the trace's set; ARGV is the score id, the window in seconds and
// the cap. Returns 1 when the id is admitted and 0 when the trace is full.
const ADMIT_TO_TRACE_SCRIPT = `
local admitted = 1
if redis.call("SISMEMBER", KEYS[1], ARGV[1]) == 0 then
  if redis.call("SCARD", KEYS[1]) < tonumber(ARGV[3]) then
    redis.call("SADD", KEYS[1], ARGV[1])
  else
    admitted = 0
  end
end
redis.call("EXPIRE", KEYS[1], ARGV[2], "NX")
return admitted
`;

/**
 * Admits a score id to the trace's set of browser feedback. A resend of an
 * id already in the set is free; a new id is added only while the set has
 * room, so nothing is ever added and taken back out.
 *
 * The check, the add and the expiry run as one Lua script, so no other
 * request sees a step of it: concurrent requests fill exactly the free
 * slots, and a set never holds more than the cap. Every request sets the
 * window's expiry when the set has none (EXPIRE NX, Redis 7), so the window
 * starts with the set's first id, is never pushed out, and a set left
 * without an expiry gets one on the next request.
 */
async function admitToTrace(redis: Redis, projectId: string, traceId: string, scoreId: string): Promise<boolean> {
  const key = `${TRACE_LIMIT_PREFIX}${projectId}:${traceId}`;
  const admitted = await redis.eval(
    ADMIT_TO_TRACE_SCRIPT,
    1,
    key,
    scoreId,
    FEEDBACK_TRACE_WINDOW_SECONDS,
    FEEDBACK_MAX_SCORES_PER_TRACE
  );
  return admitted === 1;
}

/**
 * POST /api/v1/feedback — end-user feedback from a browser, authorized by a
 * feedback token the app's server signed for one trace (spec/feedback-v1.md).
 * The score goes through the same durable batch path as /api/v1/ingest.
 */
export function feedbackRoutes(deps: FeedbackDeps): Hono<FeedbackEnv> {
  const app = new Hono<FeedbackEnv>();

  app.post(
    "/feedback",
    bodyLimit({
      maxSize: FEEDBACK_MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413)
    }),
    feedbackTokenAuth(deps),
    // Its own budget, so browsers cannot spend the project's ingest limit.
    rateLimit(deps.redis, {
      defaultLimit: deps.defaultRateLimitPerMinute,
      windowSeconds: 60,
      pool: deps.pool,
      scope: "feedback"
    }),
    async (c) => {
      const projectId = c.get("projectId");
      const { claims, request } = c.get("feedback");
      const receivedAt = new Date();
      const body = feedbackScoreBody(claims, request, receivedAt);

      if (!(await admitToTrace(deps.redis, projectId, claims.tid, body.id))) {
        return c.json({ error: "feedback limit reached for this trace" }, 429);
      }

      const batchId = ulid();
      const eventId = ulid();
      const batch: IngestBatch = {
        batchId,
        projectId,
        receivedAt: receivedAt.toISOString(),
        events: [
          {
            id: eventId,
            type: "score-upsert",
            source: "native",
            schemaVersion: INGEST_SCHEMA_VERSION,
            idempotencyKey: eventId,
            body
          }
        ]
      };
      await persistAndEnqueueIngestBatch(deps, batch);

      const response: FeedbackResponse = { id: body.id, batchId };
      return c.json(response, 202);
    }
  );

  return app;
}
