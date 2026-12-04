import { createClickHouseClient } from "@ironside/clickhouse";
import { runMigrations as runPgMigrations } from "@ironside/db";
import { createIngestQueue } from "@ironside/queue";
import type { IngestReplay, ListIngestReplaysResponse } from "@ironside/shared";
import { createObjectStorage } from "@ironside/storage";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestOwnerSession, ownerHeaders } from "./helpers/owner-session.js";

// Owner routes for raw batch replays (spec/replay-v1.md). Only the API side:
// creating, reading and cancelling rows. The worker's replay loop is covered
// by apps/worker/test/replay-runner.test.ts, which runs in its own schema, so
// nothing here is claimed while these tests run.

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

let ownerCookie: string;
let projectId: string;
let otherProjectId: string;
let foreignOrganizationId: string;
let foreignProjectId: string;

beforeAll(async () => {
  await runPgMigrations(pool);
  const owner = await createTestOwnerSession(pool);
  ownerCookie = owner.cookie;
  projectId = `proj_${ulid()}`;
  otherProjectId = `proj_${ulid()}`;
  await pool.query(
    "insert into projects (id, organization_id, name) values ($1, $2, $3), ($4, $2, $5)",
    [projectId, owner.organizationId, "replays-api-test", otherProjectId, "replays-api-test-other"]
  );
  foreignOrganizationId = `org_${ulid()}`;
  foreignProjectId = `proj_${ulid()}`;
  await pool.query("insert into organizations (id, name) values ($1, $2)", [foreignOrganizationId, "replays-foreign"]);
  await pool.query("insert into projects (id, organization_id, name) values ($1, $2, $3)", [
    foreignProjectId,
    foreignOrganizationId,
    "replays-api-test-foreign"
  ]);
});

afterAll(async () => {
  await pool.query("delete from projects where id = any($1)", [[projectId, otherProjectId, foreignProjectId]]);
  await pool.query("delete from organizations where id = $1", [foreignOrganizationId]);
  await queue.close();
  await pool.end();
  redis.disconnect();
  await clickhouse.close();
  storage.close();
});

function post(path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method: "POST",
      headers: ownerHeaders(ownerCookie, { "content-type": "application/json" }),
      ...(body !== undefined && { body: JSON.stringify(body) })
    })
  );
}

function get(path: string): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: ownerHeaders(ownerCookie) }));
}

describe("replay routes", () => {
  it("rejects requests without an owner session", async () => {
    const res = await app.request(`/api/v1/projects/${projectId}/replays`);
    expect(res.status).toBe(401);
  });

  it("creates a range replay, refuses a second while it is active, and cancels it", async () => {
    const created = await post(`/api/v1/projects/${projectId}/replays`, {
      receivedFrom: "2026-12-01T00:00:00+01:00",
      receivedTo: "2026-12-02T00:00:00Z"
    });
    expect(created.status).toBe(201);
    const replay = (await created.json()) as IngestReplay;
    expect(replay).toMatchObject({
      projectId,
      status: "queued",
      receivedFrom: "2026-11-30T23:00:00.000Z",
      receivedTo: "2026-12-02T00:00:00.000Z",
      batchIds: null,
      batchesReplayed: 0,
      batchesSkipped: { missing: 0, pending: 0, expired: 0, invalid: 0 },
      cancelRequested: false,
      finishedAt: null
    });
    expect(replay.id).toMatch(/^replay_/);
    expect(replay).not.toHaveProperty("cursor");

    const second = await post(`/api/v1/projects/${projectId}/replays`, { batchIds: [ulid()] });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ replayId: replay.id });

    const cancelled = await post(`/api/v1/projects/${projectId}/replays/${replay.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ id: replay.id, status: "cancelled", cancelRequested: true });
    // Cancelling again returns it unchanged.
    expect((await post(`/api/v1/projects/${projectId}/replays/${replay.id}/cancel`)).status).toBe(200);

    const next = await post(`/api/v1/projects/${projectId}/replays`, { batchIds: [ulid(), ulid()] });
    expect(next.status).toBe(201);
    const nextReplay = (await next.json()) as IngestReplay;
    expect(nextReplay.batchIds).toHaveLength(2);

    const listed = await get(`/api/v1/projects/${projectId}/replays`);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as ListIngestReplaysResponse;
    expect(body.replays.map((item) => item.id)).toEqual([nextReplay.id, replay.id]);

    const one = await get(`/api/v1/projects/${projectId}/replays/${nextReplay.id}`);
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ id: nextReplay.id, status: "queued" });
  });

  it("refuses to cancel a finished replay", async () => {
    const created = await post(`/api/v1/projects/${otherProjectId}/replays`, { batchIds: [ulid()] });
    const replay = (await created.json()) as IngestReplay;
    await pool.query("update ingest_replays set status = 'succeeded', finished_at = now() where id = $1", [replay.id]);
    const res = await post(`/api/v1/projects/${otherProjectId}/replays/${replay.id}/cancel`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "replay already succeeded", replay: { status: "succeeded" } });
  });

  it("never shows or cancels a replay through another project", async () => {
    const created = await post(`/api/v1/projects/${otherProjectId}/replays`, { batchIds: [ulid()] });
    expect(created.status).toBe(201);
    const replay = (await created.json()) as IngestReplay;

    expect((await get(`/api/v1/projects/${projectId}/replays/${replay.id}`)).status).toBe(404);
    expect((await post(`/api/v1/projects/${projectId}/replays/${replay.id}/cancel`)).status).toBe(404);
    const listed = (await (await get(`/api/v1/projects/${projectId}/replays`)).json()) as ListIngestReplaysResponse;
    expect(listed.replays.map((item) => item.id)).not.toContain(replay.id);
    expect((await get(`/api/v1/projects/${otherProjectId}/replays/${replay.id}`)).status).toBe(200);
  });

  it("returns 404 for another organization's project and creates nothing there", async () => {
    const res = await post(`/api/v1/projects/${foreignProjectId}/replays`, { batchIds: [ulid()] });
    expect(res.status).toBe(404);
    expect((await get(`/api/v1/projects/${foreignProjectId}/replays`)).status).toBe(404);
    const rows = await pool.query("select id from ingest_replays where project_id = $1", [foreignProjectId]);
    expect(rows.rows).toEqual([]);
  });

  it("rejects invalid selections with 400", async () => {
    for (const body of [
      {},
      { batchIds: [] },
      { batchIds: ["../other/2026/12/01/x"] },
      { receivedFrom: "2026-12-02T00:00:00Z", receivedTo: "2026-12-01T00:00:00Z" },
      { receivedFrom: "2026-12-01T00:00:00Z", receivedTo: "2026-12-02T00:00:00Z", batchIds: [ulid()] }
    ]) {
      const res = await post(`/api/v1/projects/${projectId}/replays`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await get(`/api/v1/projects/${projectId}/replays?limit=500`)).status).toBe(400);
  });
});
