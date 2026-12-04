# OTLP Trace Ingest v1

Status: implemented. Owner: `apps/api/src/routes/otlp.ts`, `apps/api/src/otlp-proto.ts`, `packages/shared/src/otlp.ts`, `packages/mappers/src/otlp.ts`.

## Purpose

Accept OpenTelemetry traces over OTLP/HTTP and map them, including the `gen_ai.*` semantic-convention attributes, into Ironside traces and observations. This is the canonical integration surface for third-party frameworks and services: they emit standard OpenTelemetry instead of depending on an Ironside client library. Node.js applications that want provider wrappers, manual lifecycle handles, client-reported cost, or scores use the `ironside` package. `spec/integration-contract-v1.md` sets the role of each ingest surface.

## Endpoint

`POST /v1/otel/traces`. The path is top level, not under `/api/v1`, like other platforms that expose OTLP separately from their native API. It is not the exporters' default `/v1/traces` path, so the endpoint must be configured. Clients configure the signal-specific traces endpoint (`spec/integration-contract-v1.md`).

- Authentication: a project machine credential with the `ingest` capability, as a bearer token (`spec/scoped-machine-credentials-v1.md`). Requests count against the project's shared write rate limit (`spec/rate-limiting-quotas-retention-v1.md`).
- Encodings: `Content-Type: application/x-protobuf`, which most exporters send by default, or `application/json`. Any other content type returns 415.
- Compression: `Content-Encoding: gzip` is accepted for both encodings; `identity` or no header means uncompressed. Any other value returns 415, including lists such as `gzip, identity`. A body declared gzip that is not valid gzip returns 400.
- Size: the wire body is limited to 10 MiB (`MAX_REQUEST_BODY_BYTES`, 413). A gzip body is limited to the same 10 MiB after decompression (`gunzipSync` `maxOutputLength`, 413), because gzip reaches about 1000:1 on repetitive input and a small compressed body could otherwise expand to hundreds of megabytes in one allocation.
- Validation: the decoded body must match `otlpExportTraceServiceRequestSchema`. A failure returns 400 with `{ error, issues }` holding the Zod issues, or with an error message when the protobuf does not decode. Per the OTLP spec, 400 is not retryable. Attribute values may nest at most 32 levels (`MAX_ATTRIBUTE_VALUE_DEPTH`); deeper values are rejected so recursive validation cannot overflow the stack. `startTimeUnixNano` and `endTimeUnixNano` must be unsigned integer nanoseconds as decimal text (at most 20 digits), since the worker converts them to dates.
- Success: 200 in the request's encoding. A protobuf request gets a serialized empty `ExportTraceServiceResponse` (zero bytes, `application/x-protobuf`); a JSON request gets `{}`. `partial_success` is never set: an export is accepted whole or rejected with 400. A failure in the worker surfaces later as a dead letter (`spec/dead-letters-v1.md`).
- Error bodies are JSON whatever the request encoding. This deviates from the OTLP spec, which prefers a `google.rpc.Status` in the request's encoding; exporters only log error bodies, so a readable JSON error serves them better.

## Protobuf decoding

`apps/api/src/otlp-proto.ts` decodes a binary body with protobufjs against `.proto` files vendored in `apps/api/proto/` (opentelemetry-proto v1.10.0, Apache-2.0). The result has the same shape as a JSON body: camelCase keys, int64 values as decimal strings, `traceId`/`spanId`/`parentSpanId` as hex, and other bytes as base64. Validation, the stored event, and the worker mapper are one shared path after decoding, so the same export sent as protobuf and as JSON stores an identical event body.

Proto3 omits zero-valued fields, so a protobuf span whose `start_time_unix_nano` is unset or 0 decodes without `startTimeUnixNano` and is rejected with 400, because the schema requires that field. A JSON body that sends `"0"` explicitly is accepted. The asymmetry is intentional: a compliant exporter always sets a start time (the proto comment calls it semantically required), and decoding with defaults filled in would also materialize empty arrays and zero enums throughout the message.

## Wire format

- Field names are camelCase, per the protobuf JSON mapping: `resourceSpans`, `scopeSpans`, `startTimeUnixNano`.
- `traceId`, `spanId` and `parentSpanId` are hex strings, not base64; OTLP overrides the protobuf JSON default for these fields.
- `startTimeUnixNano` and `endTimeUnixNano` are int64 nanoseconds as decimal strings, because JSON numbers cannot hold nanosecond precision. `unixNanoToIso` converts them to ISO-8601 milliseconds with `BigInt` floor division, not float arithmetic.
- An attribute value is exactly one of `stringValue`, `intValue` (a string or number), `doubleValue`, `boolValue`, `bytesValue` (standard base64), `arrayValue`, or `kvlistValue`.

## Storage

One request becomes one ingest event of type `otlp-export` with `source: "otlp"` and goes through the same envelope, raw storage, and queue as native ingest (`spec/trace-envelope-v1.md`): the API writes the raw batch and its pending intent to object storage and enqueues it before answering 200. The event is not split per span at the API; one export can hold spans from many traces, and the worker's mapper expands it into trace and observation rows.

The event `body` is the export as parsed by `otlpExportTraceServiceRequestSchema`. It keeps resource attributes, scope name, and each span's ids, name, kind, times, attributes, status and events. Fields the schema does not declare, such as span links, `traceState`, `flags`, dropped-attribute counts, `schemaUrl`, and scope version, are not stored.

## Mapping to the domain model

`mapOtlpTraceRequest` (`packages/mappers/src/otlp.ts`) maps each span:

- Every span becomes an `Observation`: `id` is the `spanId`, `parentObservationId` the `parentSpanId`, plus `traceId`, `name`, `startTime`, `endTime`, and `statusMessage` from `status.message`. `status.code` 2 (`STATUS_CODE_ERROR`) sets `level: "error"`; any other status sets `level: "default"`.
- A span with no `parentSpanId` is the trace root and also produces the `Trace`: `id` is the `traceId`, `timestamp` the root's start time, `name` the root span's name, and `metadata` the resource attributes. The root stays an observation as well, so nothing on it is discarded. An export that carries only child spans writes observations only; the trace row comes with the export that carries the root.
- The trace's `sessionId`, `userId` and `release` come from the root span and its resource. Empty strings are ignored. The attributes also stay in metadata.

  | Source | Trace field |
  | --- | --- |
  | Root span `gen_ai.conversation.id`, else root span `session.id`, else the same two keys on the resource | `sessionId` |
  | Root span `user.id`, else resource `user.id` | `userId` |
  | Resource `service.version` | `release` |

  `tags` stays empty: OpenTelemetry has no common attribute for tags yet. `version` stays unset.
- The root's resource attribute `deployment.environment.name` sets the trace environment; the deprecated `deployment.environment` is read only when the current attribute is absent. Both pass through the environment canonicalizer (`spec/environments-v1.md`), and an invalid current value leaves the environment unset instead of falling back to the legacy attribute.
- A span is `type: "generation"` when it has a `gen_ai.operation.name` attribute or a resolved model, and `type: "span"` otherwise. Tool and agent steps are the exception (see Agent and tool attributes): a span whose `gen_ai.operation.name` is `execute_tool` is always `type: "span"`, and one whose operation is `invoke_agent` or `create_agent` is `type: "span"` unless it has a resolved model.
- Span `kind` and span events are validated and stored but not mapped to domain fields.

Typed `gen_ai.*` mappings. The upstream conventions are still Development stability (`gen_ai.system` has already been renamed to `gen_ai.provider.name`), so the mapper reads both names where a rename happened:

| Attribute | Domain field |
| --- | --- |
| `gen_ai.request.model`, else `gen_ai.response.model` | `model` |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | `usageDetails.input_tokens`, `usageDetails.output_tokens` (`spec/usage-keys-v1.md`); a double is rounded, and a negative or non-finite value is dropped |
| `gen_ai.usage.cache_read.input_tokens` | `usageDetails.cache_read_input_tokens`, with the same token rules |
| `gen_ai.usage.cache_creation.input_tokens`, else `gen_ai.usage.cache_write.input_tokens` (the pending rename upstream) | `usageDetails.cache_creation_input_tokens`, with the same token rules |
| `gen_ai.usage.cost` (a number, US dollars) | `costDetails.total`, exactly as sent (see Cost and scores) |
| `gen_ai.request.temperature`, `.max_tokens`, `.top_p`, `.top_k`, `.frequency_penalty`, `.presence_penalty`, `.seed` | `modelParameters`, keyed without the `gen_ai.request.` prefix; numeric values only |
| `gen_ai.provider.name`, else legacy `gen_ai.system` | `metadata["gen_ai.provider.name"]` |
| `gen_ai.input.messages`, `gen_ai.output.messages` | `input`, `output` (see Message projection) |

`gen_ai.request.stop_sequences` is a string array while `modelParameters` values are scalars, so it is kept only in metadata.

Every span attribute, typed or not, is also copied into the observation's `metadata`: scalar values as their string form, and array, key-value list and bytes values as the JSON of the OTLP value. An unrecognized or future `gen_ai.*` attribute is therefore kept, only not typed.

### Agent and tool attributes

These follow `open-telemetry/semantic-conventions-genai` v0.1.0 (released 21 November 2026, every attribute still Development stability). The observation model has no field that fits any of them, and its type has no tool or agent value, so each stays in the observation's `metadata` under its own name:

| Attribute | Type upstream | Where it goes |
| --- | --- | --- |
| `gen_ai.tool.name` | string | `metadata["gen_ai.tool.name"]`, as sent |
| `gen_ai.tool.call.id` | string | `metadata["gen_ai.tool.call.id"]`, as sent |
| `gen_ai.agent.name` | string | `metadata["gen_ai.agent.name"]`, as sent |
| `gen_ai.response.id` | string | `metadata["gen_ai.response.id"]`, as sent |
| `gen_ai.response.finish_reasons` | string array | `metadata["gen_ai.response.finish_reasons"]` as a JSON array of strings, such as `["stop","length"]` |

A tool step is recognisable by its `gen_ai.operation.name`, `execute_tool`, which upstream requires on tool spans along with `gen_ai.tool.name`. Such a span is never a model call, so it is `type: "span"` even when it carries a model. An agent span (`invoke_agent` or `create_agent`) is `type: "span"` too, unless it has a resolved model: an agent span that reports its model stays a `generation`, with that model. Any other operation name, `invoke_workflow` included, keeps the rule above. Only a `stringValue` operation name is compared; any other type keeps the rule above.

A wrong type is handled as for every attribute the mapper reads: it is not read, and the attribute stays in metadata in the generic form below. A number or boolean where a string belongs is stored as its string form, so `{ intValue: "5" }` becomes `"5"`. A `gen_ai.response.finish_reasons` that is not an `arrayValue` holding only `stringValue` items, such as a single `stringValue` or an array with a number in it, keeps the generic form: a string as sent, an array as the JSON of the OTLP value. An empty `arrayValue` becomes `[]`.

A span with none of these attributes, and an operation other than `execute_tool`, `invoke_agent` or `create_agent`, maps exactly as before they were read.

### Message projection

`gen_ai.input.messages` and `gen_ai.output.messages` set `input` and `output` when they hold the standard OpenTelemetry message arrays: every message has a string `role` and a `parts` array whose items each have a string `type`, and every output message also has a string `finish_reason`. Both encodings allowed upstream are accepted: a structured `arrayValue`/`kvlistValue`, or a JSON string for exporters without structured attributes. Integers outside JavaScript's safe range are kept as their exact decimal string.

This is a bounded query projection, not a rewrite of the stored evidence. Each attribute is limited to 128 KiB of content, 10,000 decoded nodes, 200 messages, and 200 parts across its messages. One export can project at most 512 KiB and 50,000 decoded nodes across all spans and both directions. Content that is nonstandard, malformed, or over a limit leaves the field unset; the original attribute remains in metadata and the stored export body remains authoritative.

## Cost and scores

OpenTelemetry has no standard cost attribute (the `open-telemetry/semantic-conventions-genai` registry defines none) and no score concept.

- Client cost: `gen_ai.usage.cost` is read as the span's cost in US dollars. It is not in the registry, but it is the de facto attribute: Langfuse, Opik, Laminar and Datadog read it. An `intValue` or `doubleValue` that is finite and not negative becomes `costDetails: { total: <value> }`, unrounded. The worker then keeps it and derives nothing for that observation. A negative, non-finite or non-numeric value (a `stringValue`, for example) is dropped, and the derived cost applies. The attribute also stays in metadata.
- Derived cost: for every other observation with usage and a model, the worker derives cost from the price table (`spec/cost-pricing-v1.md`), including the cache token series.
- Other custom cost attributes, such as `llm.usage.total_cost`, are kept in metadata but not promoted into `costDetails`.
- Scores: OTLP has no way to send them. Scores are recorded through native JSON ingest (`score-upsert`) or the SDK's `score()` methods.

## Verified

`apps/api/test/otlp.test.ts` covers authentication, 415 for other content types, 400 for malformed payloads, and a JSON export stored raw, queued, and mapped the way the worker maps it. `apps/api/test/otlp-protobuf.test.ts` covers the protobuf response, identical stored events for the protobuf and JSON encodings of one export, gzip for both encodings, 400 for a body declared gzip that is not, 413 for a 64 MiB gzip bomb, 400 for a protobuf span without a start time, 415 for other content encodings, 400 for undecodable protobuf, and the real `@opentelemetry/exporter-trace-otlp-proto` exporter sending through a local HTTP server into the mapper. `packages/mappers/test/otlp.test.ts` covers root promotion, session, user and release mapping, model, usage (cache tokens included), client cost, provider and sampling-parameter mapping, environment precedence, message projection and its limits, error status, metadata passthrough, and timestamp conversion. Its "agent and tool attributes" tests map a chat span with a response id and finish reasons, an `execute_tool` span with a tool name and call id, `invoke_agent` and `create_agent` spans with and without a model, wrong-typed values, and spans without these attributes, exactly as before. `apps/worker/test/cost-enrichment.test.ts` sends an OTLP export through the real ingest processor. It checks the trace's session, user and release, the derived cost of cache tokens, a sent `gen_ai.usage.cost` kept as sent, and the derived cost when the sent value is negative, a string, or a custom attribute.

## History

- M3-01 and M3-02 added the endpoint with OTLP/HTTP JSON.
- M9-06 added protobuf decoding. The decompressed-size cap on gzip bodies came from a review finding on PR #38.
- The M4-05 direct-ingest audit added the `gen_ai.request.*` to `modelParameters` mapping (`spec/direct-ingest-primacy-v1.md`). OTLP observations gained cost later, when the worker began deriving it (`spec/cost-pricing-v1.md`).
- Issue #45 made OTLP the canonical integration surface for third-party frameworks and services.
- Through 0.3.0 the API also filled each event's idempotency key with a hash of the body, which was identical for the protobuf and JSON encodings of an export. The key is now the event id (`spec/trace-envelope-v1.md`).
- Issue luka-zivkovic/ironside#31 mapped `gen_ai.conversation.id` or `session.id` to `sessionId`, `user.id` to `userId`, `service.version` to `release`, and the cache token attributes to their canonical usage keys. It also made `gen_ai.usage.cost` the observation's cost as sent. Before, every custom cost attribute stayed in metadata only. The change was for Overshift, which sends each agent run as an OTLP trace and knows each run's cost, even for models the price table does not list.
- IRO-7 read the agent and tool attributes of semantic-conventions-genai v0.1.0. Tool spans, and agent spans without a model, became `type: "span"`; before, every span with `gen_ai.operation.name` was a `generation`. `gen_ai.response.finish_reasons` became a plain JSON array of strings in metadata; before, it held the JSON of the OTLP `arrayValue`.
