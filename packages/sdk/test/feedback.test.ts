import { afterEach, describe, expect, it, vi } from "vitest";
import { init } from "../src/client.js";
import { createFeedbackToken, sendFeedback, signFeedbackToken } from "../src/feedback.js";
import type { IngestRequestEvent } from "../src/types.js";

// The same vector is pinned in packages/shared/test/feedback.test.ts, which
// the API checks tokens with, so the two signers cannot drift apart.
const VECTOR_CREDENTIAL = `ironside_sc_${"0123456789abcdef".repeat(4)}`;
const VECTOR_KEY = "e5c745ae5cdd45d9c43bf62ab0d84c2387cb163211d471989eb0fc38a0a5ba88";
const VECTOR_TOKEN =
  "ironside_fb_eyJ2IjoxLCJrcCI6Imlyb25zaWRlX3NjXzAxMjMiLCJ0aWQiOiJ0cmFjZV92ZWN0b3IiLCJleHAiOjIwMDAwMDAwMDAsImp0aSI6IkFBRUNBd1FGQmdjSUNRb0xEQTBPRHcifQ.V_wLYlwazAIl0itXzXB-bR0uqMVvlqmfDKorz75KdEw";

function decodeClaims(token: string): Record<string, unknown> {
  const payload = token.slice("ironside_fb_".length).split(".")[0]!;
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

describe("feedback tokens", () => {
  it("signs the shared fixed vector", async () => {
    await expect(
      signFeedbackToken(VECTOR_KEY, {
        v: 1,
        kp: "ironside_sc_0123",
        tid: "trace_vector",
        exp: 2_000_000_000,
        jti: "AAECAwQFBgcICQoLDA0ODw"
      })
    ).resolves.toBe(VECTOR_TOKEN);
  });

  it("feedbackToken() binds the trace, observation and lifetime, signed with the client's key", async () => {
    const client = init({ apiKey: VECTOR_CREDENTIAL, host: "http://localhost:8788", flushIntervalMs: Infinity });
    const before = Math.floor(Date.now() / 1000);
    const token = await client.feedbackToken({ traceId: "trace_1", observationId: "obs_1", expiresInSeconds: 600 });
    await client.shutdown();

    const claims = decodeClaims(token);
    expect(Object.keys(claims)).toEqual(["v", "kp", "tid", "oid", "exp", "jti"]);
    expect(claims).toMatchObject({ v: 1, kp: "ironside_sc_0123", tid: "trace_1", oid: "obs_1" });
    expect(claims.exp).toBeGreaterThanOrEqual(before + 600);
    expect(claims.exp).toBeLessThanOrEqual(before + 601);
    expect(claims.jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Re-signing the same claims with the credential's hash gives the same token.
    await expect(signFeedbackToken(VECTOR_KEY, claims as never)).resolves.toBe(token);
  });

  it("defaults to a 1-hour token, and refuses longer than 24 hours or a non-Ironside key", async () => {
    const now = Date.UTC(2026, 11, 4);
    const token = await createFeedbackToken(VECTOR_CREDENTIAL, { traceId: "trace_1" }, now);
    expect(decodeClaims(token)).toMatchObject({ exp: now / 1000 + 3600 });
    expect(decodeClaims(token)).not.toHaveProperty("oid");

    await expect(createFeedbackToken(VECTOR_CREDENTIAL, { traceId: "t", expiresInSeconds: 86_400 })).resolves.toMatch(
      /^ironside_fb_/
    );
    await expect(createFeedbackToken(VECTOR_CREDENTIAL, { traceId: "t", expiresInSeconds: 86_401 })).rejects.toThrow(
      /expiresInSeconds/
    );
    await expect(createFeedbackToken(VECTOR_CREDENTIAL, { traceId: "t", expiresInSeconds: 0 })).rejects.toThrow();
    await expect(createFeedbackToken(VECTOR_CREDENTIAL, { traceId: "" })).rejects.toThrow(/traceId/);
    await expect(createFeedbackToken("sk-live-123", { traceId: "t" })).rejects.toThrow(/ironside_sc_/);
  });
});

describe("sendFeedback", () => {
  it("posts the rating without credentials and returns the score id", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ id: "fb_1", batchId: "batch_1" }), { status: 202 });
    }) as unknown as typeof fetch;

    await expect(
      sendFeedback({ host: "https://ironside.example.com/", token: "tok", name: "thumbs", value: true, comment: "ok", fetchImpl })
    ).resolves.toEqual({ id: "fb_1", batchId: "batch_1" });

    expect(calls[0]?.url).toBe("https://ironside.example.com/api/v1/feedback");
    expect(calls[0]?.init?.method).toBe("POST");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("content-type")).toBe("application/json");
    expect(calls[0]?.init?.credentials).toBeUndefined();
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      token: "tok",
      name: "thumbs",
      value: true,
      comment: "ok"
    });

    await sendFeedback({ host: "https://i.example", token: "tok", name: "category", stringValue: "rude", fetchImpl });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ token: "tok", name: "category", stringValue: "rude" });
  });

  it("throws with the status when the API refuses", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":"invalid feedback token"}', { status: 401 })
    ) as unknown as typeof fetch;
    await expect(
      sendFeedback({ host: "https://i.example", token: "expired", name: "thumbs", value: false, fetchImpl })
    ).rejects.toThrow('feedback failed: 401 {"error":"invalid feedback token"}');
  });
});

describe("feedback relay", () => {
  const clients: { shutdown: () => Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.shutdown()));
  });

  it("sends a score-upsert with source feedback through ingest", async () => {
    const bodies: { events: IngestRequestEvent[] }[] = [];
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const client = init({ apiKey: "ironside_sc_test", host: "http://localhost:8788", fetchImpl });
    clients.push(client);

    client.feedback({ traceId: "trace_1", name: "thumbs", value: false, comment: "wrong" });
    client.feedback({ traceId: "trace_1", observationId: "obs_1", name: "rating", value: 4, id: "fb_fixed" });
    client.feedback({ traceId: "trace_1", name: "category", stringValue: "rude" });
    await client.flush();

    const scores = bodies.flatMap((body) => body.events).map((event) => {
      expect(event.type).toBe("score-upsert");
      return event.body as Record<string, unknown>;
    });
    expect(scores[0]).toMatchObject({
      traceId: "trace_1",
      name: "thumbs",
      dataType: "boolean",
      value: 0,
      stringValue: "false",
      source: "feedback",
      comment: "wrong"
    });
    expect(scores[1]).toMatchObject({ id: "fb_fixed", observationId: "obs_1", dataType: "numeric", value: 4 });
    expect(scores[2]).toMatchObject({ dataType: "categorical", stringValue: "rude", source: "feedback" });
    expect(scores[2]).not.toHaveProperty("value");
  });
});
