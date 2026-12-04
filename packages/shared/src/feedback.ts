import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { identifierSchema, type Score } from "./domain.js";

// End-user feedback (spec/feedback-v1.md). A feedback token binds one trace
// to the machine credential that signed it; the key is the credential's
// stored SHA-256 hash, so the app's server can sign offline and the API can
// check without any new secret. The SDK (packages/sdk/src/feedback.ts) signs
// the same bytes with Web Crypto; the fixed vector in both packages' tests
// keeps the two in step.

export const FEEDBACK_TOKEN_PREFIX = "ironside_fb_";
/** Longest lifetime the SDK signs. */
export const FEEDBACK_TOKEN_MAX_TTL_SECONDS = 24 * 60 * 60;
/** Clock skew the API allows past the longest lifetime. */
export const FEEDBACK_TOKEN_CLOCK_SKEW_SECONDS = 5 * 60;
/** Distinct feedback scores one trace may take from browsers per window. */
export const FEEDBACK_MAX_SCORES_PER_TRACE = 20;
export const FEEDBACK_TRACE_WINDOW_SECONDS = 24 * 60 * 60;
export const FEEDBACK_MAX_BODY_BYTES = 16 * 1024;

const SIGNING_CONTEXT = "ironside-feedback-v1.";
const MAX_TOKEN_LENGTH = 2048;
const TOKEN_PATTERN = /^ironside_fb_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const CREDENTIAL_PATTERN = /^ironside_sc_[0-9a-f]{64}$/;

export const feedbackTokenClaimsSchema = z
  .object({
    v: z.literal(1),
    /** The signing credential's `token_prefix`: `ironside_sc_` and 4 hex characters. */
    kp: z.string().regex(/^ironside_sc_[0-9a-f]{4}$/),
    tid: identifierSchema,
    oid: identifierSchema.optional(),
    exp: z.number().int().positive(),
    jti: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/)
  })
  .strict();
export type FeedbackTokenClaims = z.infer<typeof feedbackTokenClaimsSchema>;

export interface ParsedFeedbackToken {
  claims: FeedbackTokenClaims;
  /** The bytes the signature covers. */
  signingInput: string;
  signature: Buffer;
}

/** The HMAC key a credential signs with: its lowercase hex SHA-256, as `machine_credentials.token_hash` stores it. */
export function feedbackSigningKey(credentialToken: string): string {
  return createHash("sha256").update(credentialToken).digest("hex");
}

export function feedbackSignature(signingKey: string, signingInput: string): Buffer {
  return createHmac("sha256", signingKey).update(signingInput).digest();
}

/** Signs `claims` with a credential's hash. Tests and the API use this; the SDK has its own copy. */
export function signFeedbackToken(signingKey: string, claims: FeedbackTokenClaims): string {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signature = feedbackSignature(signingKey, `${SIGNING_CONTEXT}${payload}`).toString("base64url");
  return `${FEEDBACK_TOKEN_PREFIX}${payload}.${signature}`;
}

/** Signs a token for `traceId` with an `ironside_sc_` credential, as the SDK's `feedbackToken()` does. */
export function createFeedbackToken(input: {
  credentialToken: string;
  traceId: string;
  observationId?: string;
  expiresInSeconds?: number;
  nowMs?: number;
}): string {
  if (!CREDENTIAL_PATTERN.test(input.credentialToken)) {
    throw new Error("feedback tokens are signed with an ironside_sc_ credential");
  }
  const ttl = input.expiresInSeconds ?? 60 * 60;
  const now = Math.floor((input.nowMs ?? Date.now()) / 1000);
  return signFeedbackToken(feedbackSigningKey(input.credentialToken), {
    v: 1,
    kp: input.credentialToken.slice(0, FEEDBACK_TOKEN_PREFIX.length + 4),
    tid: input.traceId,
    ...(input.observationId !== undefined && { oid: input.observationId }),
    exp: now + ttl,
    jti: randomBytes(16).toString("base64url")
  });
}

/**
 * Parses a token and checks everything that needs no credential: format,
 * claims, and that it is unexpired and not longer-lived than the SDK signs.
 * Null means refuse.
 */
export function parseFeedbackToken(token: string, nowMs = Date.now()): ParsedFeedbackToken | null {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const match = TOKEN_PATTERN.exec(token);
  if (!match) return null;
  const [, payload, signature] = match as unknown as [string, string, string];

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const parsed = feedbackTokenClaimsSchema.safeParse(decoded);
  if (!parsed.success) return null;

  const now = Math.floor(nowMs / 1000);
  const latest = now + FEEDBACK_TOKEN_MAX_TTL_SECONDS + FEEDBACK_TOKEN_CLOCK_SKEW_SECONDS;
  if (parsed.data.exp <= now || parsed.data.exp > latest) return null;

  return {
    claims: parsed.data,
    signingInput: `${SIGNING_CONTEXT}${payload}`,
    signature: Buffer.from(signature, "base64url")
  };
}

/** Constant-time check of a parsed token against one candidate credential hash. */
export function feedbackSignatureMatches(token: ParsedFeedbackToken, signingKey: string): boolean {
  const expected = feedbackSignature(signingKey, token.signingInput);
  return expected.length === token.signature.length && timingSafeEqual(expected, token.signature);
}

export const feedbackRequestSchema = z
  .object({
    token: z.string().min(1).max(MAX_TOKEN_LENGTH),
    name: z.string().trim().min(1).max(200),
    value: z.union([z.number(), z.boolean()]).optional(),
    stringValue: z.string().min(1).max(1000).optional(),
    comment: z.string().max(4000).optional()
  })
  .strict()
  .refine((body) => (body.value === undefined) !== (body.stringValue === undefined), {
    message: "feedback requires exactly one of value or stringValue"
  });
export type FeedbackRequest = z.infer<typeof feedbackRequestSchema>;

export interface FeedbackResponse {
  id: string;
  batchId: string;
}

/** One id per token and name, so a resend (thumbs up, then down) replaces the score. */
export function feedbackScoreId(jti: string, name: string): string {
  return `fb_${createHash("sha256").update(`${jti}\0${name}`).digest("hex").slice(0, 32)}`;
}

/** The native `score-upsert` body for a checked request. */
export function feedbackScoreBody(
  claims: FeedbackTokenClaims,
  request: FeedbackRequest,
  receivedAt: Date
): Omit<Score, "projectId"> {
  const value =
    typeof request.value === "boolean"
      ? { dataType: "boolean" as const, value: request.value ? 1 : 0, stringValue: String(request.value) }
      : request.value !== undefined
        ? { dataType: "numeric" as const, value: request.value }
        : { dataType: "categorical" as const, stringValue: request.stringValue! };
  return {
    id: feedbackScoreId(claims.jti, request.name),
    traceId: claims.tid,
    ...(claims.oid !== undefined && { observationId: claims.oid }),
    name: request.name,
    ...value,
    source: "feedback",
    ...(request.comment && { comment: request.comment }),
    timestamp: receivedAt.toISOString(),
    metadata: {}
  };
}
