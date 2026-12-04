import {
  FEEDBACK_MAX_SCORES_PER_TRACE,
  createFeedbackToken,
  feedbackSigningKey,
  signFeedbackToken,
  type IngestBatch,
  type QueueMessage
} from "@ironside/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

// POST /api/v1/feedback against in-memory stand-ins for Postgres, Redis,
// object storage and the queue, so the token, project-binding, limit and
// CORS rules run without services. apps/api/test/feedback.test.ts repeats
// the binding checks against the real stack.

interface FakeCredential {
  id: string;
  projectId: string;
  token: string;
  capabilities: string[];
  revoked?: boolean;
}

function credentialToken(hexDigit: string, prefix = hexDigit.repeat(4)): string {
  return `ironside_sc_${prefix}${hexDigit.repeat(60)}`;
}

class FakeRedis {
  readonly strings = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  readonly ttls = new Map<string, number>();

  async get(key: string) {
    return this.strings.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.strings.set(key, value);
    return "OK";
  }
  async incr(key: string) {
    const next = Number(this.strings.get(key) ?? "0") + 1;
    this.strings.set(key, String(next));
    return next;
  }
  async expire(key: string, seconds: number) {
    if (!this.strings.has(key)) return 0;
    this.ttls.set(key, seconds);
    return 1;
  }
  // Stands in for admitToTrace's Lua script, which feedback.test.ts runs
  // against Redis. Like a script, it does all its work before its first
  // await, so no other request's command runs in the middle of it.
  async eval(_script: string, _keys: number, key: string, member: string, window: number, cap: number) {
    const set = this.sets.get(key) ?? new Set<string>();
    let admitted = 1;
    if (!set.has(member)) {
      if (set.size < cap) set.add(member);
      else admitted = 0;
    }
    if (set.size > 0) {
      this.sets.set(key, set);
      if (!this.ttls.has(key)) this.ttls.set(key, window);
    }
    return admitted;
  }
}

function setup(options: { credentials: FakeCredential[]; rateLimit?: number }) {
  const redis = new FakeRedis();
  const objects = new Map<string, unknown>();
  const queued: QueueMessage[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("from machine_credentials")) {
        // Stands in for findFeedbackSigner's query. Its where clause (revoked,
        // expired, no ingest) is checked against Postgres in feedback.test.ts.
        const rows = options.credentials
          .filter((c) => c.token.slice(0, 16) === params[0] && !c.revoked && c.capabilities.includes("ingest"))
          .map((c) => ({ id: c.id, project_id: c.projectId, token_hash: feedbackSigningKey(c.token) }));
        return { rows };
      }
      // getProject from the rate limiter: no per-project override.
      return { rows: [] };
    }
  };
  const storage = {
    async putJson(key: string, value: unknown) {
      objects.set(key, value);
    }
  };
  const queue = {
    async add(_name: string, message: QueueMessage) {
      queued.push(message);
    }
  };
  const app = createApp({
    pgPool: pool as never,
    clickhouse: {} as never,
    redis: redis as never,
    storage: storage as never,
    queue: queue as never,
    webOrigins: ["http://localhost:5174"],
    defaultRateLimitPerMinute: options.rateLimit ?? 10_000
  });

  async function post(body: unknown, headers: Record<string, string> = {}) {
    return app.request("/api/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://shop.example", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body)
    });
  }

  function storedBatches(): IngestBatch[] {
    return queued.map((message) => objects.get(message.objectKey) as IngestBatch);
  }

  return { app, redis, queued, post, storedBatches };
}

const projectA: FakeCredential = {
  id: "cred_a",
  projectId: "proj_a",
  token: credentialToken("a"),
  capabilities: ["ingest", "media:write"]
};
const projectB: FakeCredential = {
  id: "cred_b",
  projectId: "proj_b",
  token: credentialToken("b"),
  capabilities: ["ingest", "media:write"]
};

describe("POST /api/v1/feedback", () => {
  it("stores a thumbs rating as a feedback score in the signing credential's project", async () => {
    const { post, queued, storedBatches } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "trace_1", observationId: "obs_1" });

    const res = await post({ token, name: "thumbs", value: true, comment: "spot on" });

    expect(res.status).toBe(202);
    const { id, batchId } = (await res.json()) as { id: string; batchId: string };
    expect(id).toMatch(/^fb_[0-9a-f]{32}$/);
    expect(queued).toEqual([expect.objectContaining({ batchId, projectId: "proj_a", eventCount: 1 })]);
    const [batch] = storedBatches();
    expect(batch?.projectId).toBe("proj_a");
    expect(batch?.events[0]).toMatchObject({
      type: "score-upsert",
      source: "native",
      body: {
        id,
        traceId: "trace_1",
        observationId: "obs_1",
        name: "thumbs",
        dataType: "boolean",
        value: 1,
        stringValue: "true",
        source: "feedback",
        comment: "spot on"
      }
    });
  });

  it("writes only into the signer's project, even for a trace id another project has", async () => {
    const { post, storedBatches } = setup({ credentials: [projectA, projectB] });
    const token = createFeedbackToken({ credentialToken: projectB.token, traceId: "shared_trace" });

    expect((await post({ token, name: "rating", value: 2 })).status).toBe(202);
    expect(storedBatches().map((batch) => batch.projectId)).toEqual(["proj_b"]);
  });

  it("refuses a token that names project A's credential but was signed with another key", async () => {
    const { post, queued } = setup({ credentials: [projectA, projectB] });
    const forged = signFeedbackToken(feedbackSigningKey(projectB.token), {
      v: 1,
      kp: projectA.token.slice(0, 16),
      tid: "trace_in_a",
      exp: Math.floor(Date.now() / 1000) + 600,
      jti: "forgedforgedforged"
    });

    const res = await post({ token: forged, name: "thumbs", value: false });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid feedback token" });
    expect(queued).toHaveLength(0);
  });

  it("refuses a body that tries to name its own trace or project", async () => {
    const { post, queued } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "trace_1" });

    for (const extra of [{ traceId: "trace_other" }, { projectId: "proj_b" }, { observationId: "obs_x" }]) {
      expect((await post({ token, name: "thumbs", value: true, ...extra })).status).toBe(400);
    }
    expect((await post({ token, name: "thumbs" })).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    expect(queued).toHaveLength(0);
  });

  it("refuses revoked, revocation-pending, ingest-less and unknown signers, and expired tokens", async () => {
    const revoked = { ...projectA, id: "cred_revoked", token: credentialToken("c"), revoked: true };
    const pending = { ...projectA, id: "cred_pending", token: credentialToken("d") };
    const integration = { ...projectA, id: "cred_int", token: credentialToken("e"), capabilities: ["traces:read", "scores:write"] };
    const { post, redis, queued } = setup({ credentials: [projectA, revoked, pending, integration] });
    await redis.set(`machinecred:v1:${feedbackSigningKey(pending.token)}`, "__revoked__");

    for (const credential of [revoked, pending, integration, { ...projectA, token: credentialToken("f") }]) {
      const token = createFeedbackToken({ credentialToken: credential.token, traceId: "trace_1" });
      expect((await post({ token, name: "thumbs", value: true })).status).toBe(401);
    }
    const expired = createFeedbackToken({
      credentialToken: projectA.token,
      traceId: "trace_1",
      nowMs: Date.now() - 2 * 60 * 60 * 1000
    });
    expect((await post({ token: expired, name: "thumbs", value: true })).status).toBe(401);
    expect(queued).toHaveLength(0);
  });

  it("checks every credential that shares the token's prefix", async () => {
    const sameprefix = { ...projectB, id: "cred_b2", token: credentialToken("9", "aaaa") };
    const { post, storedBatches } = setup({ credentials: [projectA, sameprefix] });
    const token = createFeedbackToken({ credentialToken: sameprefix.token, traceId: "trace_1" });

    expect((await post({ token, name: "thumbs", value: true })).status).toBe(202);
    expect(storedBatches()[0]?.projectId).toBe("proj_b");
  });

  it("takes at most 20 distinct feedback scores per trace, and a resend is free", async () => {
    const { post, redis } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "busy_trace" });

    for (let i = 0; i < FEEDBACK_MAX_SCORES_PER_TRACE; i++) {
      expect((await post({ token, name: `n${i}`, value: i })).status).toBe(202);
    }
    const over = await post({ token, name: "one_more", value: 1 });
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ error: "feedback limit reached for this trace" });
    // Changing an existing rating keeps its id, so it still goes through.
    expect((await post({ token, name: "n0", value: 5 })).status).toBe(202);
    expect(redis.ttls.get("feedback:trace:proj_a:busy_trace")).toBe(24 * 60 * 60);

    const other = createFeedbackToken({ credentialToken: projectA.token, traceId: "quiet_trace" });
    expect((await post({ token: other, name: "thumbs", value: true })).status).toBe(202);
  });

  it("starts the trace's 24-hour window when two first ratings arrive together", async () => {
    const { post, redis } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "new_trace" });

    const responses = await Promise.all([
      post({ token, name: "thumbs", value: true }),
      post({ token, name: "category", stringValue: "too long" })
    ]);

    expect(responses.map((res) => res.status)).toEqual([202, 202]);
    expect(redis.sets.get("feedback:trace:proj_a:new_trace")?.size).toBe(2);
    expect(redis.ttls.get("feedback:trace:proj_a:new_trace")).toBe(24 * 60 * 60);
  });

  it("admits exactly one of two new ratings sent together for the trace's last slot", async () => {
    const { post, redis } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "busy_trace" });
    for (let i = 0; i < FEEDBACK_MAX_SCORES_PER_TRACE - 1; i++) {
      expect((await post({ token, name: `n${i}`, value: i })).status).toBe(202);
    }

    const responses = await Promise.all([post({ token, name: "last_a", value: 1 }), post({ token, name: "last_b", value: 1 })]);

    expect(responses.map((res) => res.status).sort()).toEqual([202, 429]);
    expect(redis.sets.get("feedback:trace:proj_a:busy_trace")?.size).toBe(FEEDBACK_MAX_SCORES_PER_TRACE);
  });

  it("counts one new rating sent several times at once as one score, and stores none on a full trace", async () => {
    const { post, redis, storedBatches } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "busy_trace" });
    for (let i = 0; i < FEEDBACK_MAX_SCORES_PER_TRACE - 1; i++) {
      expect((await post({ token, name: `n${i}`, value: i })).status).toBe(202);
    }
    const sendTogether = (name: string) => Promise.all([1, 2, 3].map(() => post({ token, name, value: 1 })));

    // The same id three times: one slot, then resends of it.
    expect((await sendTogether("last")).map((res) => res.status)).toEqual([202, 202, 202]);
    for (let round = 0; round < 5; round++) {
      expect((await sendTogether(`extra_${round}`)).map((res) => res.status)).toEqual([429, 429, 429]);
    }

    const storedIds = new Set(storedBatches().map((batch) => (batch.events[0]?.body as { id: string }).id));
    expect(storedIds.size).toBe(FEEDBACK_MAX_SCORES_PER_TRACE);
    expect(redis.sets.get("feedback:trace:proj_a:busy_trace")?.size).toBe(FEEDBACK_MAX_SCORES_PER_TRACE);
  });

  it("gives a trace's set its window on the next rating when it has none, a resend included", async () => {
    const { post, redis } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "trace_1" });
    expect((await post({ token, name: "thumbs", value: true })).status).toBe(202);
    // As a request that failed between its add and its expiry would leave it.
    redis.ttls.delete("feedback:trace:proj_a:trace_1");

    expect((await post({ token, name: "thumbs", value: false })).status).toBe(202);
    expect(redis.ttls.get("feedback:trace:proj_a:trace_1")).toBe(24 * 60 * 60);
  });

  it("limits each project per minute under its own scope, after the token check", async () => {
    const { post, redis } = setup({ credentials: [projectA], rateLimit: 2 });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "trace_1" });
    const bad = createFeedbackToken({ credentialToken: credentialToken("f"), traceId: "trace_1" });

    expect((await post({ token: bad, name: "thumbs", value: true })).status).toBe(401);
    expect((await post({ token, name: "a", value: 1 })).status).toBe(202);
    expect((await post({ token, name: "b", value: 1 })).status).toBe(202);
    const limited = await post({ token, name: "c", value: 1 });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    expect([...redis.strings.keys()].some((key) => key.startsWith("ratelimit:feedback:proj_a:"))).toBe(true);
  });

  it("refuses bodies over 16 KB", async () => {
    const { post } = setup({ credentials: [projectA] });
    const token = createFeedbackToken({ credentialToken: projectA.token, traceId: "trace_1" });
    const res = await post({ token, name: "thumbs", value: true, comment: "x".repeat(17 * 1024) });
    expect(res.status).toBe(413);
  });

  it("answers any origin's preflight without credentials, and only on the feedback path", async () => {
    const { app } = setup({ credentials: [projectA] });
    const preflight = (path: string) =>
      app.request(path, {
        method: "OPTIONS",
        headers: {
          origin: "https://shop.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type"
        }
      });

    const feedback = await preflight("/api/v1/feedback");
    expect(feedback.status).toBe(204);
    expect(feedback.headers.get("access-control-allow-origin")).toBe("*");
    expect(feedback.headers.get("access-control-allow-credentials")).toBeNull();
    expect(feedback.headers.get("access-control-allow-methods")).toBe("POST,OPTIONS");

    const ingest = await preflight("/api/v1/ingest");
    expect(ingest.headers.get("access-control-allow-origin")).toBeNull();

    const owner = await app.request("/api/v1/feedback", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5174", "access-control-request-method": "POST" }
    });
    expect(owner.headers.get("access-control-allow-origin")).toBe("*");
    expect(owner.headers.get("access-control-allow-credentials")).toBeNull();
  });
});
