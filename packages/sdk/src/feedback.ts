// End-user feedback (spec/feedback-v1.md). The app's server signs a
// short-lived feedback token for one trace; its page sends the rating with
// sendFeedback(), which never needs the machine credential. The wire format
// is duplicated from @ironside/shared's feedback.ts, as types.ts duplicates
// the envelope, and both packages' tests pin the same signed vector. Web
// Crypto only, so this runs on Node 20+, edge runtimes and browsers.

const TOKEN_PREFIX = "ironside_fb_";
const SIGNING_CONTEXT = "ironside-feedback-v1.";
const CREDENTIAL_PATTERN = /^ironside_sc_[0-9a-f]{64}$/;
/** The longest lifetime the API accepts. */
export const FEEDBACK_TOKEN_MAX_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_TTL_SECONDS = 60 * 60;

export interface FeedbackTokenOptions {
  traceId: string;
  /** Binds the feedback to one observation of the trace. */
  observationId?: string;
  /** Default 3600 (1 hour); at most 86400 (24 hours). */
  expiresInSeconds?: number;
}

export interface FeedbackTokenClaims {
  v: 1;
  kp: string;
  tid: string;
  oid?: string;
  exp: number;
  jti: string;
}

type FeedbackValue =
  | { value: number | boolean; stringValue?: undefined }
  | { stringValue: string; value?: undefined };

/** A browser's rating: thumbs (`value: true`), a number, or a category (`stringValue`). */
export type SendFeedbackOptions = FeedbackValue & {
  /** Ironside API host, e.g. "https://ironside.example.com". */
  host: string;
  /** From the app's server: `client.feedbackToken({ traceId })`. */
  token: string;
  name: string;
  comment?: string;
  fetchImpl?: typeof fetch;
};

export interface FeedbackResult {
  /** The score id. The same token and name always give the same id, so a resend replaces the score. */
  id: string;
  batchId: string;
}

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256(key: string, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message)));
}

/** Signs `claims` with a credential's hex SHA-256. Exported for the fixed-vector test. */
export async function signFeedbackToken(signingKey: string, claims: FeedbackTokenClaims): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = base64url(await hmacSha256(signingKey, `${SIGNING_CONTEXT}${payload}`));
  return `${TOKEN_PREFIX}${payload}.${signature}`;
}

/** Signs a token for one trace with the client's `ironside_sc_` credential, offline. */
export async function createFeedbackToken(
  apiKey: string,
  options: FeedbackTokenOptions,
  nowMs: number = Date.now()
): Promise<string> {
  if (!CREDENTIAL_PATTERN.test(apiKey)) {
    throw new Error("feedback tokens are signed with an ironside_sc_ Ingest credential");
  }
  if (!options.traceId) throw new Error("feedbackToken requires a traceId");
  const ttl = options.expiresInSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > FEEDBACK_TOKEN_MAX_TTL_SECONDS) {
    throw new Error(`expiresInSeconds must be a whole number from 1 to ${FEEDBACK_TOKEN_MAX_TTL_SECONDS}`);
  }
  const jti = base64url(crypto.getRandomValues(new Uint8Array(16)));
  // Key order matches @ironside/shared's createFeedbackToken.
  const claims: FeedbackTokenClaims = {
    v: 1,
    kp: apiKey.slice(0, TOKEN_PREFIX.length + 4),
    tid: options.traceId,
    ...(options.observationId !== undefined && { oid: options.observationId }),
    exp: Math.floor(nowMs / 1000) + ttl,
    jti
  };
  return signFeedbackToken(await sha256Hex(apiKey), claims);
}

/**
 * Sends one end-user rating from a browser to `POST /api/v1/feedback`. Needs
 * no credential: the token names the trace and the project. Throws on any
 * answer but 202, such as 401 for an expired token or 429 over a limit.
 */
export async function sendFeedback(options: SendFeedbackOptions): Promise<FeedbackResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const host = options.host.replace(/\/$/, "");
  const res = await fetchImpl(`${host}/api/v1/feedback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: options.token,
      name: options.name,
      ...(options.value !== undefined ? { value: options.value } : { stringValue: options.stringValue }),
      ...(options.comment !== undefined && { comment: options.comment })
    })
  });
  if (res.status !== 202) {
    const text = await res.text().catch(() => "");
    throw new Error(`feedback failed: ${res.status}${text ? ` ${text}` : ""}`);
  }
  return (await res.json()) as FeedbackResult;
}
