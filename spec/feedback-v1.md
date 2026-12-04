# End-user feedback v1

Status: implemented. Owner: `apps/api/src/routes/feedback.ts`, `apps/api/src/lib/feedback-tokens.ts`, `apps/api/src/app.ts` (feedback CORS and mount), `packages/shared/src/feedback.ts`, `packages/shared/src/domain.ts` (`scoreSourceSchema`), `packages/shared/src/query.ts` (`scoreOrigin`), `packages/sdk/src/feedback.ts`, `packages/sdk/src/client.ts` (`feedbackToken`, `feedback`), `apps/web/src/lib/trace-scores.ts`, `apps/web/src/screens/trace.tsx` (feedback group).

## Purpose

An app's own users rate a trace (thumbs, a number or a category) and may comment on it. Each rating is stored as a score with `source: feedback`, next to the trace's other scores. A browser must never hold a machine credential, so a browser sends feedback with a short-lived token that the app's server signs for one trace.

## Two ways in

1. **Browser, with a feedback token.** The app's server calls the SDK's `feedbackToken({ traceId })` and hands the token to its page. The page posts the rating to `POST /api/v1/feedback`, with no `Authorization` header and no cookie.
2. **Server relay.** The app's server receives the rating itself and calls the SDK's `feedback({ traceId, ... })`. That sends a `score-upsert` with `source: feedback` through `POST /api/v1/ingest` with the server's Ingest credential, as `trace.score()` does. The browser limits below do not apply: the relay is trusted like any other ingest write and uses the ingest budget.

Any native ingest client may also write `source: feedback` directly. The source is a label, not an authorization, and the viewer shows such a score as Feedback too. LangFuse-compatible writes (`/api/public/ingestion`, `/api/public/scores`) store `source: api` as before (`spec/langfuse-fetch-v1.md`, `spec/langfuse-compat-v1.md`). LangFuse-compatible reads return feedback as `source: API`, LangFuse's own source for user feedback, so a LangFuse reader cannot tell a browser's feedback from a score the app's server wrote. Ironside's own reads and the viewer keep `feedback`.

## Feedback token

A feedback token is `ironside_fb_<payload>.<signature>`:

- `<payload>` is the base64url (no padding) of a UTF-8 JSON object, the claims:
  - `v`: `1`.
  - `kp`: the signing credential's prefix, `ironside_sc_` and its first 4 hex characters. It is the `token_prefix` already shown on the Connections page.
  - `tid`: the trace id. `oid`: an observation id, optional. Both 1 to 512 characters.
  - `exp`: expiry, in whole Unix seconds.
  - `jti`: a random id, 16 to 64 base64url characters. The SDK uses 16 random bytes.
- `<signature>` is the base64url (no padding) of HMAC-SHA256 over the ASCII string `ironside-feedback-v1.` followed by `<payload>`. The key is the UTF-8 bytes of the lowercase hex SHA-256 of the full `ironside_sc_` credential, which is exactly what `machine_credentials.token_hash` stores.

The SDK signs tokens offline: no request is made. The API checks a token in this order, and refuses it with `401 {"error":"invalid feedback token"}` at the first failure:

1. The token matches the format above, is at most 2048 characters, and its claims parse. Unknown claim keys are refused.
2. `exp` is in the future and at most 24 hours and 5 minutes from now. The SDK refuses to sign a token that lives longer than 24 hours; the 5 minutes allow for clock skew.
3. A credential with `token_prefix = kp` that is not revoked, not expired, and holds the `ingest` capability has a token hash whose HMAC matches the signature. At most 20 such candidates are checked, compared in constant time.
4. The matched credential has no pending revocation in Redis (`spec/scoped-machine-credentials-v1.md`).

So a token works only while the credential that signed it does: revoking or expiring the credential stops its tokens at once. Rotating means creating a new Ingest credential and revoking the old one. No new secret, capability or migration exists for feedback. Any credential with `ingest` may sign, because it can already write any score through ingest; feedback tokens grant a narrower right.

### Project and trace binding

The token names the trace, and the credential that signed it names the project. The request body carries neither, and its schema refuses unknown keys, so a browser cannot point feedback at another trace or project. A token signed by project B's credential writes only into project B, even when project A has a trace with the same id. A token whose `kp` names project A's credential but whose signature was made with another key matches no credential and is refused. Ironside does not check that the trace already exists: ingest is queued, so a user may rate a trace before the worker writes it, and trace ids are unique only within a project.

Anyone who can read `machine_credentials.token_hash` can sign feedback tokens for that credential's project. That reader still cannot ingest, read traces, or write other scores.

## Route

`POST /api/v1/feedback`, with a JSON body of at most 16 KB (otherwise `413`):

| Field | Rule |
| --- | --- |
| `token` | The feedback token. |
| `name` | 1 to 200 characters, such as `thumbs`, `rating` or `category`. |
| `value` | A finite number, or a boolean. |
| `stringValue` | 1 to 1000 characters, for a category. |
| `comment` | Optional, at most 4000 characters. |

Exactly one of `value` and `stringValue` is required. Any other key is refused. An invalid body is `400 {"error":"invalid feedback","issues":[...]}`.

The stored score is:

- `id`: `fb_` and the first 32 hex characters of the SHA-256 of `jti`, a NUL byte, and `name`. Resending the same name with the same token replaces the score, so a user who changes a thumbs up to a thumbs down leaves one score.
- `traceId` and `observationId` from the token.
- `dataType`: `numeric` for a number, `boolean` for a boolean (stored as `value` 1 or 0 with `stringValue` `true` or `false`), and `categorical` for `stringValue`.
- `source: feedback`, the `comment` if given, `metadata: {}`, and the receive time as `timestamp`. A resend on a later day replaces the earlier score too: the ingest worker deletes the stored row under the old day (`spec/trace-envelope-v1.md`, "Upsert semantics"). On a ClickHouse server whose timezone is not UTC, such a resend can leave both rows.

The API writes the score as a one-event native batch through `persistAndEnqueueIngestBatch`, like `/api/v1/ingest` (`spec/ingest-recovery-v1.md`), and returns `202 {"id":"fb_...","batchId":"..."}`.

### Limits

- **Per project**: the fixed-window rate limiter (`spec/rate-limiting-quotas-retention-v1.md`) with scope `feedback`. The limit is the project's `rate_limit_per_minute`, or the platform default, per minute, counted apart from ingest so that browsers cannot use up a project's ingest budget. Over it is `429` with `Retry-After`.
- **Per trace**: at most 20 distinct feedback score ids per trace in a 24-hour window, which starts with the trace's first browser feedback. A resend of an id already counted does not count again. Over it is `429 {"error":"feedback limit reached for this trace"}`. The counter is the Redis set `feedback:trace:<projectId>:<traceId>`. Each request runs one Lua script on the set: it adds its id only if the id is new and the set has fewer than 20, and sets the set's expiry if it has none (`EXPIRE NX`, which needs Redis 7, as every shipped Compose file runs). No other request sees a step of the script, and an id is never added and then removed. So ratings sent at the same moment, the same id sent several times included, fill exactly the free slots and never more, and the window always ends: a set left without an expiry gets one on the trace's next feedback, and an expiry once set is never pushed out.

Token checks come before both limits, so an invalid token never spends a project's budget.

### CORS

Only `/api/v1/feedback` has a public CORS policy: any origin, no credentials, methods `POST` and `OPTIONS`, header `Content-Type`, and a 600-second preflight cache. Cookies are never sent or read, so a public origin grants nothing beyond the token. Every other path keeps the owner policy (`spec/web-app-v1.md`). An owner cannot limit which origins may send feedback; the token is the only check.

### Routing exemption

`POST /api/v1/feedback` sits outside a project URL and outside machine authorization. Its project comes only from the signing credential, as a machine route's comes from its credential (`spec/project-session-routing-v1.md`).

## SDK

`packages/sdk` (`ironside`) has three parts. See its README.

- `client.feedbackToken({ traceId, observationId?, expiresInSeconds? })` resolves to a token. The default lifetime is 1 hour; more than 24 hours, or less than 1 second, throws. It throws when the client's `apiKey` is not an `ironside_sc_` credential. It uses Web Crypto, so it runs on Node 20+ and edge runtimes.
- `sendFeedback({ host, token, name, value | stringValue, comment?, fetchImpl? })` posts to `/api/v1/feedback` from a browser and resolves to `{ id, batchId }`. It throws an `Error` with the status on any other answer. It imports no Node modules.
- `client.feedback({ traceId, observationId?, name, value | stringValue, comment?, id?, metadata? })` is the relay. Like `score()`, it enqueues a `score-upsert` with `source: feedback`, and booleans are stored as described above.

`ScoreOptions.source` also accepts `feedback`.

## Viewer

`scoreOrigin` returns `feedback` for `source: feedback`, after the `import` rule. The viewer labels it "Feedback". The trace detail pane lists feedback in its own "Feedback" group, above the "Scores" group of all other scores, with the same value, comment, target and time format (`spec/web-app-v1.md`). A selected observation's pane does the same with its own scores. A group with nothing in it is not shown.

## Verified

- `packages/shared/test/feedback.test.ts`: token signing against a fixed vector, format, expiry, lifetime and claim checks, the request schema, the score id, and the score built from a request.
- `packages/sdk/test/feedback.test.ts`: the SDK's token matches the same fixed vector, lifetime and key checks, `sendFeedback`, and the relay's `score-upsert`.
- `apps/api/test/feedback-route.test.ts` (no services; fake Postgres, Redis, storage and queue): `202` and the stored batch, project binding, a forged signature, a revocation-pending credential, expired tokens, unknown body keys, the per-trace and per-project limits, ratings sent at the same moment (the window's expiry is set, exactly one of two takes the last slot, and one new id sent several times at once takes one slot and none on a full trace), a set without an expiry getting one, and CORS. Its fake Postgres does not run the signer query, and its fake Redis does not run the admission script.
- `apps/api/test/feedback.test.ts` (Postgres, Redis, MinIO): the same project binding and refusals against real credentials; that revocation stops tokens, also once the Redis revocation flag is gone; that an expired credential's tokens are refused; and, against real Redis, the per-trace window and last slot under ratings sent at the same moment, one new id sent several times at once, and that a window is never pushed out.
- `packages/shared/test/score-origin.test.ts`, `apps/web/test/trace-scores.test.ts` and `apps/web/test/trace-record-view.test.ts`: the `feedback` origin and the viewer's Feedback group.

## History

- IRO-10 added end-user feedback, the ROADMAP's planned "end-user feedback capture" follow-up.
