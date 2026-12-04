import { createClickHouseClient } from "@ironside/clickhouse";
import { runMigrations } from "@ironside/db";
import { createIngestQueue } from "@ironside/queue";
import {
  FEEDBACK_MAX_SCORES_PER_TRACE,
  FEEDBACK_TRACE_WINDOW_SECONDS,
  createFeedbackToken,
  feedbackSigningKey,
  pendingIngestObjectKey,
  signFeedbackToken,
  type IngestBatch
} from "@ironside/shared";
import { createObjectStorage } from "@ironside/storage";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { __testing, hashMachineCredential, revokeMachineCredential } from "../src/lib/machine-credentials.js";
import { createTestMachineCredential } from "./helpers/machine-credential.js";

// End-user feedback against the live compose stack: real credentials in
// Postgres, revocation sentinels in Redis, raw batches in MinIO and jobs in
// the queue. apps/api/test/feedback-route.test.ts covers the same route's
// limits and CORS without services.

const config = loadConfig();
const pool = new Pool({ connectionString: config.databaseUrl });
const redis = new Redis(config.redisUrl);
const clickhouse = createClickHouseClient(config.clickhouse);
const storage = createObjectStorage(config.storage);
const queue = createIngestQueue(config.redisUrl);
const app = createApp({
  pgPool: pool,
  clickhouse,
  redis,
  storage,
  queue,
  webOrigins: ["http://localhost:5174"],
  defaultRateLimitPerMinute: 10000
});

const organizationId = `org_${ulid()}`;
const projectA = `proj_${ulid()}`;
const projectB = `proj_${ulid()}`;
let ingestA: { id: string; token: string };
let ingestB: { id: string; token: string };
let integrationA: string;

beforeAll(async () => {
  await runMigrations(pool);
  await storage.ensureBucket();
  await pool.query("insert into organizations (id, name) values ($1, $2)", [organizationId, "feedback-test-org"]);
  for (const projectId of [projectA, projectB]) {
    await pool.query("insert into projects (id, organization_id, name) values ($1, $2, $3)", [
      projectId,
      organizationId,
      `feedback ${projectId}`
    ]);
  }
  ingestA = await createTestMachineCredential(pool, projectA, "feedback a", "ingest");
  ingestB = await createTestMachineCredential(pool, projectB, "feedback b", "ingest");
  integrationA = (await createTestMachineCredential(pool, projectA, "feedback integration", "integration")).token;
});

afterAll(async () => {
  await pool.query("delete from organizations where id = $1", [organizationId]);
  await queue.close();
  await pool.end();
  redis.disconnect();
  await clickhouse.close();
  storage.close();
});

function postFeedback(body: unknown) {
  return app.request("/api/v1/feedback", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://shop.example" },
    body: JSON.stringify(body)
  });
}

async function acceptedBatch(res: Response): Promise<IngestBatch> {
  expect(res.status).toBe(202);
  return storedBatch(((await res.json()) as { batchId: string }).batchId);
}

async function storedBatch(batchId: string): Promise<IngestBatch> {
  const job = await queue.getJob(batchId);
  expect(job).toBeDefined();
  const batch = (await storage.getJson(job!.data.objectKey)) as IngestBatch;
  await storage.delete(pendingIngestObjectKey(batchId));
  return batch;
}

describe("POST /api/v1/feedback (live stack)", () => {
  it("stores feedback in the project of the credential that signed the token", async () => {
    const traceId = `trace_${ulid()}`;
    const token = createFeedbackToken({ credentialToken: ingestA.token, traceId });

    const res = await postFeedback({ token, name: "thumbs", value: true, comment: "helpful" });

    expect(res.status).toBe(202);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const { id, batchId } = (await res.json()) as { id: string; batchId: string };
    const batch = await storedBatch(batchId);
    expect(batch.projectId).toBe(projectA);
    expect(batch.events[0]?.body).toMatchObject({ id, traceId, source: "feedback", dataType: "boolean", value: 1 });
  });

  it("never writes into another project: a token signed by project B lands in B", async () => {
    const sharedTraceId = `trace_${ulid()}`;
    const token = createFeedbackToken({ credentialToken: ingestB.token, traceId: sharedTraceId });

    const res = await postFeedback({ token, name: "rating", value: 3 });

    expect(res.status).toBe(202);
    const { batchId } = (await res.json()) as { batchId: string };
    expect((await storedBatch(batchId)).projectId).toBe(projectB);
  });

  it("refuses a token that names project A's credential but is signed with project B's", async () => {
    const forged = signFeedbackToken(feedbackSigningKey(ingestB.token), {
      v: 1,
      kp: ingestA.token.slice(0, 16),
      tid: `trace_${ulid()}`,
      exp: Math.floor(Date.now() / 1000) + 600,
      jti: ulid()
    });
    const res = await postFeedback({ token: forged, name: "thumbs", value: false });
    expect(res.status).toBe(401);
  });

  it("refuses tokens signed by an Integration credential", async () => {
    const token = createFeedbackToken({ credentialToken: integrationA, traceId: `trace_${ulid()}` });
    expect((await postFeedback({ token, name: "thumbs", value: true })).status).toBe(401);
  });

  it("stops a credential's tokens as soon as it is revoked", async () => {
    const credential = await createTestMachineCredential(pool, projectA, "feedback revoked", "ingest");
    const token = createFeedbackToken({ credentialToken: credential.token, traceId: `trace_${ulid()}` });
    const before = await postFeedback({ token, name: "thumbs", value: true });
    expect(before.status).toBe(202);
    await storedBatch(((await before.json()) as { batchId: string }).batchId);

    await revokeMachineCredential(pool, redis, {
      projectId: projectA,
      organizationId,
      credentialId: credential.id,
      actor: { principalId: null, username: "feedback test" }
    });

    expect((await postFeedback({ token, name: "thumbs", value: false })).status).toBe(401);
    // The Redis revocation flag lasts a minute; revoked_at refuses after it.
    await redis.del(`${__testing.CACHE_PREFIX}${hashMachineCredential(credential.token)}`);
    expect((await postFeedback({ token, name: "thumbs", value: false })).status).toBe(401);
  });

  it("refuses the tokens of a credential that has expired", async () => {
    const credential = await createTestMachineCredential(pool, projectA, "feedback expiring", "ingest");
    const token = createFeedbackToken({ credentialToken: credential.token, traceId: `trace_${ulid()}` });
    await acceptedBatch(await postFeedback({ token, name: "thumbs", value: true }));

    await pool.query(
      `update machine_credentials
          set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
        where id = $1`,
      [credential.id]
    );

    expect((await postFeedback({ token, name: "thumbs", value: false })).status).toBe(401);
  });

  it("starts a trace's window in Redis when two first ratings arrive together", async () => {
    const traceId = `trace_${ulid()}`;
    const token = createFeedbackToken({ credentialToken: ingestA.token, traceId });

    const responses = await Promise.all([
      postFeedback({ token, name: "thumbs", value: true }),
      postFeedback({ token, name: "category", stringValue: "too long" })
    ]);

    for (const res of responses) await acceptedBatch(res);
    const key = `feedback:trace:${projectA}:${traceId}`;
    expect(await redis.scard(key)).toBe(2);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(FEEDBACK_TRACE_WINDOW_SECONDS - 60);
    expect(ttl).toBeLessThanOrEqual(FEEDBACK_TRACE_WINDOW_SECONDS);
    await redis.del(key);
  });

  it("admits exactly one of two new ratings sent together for a trace's last slot", async () => {
    const traceId = `trace_${ulid()}`;
    const key = `feedback:trace:${projectA}:${traceId}`;
    const counted = Array.from({ length: FEEDBACK_MAX_SCORES_PER_TRACE - 1 }, (_, i) => `fb_counted_${i}`);
    await redis.sadd(key, ...counted);
    const token = createFeedbackToken({ credentialToken: ingestA.token, traceId });

    const responses = await Promise.all([
      postFeedback({ token, name: "last_a", value: 1 }),
      postFeedback({ token, name: "last_b", value: 1 })
    ]);

    expect(responses.map((res) => res.status).sort()).toEqual([202, 429]);
    await acceptedBatch(responses.find((res) => res.status === 202)!);
    expect(await redis.scard(key)).toBe(FEEDBACK_MAX_SCORES_PER_TRACE);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    await redis.del(key);
  });

  it("counts one new rating sent several times at once as one score, and stores none on a full trace", async () => {
    const traceId = `trace_${ulid()}`;
    const key = `feedback:trace:${projectA}:${traceId}`;
    const counted = Array.from({ length: FEEDBACK_MAX_SCORES_PER_TRACE - 1 }, (_, i) => `fb_counted_${i}`);
    await redis.sadd(key, ...counted);
    const token = createFeedbackToken({ credentialToken: ingestA.token, traceId });
    const sendTogether = (name: string) => Promise.all([1, 2, 3].map(() => postFeedback({ token, name, value: 1 })));

    const last = await sendTogether("last");
    const lastIds = new Set<string>();
    for (const res of last) lastIds.add(((await acceptedBatch(res)).events[0]?.body as { id: string }).id);
    expect(lastIds.size).toBe(1);
    for (let round = 0; round < 5; round++) {
      expect((await sendTogether(`extra_${round}`)).map((res) => res.status)).toEqual([429, 429, 429]);
    }

    expect(await redis.scard(key)).toBe(FEEDBACK_MAX_SCORES_PER_TRACE);
    expect(await redis.sismember(key, [...lastIds][0]!)).toBe(1);
    await redis.del(key);
  });

  it("never pushes a trace's window out, and gives a set left without one its window", async () => {
    const traceId = `trace_${ulid()}`;
    const key = `feedback:trace:${projectA}:${traceId}`;
    const token = createFeedbackToken({ credentialToken: ingestA.token, traceId });
    await acceptedBatch(await postFeedback({ token, name: "thumbs", value: true }));

    await redis.expire(key, 100);
    await acceptedBatch(await postFeedback({ token, name: "category", stringValue: "too long" }));
    await acceptedBatch(await postFeedback({ token, name: "thumbs", value: false }));
    expect(await redis.ttl(key)).toBeLessThanOrEqual(100);

    await redis.persist(key);
    await acceptedBatch(await postFeedback({ token, name: "thumbs", value: true }));
    expect(await redis.ttl(key)).toBeGreaterThan(FEEDBACK_TRACE_WINDOW_SECONDS - 60);
    await redis.del(key);
  });
});
