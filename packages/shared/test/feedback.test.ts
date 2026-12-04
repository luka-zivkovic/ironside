import { describe, expect, it } from "vitest";
import {
  FEEDBACK_TOKEN_MAX_TTL_SECONDS,
  createFeedbackToken,
  feedbackRequestSchema,
  feedbackScoreBody,
  feedbackScoreId,
  feedbackSignatureMatches,
  feedbackSigningKey,
  parseFeedbackToken,
  signFeedbackToken,
  type FeedbackTokenClaims
} from "../src/feedback.js";

// The same vector is pinned in packages/sdk/test/feedback.test.ts, so the
// SDK's Web Crypto signer and the API's checker cannot drift apart. It was
// also checked with Python's hmac module.
const VECTOR_CREDENTIAL = `ironside_sc_${"0123456789abcdef".repeat(4)}`;
const VECTOR_CLAIMS: FeedbackTokenClaims = {
  v: 1,
  kp: "ironside_sc_0123",
  tid: "trace_vector",
  exp: 2_000_000_000,
  jti: "AAECAwQFBgcICQoLDA0ODw"
};
const VECTOR_TOKEN =
  "ironside_fb_eyJ2IjoxLCJrcCI6Imlyb25zaWRlX3NjXzAxMjMiLCJ0aWQiOiJ0cmFjZV92ZWN0b3IiLCJleHAiOjIwMDAwMDAwMDAsImp0aSI6IkFBRUNBd1FGQmdjSUNRb0xEQTBPRHcifQ.V_wLYlwazAIl0itXzXB-bR0uqMVvlqmfDKorz75KdEw";
const VECTOR_NOW_MS = (2_000_000_000 - 60) * 1000;

function credential(hexDigit: string): string {
  return `ironside_sc_${hexDigit.repeat(64)}`;
}

describe("feedback tokens", () => {
  it("signs the fixed vector with the credential's SHA-256 hash", () => {
    expect(feedbackSigningKey(VECTOR_CREDENTIAL)).toBe(
      "e5c745ae5cdd45d9c43bf62ab0d84c2387cb163211d471989eb0fc38a0a5ba88"
    );
    expect(signFeedbackToken(feedbackSigningKey(VECTOR_CREDENTIAL), VECTOR_CLAIMS)).toBe(VECTOR_TOKEN);
  });

  it("parses the vector and matches only the signing credential's hash", () => {
    const parsed = parseFeedbackToken(VECTOR_TOKEN, VECTOR_NOW_MS);
    expect(parsed?.claims).toEqual(VECTOR_CLAIMS);
    expect(feedbackSignatureMatches(parsed!, feedbackSigningKey(VECTOR_CREDENTIAL))).toBe(true);
    expect(feedbackSignatureMatches(parsed!, feedbackSigningKey(credential("a")))).toBe(false);
  });

  it("binds the trace: editing the payload breaks the signature", () => {
    const [payload, signature] = VECTOR_TOKEN.slice("ironside_fb_".length).split(".") as [string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const forgedPayload = Buffer.from(JSON.stringify({ ...claims, tid: "someone_elses_trace" })).toString(
      "base64url"
    );
    const forged = parseFeedbackToken(`ironside_fb_${forgedPayload}.${signature}`, VECTOR_NOW_MS);
    expect(forged?.claims.tid).toBe("someone_elses_trace");
    expect(feedbackSignatureMatches(forged!, feedbackSigningKey(VECTOR_CREDENTIAL))).toBe(false);
  });

  it("creates tokens with the credential prefix, the trace and observation, and the lifetime", () => {
    const now = Date.UTC(2026, 11, 4);
    const token = createFeedbackToken({
      credentialToken: credential("b"),
      traceId: "trace_1",
      observationId: "obs_1",
      expiresInSeconds: 120,
      nowMs: now
    });
    const parsed = parseFeedbackToken(token, now);
    expect(parsed?.claims).toMatchObject({
      v: 1,
      kp: "ironside_sc_bbbb",
      tid: "trace_1",
      oid: "obs_1",
      exp: now / 1000 + 120
    });
    expect(parsed?.claims.jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(feedbackSignatureMatches(parsed!, feedbackSigningKey(credential("b")))).toBe(true);
    expect(() => createFeedbackToken({ credentialToken: "sk-not-ironside", traceId: "t" })).toThrow();
  });

  it("refuses expired tokens and tokens that live longer than the SDK signs", () => {
    const key = feedbackSigningKey(VECTOR_CREDENTIAL);
    const now = 1_800_000_000;
    const sign = (exp: number) => signFeedbackToken(key, { ...VECTOR_CLAIMS, exp });
    expect(parseFeedbackToken(sign(now), now * 1000)).toBeNull();
    expect(parseFeedbackToken(sign(now - 1), now * 1000)).toBeNull();
    expect(parseFeedbackToken(sign(now + 1), now * 1000)).not.toBeNull();
    // 24 hours plus 5 minutes of skew is the longest accepted.
    expect(parseFeedbackToken(sign(now + FEEDBACK_TOKEN_MAX_TTL_SECONDS + 300), now * 1000)).not.toBeNull();
    expect(parseFeedbackToken(sign(now + FEEDBACK_TOKEN_MAX_TTL_SECONDS + 301), now * 1000)).toBeNull();
  });

  it("refuses malformed tokens and unknown or invalid claims", () => {
    const key = feedbackSigningKey(VECTOR_CREDENTIAL);
    const signRaw = (claims: unknown) => signFeedbackToken(key, claims as FeedbackTokenClaims);
    expect(parseFeedbackToken("", VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(VECTOR_CREDENTIAL, VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(`${VECTOR_TOKEN}x`, VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(`ironside_fb_${"a".repeat(2100)}.${"b".repeat(43)}`, VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(`ironside_fb_bm90IGpzb24.${"b".repeat(43)}`, VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(signRaw({ ...VECTOR_CLAIMS, projectId: "proj_x" }), VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(signRaw({ ...VECTOR_CLAIMS, v: 2 }), VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(signRaw({ ...VECTOR_CLAIMS, kp: "ironside_sc_XYZW" }), VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(signRaw({ ...VECTOR_CLAIMS, jti: "short" }), VECTOR_NOW_MS)).toBeNull();
    expect(parseFeedbackToken(signRaw({ ...VECTOR_CLAIMS, tid: "" }), VECTOR_NOW_MS)).toBeNull();
  });
});

describe("feedback requests and scores", () => {
  const token = VECTOR_TOKEN;

  it("needs exactly one of value and stringValue, and refuses unknown keys", () => {
    expect(feedbackRequestSchema.safeParse({ token, name: "thumbs", value: true }).success).toBe(true);
    expect(feedbackRequestSchema.safeParse({ token, name: "rating", value: 4 }).success).toBe(true);
    expect(feedbackRequestSchema.safeParse({ token, name: "category", stringValue: "wrong" }).success).toBe(true);
    expect(feedbackRequestSchema.safeParse({ token, name: "thumbs" }).success).toBe(false);
    expect(feedbackRequestSchema.safeParse({ token, name: "x", value: 1, stringValue: "a" }).success).toBe(false);
    expect(feedbackRequestSchema.safeParse({ token, name: "x", value: Number.NaN }).success).toBe(false);
    expect(feedbackRequestSchema.safeParse({ token, name: " ", value: 1 }).success).toBe(false);
    expect(feedbackRequestSchema.safeParse({ token, name: "x", value: 1, traceId: "other" }).success).toBe(false);
    expect(feedbackRequestSchema.safeParse({ token, name: "x", value: 1, comment: "c".repeat(4001) }).success).toBe(
      false
    );
  });

  it("derives one score id per token and name", () => {
    expect(feedbackScoreId("jti_aaaaaaaaaaaaaaaa", "thumbs")).toMatch(/^fb_[0-9a-f]{32}$/);
    expect(feedbackScoreId("jti_aaaaaaaaaaaaaaaa", "thumbs")).toBe(feedbackScoreId("jti_aaaaaaaaaaaaaaaa", "thumbs"));
    expect(feedbackScoreId("jti_aaaaaaaaaaaaaaaa", "thumbs")).not.toBe(
      feedbackScoreId("jti_aaaaaaaaaaaaaaaa", "rating")
    );
    expect(feedbackScoreId("jti_aaaaaaaaaaaaaaaa", "thumbs")).not.toBe(
      feedbackScoreId("jti_bbbbbbbbbbbbbbbb", "thumbs")
    );
  });

  it("builds a feedback score for thumbs, numbers and categories", () => {
    const receivedAt = new Date("2026-12-04T10:00:00.000Z");
    const claims = { ...VECTOR_CLAIMS, oid: "obs_1" };
    const thumbs = feedbackScoreBody(claims, { token, name: "thumbs", value: false, comment: "wrong answer" }, receivedAt);
    expect(thumbs).toEqual({
      id: feedbackScoreId(VECTOR_CLAIMS.jti, "thumbs"),
      traceId: "trace_vector",
      observationId: "obs_1",
      name: "thumbs",
      dataType: "boolean",
      value: 0,
      stringValue: "false",
      source: "feedback",
      comment: "wrong answer",
      timestamp: "2026-12-04T10:00:00.000Z",
      metadata: {}
    });
    expect(feedbackScoreBody(VECTOR_CLAIMS, { token, name: "rating", value: 4 }, receivedAt)).toMatchObject({
      dataType: "numeric",
      value: 4
    });
    const category = feedbackScoreBody(VECTOR_CLAIMS, { token, name: "category", stringValue: "rude" }, receivedAt);
    expect(category).toMatchObject({ dataType: "categorical", stringValue: "rude" });
    expect(category).not.toHaveProperty("value");
    expect(category).not.toHaveProperty("observationId");
  });
});
