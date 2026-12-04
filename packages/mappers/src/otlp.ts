import type { Observation, Trace } from "@ironside/shared";
import { Buffer } from "node:buffer";
import {
  attributeValueToString,
  flattenOtlpSpans,
  getAttributeNumber,
  getAttributeString,
  normalizeEnvironment,
  unixNanoToIso,
  type OtlpExportTraceServiceRequest
} from "@ironside/shared";

// Maps OTLP spans -> Ironside's domain model. A span with no parentSpanId
// is the trace root; its traceId becomes the Trace id. All spans (root
// included) also become Observations, so the root span's own
// name/timing/attributes are preserved rather than discarded once "promoted"
// to a trace. gen_ai.* attributes (still Development-stability upstream;
// gen_ai.system was renamed to gen_ai.provider.name mid-2026) populate
// model/usage/cost when present; every other attribute is preserved in
// metadata as a string so nothing is silently dropped — the core
// "data flexibility" promise for a spec still in flux.

const GEN_AI_OPERATION_NAME = "gen_ai.operation.name";
const GEN_AI_REQUEST_MODEL = "gen_ai.request.model";
const GEN_AI_RESPONSE_MODEL = "gen_ai.response.model";
const GEN_AI_USAGE_INPUT_TOKENS = "gen_ai.usage.input_tokens";
const GEN_AI_USAGE_OUTPUT_TOKENS = "gen_ai.usage.output_tokens";
const GEN_AI_INPUT_MESSAGES = "gen_ai.input.messages";
const GEN_AI_OUTPUT_MESSAGES = "gen_ai.output.messages";
/** gen_ai.provider.name (current) supersedes gen_ai.system (legacy, pre-rename). */
const GEN_AI_PROVIDER_NAME = "gen_ai.provider.name";
const GEN_AI_SYSTEM_LEGACY = "gen_ai.system";
/** Token counts that cost derivation prices (spec/cost-pricing-v1.md). */
const GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS = "gen_ai.usage.cache_read.input_tokens";
const GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS = "gen_ai.usage.cache_creation.input_tokens";
/** The name upstream is moving cache_creation to. The current name wins when both are sent. */
const GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS = "gen_ai.usage.cache_write.input_tokens";
/**
 * Not in the semconv registry, but read by Langfuse, Opik, Laminar and
 * Datadog: a span's cost in US dollars. It is the only cost attribute
 * promoted into costDetails; any other custom cost attribute stays in
 * metadata only.
 */
const GEN_AI_USAGE_COST = "gen_ai.usage.cost";
/** gen_ai.conversation.id (semconv) is preferred over the generic session.id. */
const GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";
const SESSION_ID = "session.id";
const USER_ID = "user.id";
const SERVICE_VERSION = "service.version";
const DEPLOYMENT_ENVIRONMENT_NAME = "deployment.environment.name";
const DEPLOYMENT_ENVIRONMENT_LEGACY = "deployment.environment";

// Agent and tool attributes, per open-telemetry/semantic-conventions-genai
// v0.1.0. No Observation field fits gen_ai.tool.name, gen_ai.tool.call.id,
// gen_ai.agent.name or gen_ai.response.id, so they stay in metadata under
// their own names, through attributesToMetadata. gen_ai.response.finish_reasons
// is a string array; it is stored as a plain JSON array of strings.
const GEN_AI_RESPONSE_FINISH_REASONS = "gen_ai.response.finish_reasons";
/** A tool execution is never a model call, whatever else the span carries. */
const GEN_AI_OPERATION_EXECUTE_TOOL = "execute_tool";
/** Agent operations are a model call only when the span names a model. */
const GEN_AI_AGENT_OPERATIONS: ReadonlySet<string> = new Set(["invoke_agent", "create_agent"]);

// Request sampling parameters — verified against the live semconv registry
// (open-telemetry/semantic-conventions-genai, model/gen-ai/registry.yaml).
// All still Development-stability, same caveat as the usage/model
// attributes above. gen_ai.request.stop_sequences (a string array) isn't
// included here since modelParameters values are scalar-only — it still
// survives, un-dropped, via attributesToMetadata's generic JSON fallback.
const GEN_AI_REQUEST_MODEL_PARAMETERS = [
  "gen_ai.request.temperature",
  "gen_ai.request.max_tokens",
  "gen_ai.request.top_p",
  "gen_ai.request.top_k",
  "gen_ai.request.frequency_penalty",
  "gen_ai.request.presence_penalty",
  "gen_ai.request.seed"
] as const;

export interface MappedOtlpRows {
  traces: Trace[];
  observations: Observation[];
}

/**
 * A token count as the usage column stores it (an unsigned integer). A double,
 * negative or non-finite attribute value would otherwise fail the insert of
 * every row in the batch, whatever its source; it is rounded, or dropped.
 */
function tokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

/**
 * A client-sent cost in US dollars, kept exactly as sent. A negative or
 * non-finite value is dropped, so the worker derives cost instead.
 */
function costAmount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The first non-empty string value among the keys, tried in order on each attribute list in turn. */
function firstString(
  attributeLists: { key: string; value?: unknown }[][],
  keys: readonly string[]
): string | undefined {
  for (const attributes of attributeLists) {
    for (const key of keys) {
      const value = getAttributeString(attributes, key);
      if (value) return value;
    }
  }
  return undefined;
}

export function mapOtlpTraceRequest(
  projectId: string,
  request: OtlpExportTraceServiceRequest
): MappedOtlpRows {
  const flattened = flattenOtlpSpans(request);
  const traces = new Map<string, Trace>();
  const observations: Observation[] = [];
  const messageProjectionBudget: ProjectionBudget = {
    remainingNodes: MAX_EXPORT_MESSAGE_PROJECTION_NODES,
    remainingBytes: MAX_EXPORT_MESSAGE_PROJECTION_BYTES
  };

  for (const { span, resourceAttributes } of flattened) {
    const attrs = span.attributes ?? [];
    const startTime = unixNanoToIso(span.startTimeUnixNano);
    const endTime = span.endTimeUnixNano ? unixNanoToIso(span.endTimeUnixNano) : undefined;
    const metadata = attributesToMetadata(attrs);

    const isRoot = !span.parentSpanId;
    if (isRoot && !traces.has(span.traceId)) {
      const currentEnvironment = getAttributeString(
        resourceAttributes,
        DEPLOYMENT_ENVIRONMENT_NAME
      );
      const rawEnvironment =
        currentEnvironment !== undefined
          ? currentEnvironment
          : getAttributeString(resourceAttributes, DEPLOYMENT_ENVIRONMENT_LEGACY);
      const environment = normalizeEnvironment(rawEnvironment);
      const sessionId = firstString([attrs, resourceAttributes], [GEN_AI_CONVERSATION_ID, SESSION_ID]);
      const userId = firstString([attrs, resourceAttributes], [USER_ID]);
      const release = firstString([resourceAttributes], [SERVICE_VERSION]);
      traces.set(span.traceId, {
        id: span.traceId,
        projectId,
        timestamp: startTime,
        name: span.name,
        tags: [],
        metadata: attributesToMetadata(resourceAttributes),
        ...(environment !== null && { environment }),
        ...(sessionId !== undefined && { sessionId }),
        ...(userId !== undefined && { userId }),
        ...(release !== undefined && { release })
      });
    }

    const model = getAttributeString(attrs, GEN_AI_REQUEST_MODEL) ??
      getAttributeString(attrs, GEN_AI_RESPONSE_MODEL);
    const provider = getAttributeString(attrs, GEN_AI_PROVIDER_NAME) ??
      getAttributeString(attrs, GEN_AI_SYSTEM_LEGACY);
    const inputTokens = tokenCount(getAttributeNumber(attrs, GEN_AI_USAGE_INPUT_TOKENS));
    const outputTokens = tokenCount(getAttributeNumber(attrs, GEN_AI_USAGE_OUTPUT_TOKENS));
    const cacheReadTokens = tokenCount(getAttributeNumber(attrs, GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS));
    const cacheCreationTokens =
      tokenCount(getAttributeNumber(attrs, GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS)) ??
      tokenCount(getAttributeNumber(attrs, GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS));
    const cost = costAmount(getAttributeNumber(attrs, GEN_AI_USAGE_COST));
    const input = extractGenAiMessages(attrs, GEN_AI_INPUT_MESSAGES, "input", messageProjectionBudget);
    const output = extractGenAiMessages(attrs, GEN_AI_OUTPUT_MESSAGES, "output", messageProjectionBudget);
    const modelParameters = extractModelParameters(attrs);
    const operation = getAttributeString(attrs, GEN_AI_OPERATION_NAME);
    const isToolOrAgentStep =
      operation === GEN_AI_OPERATION_EXECUTE_TOOL ||
      (operation !== undefined && GEN_AI_AGENT_OPERATIONS.has(operation) && model === undefined);
    const isGeneration =
      !isToolOrAgentStep && (attrs.some((a) => a.key === GEN_AI_OPERATION_NAME) || model !== undefined);
    const finishReasons = stringArrayAttribute(attrs, GEN_AI_RESPONSE_FINISH_REASONS);

    // Normalize under the current attribute name so callers can always look
    // up "gen_ai.provider.name" regardless of which spec revision the
    // client's instrumentation emits; the raw legacy key (if present) is
    // still preserved as-is via attributesToMetadata below.
    if (provider) metadata["gen_ai.provider.name"] = provider;
    // Any other shape keeps attributesToMetadata's generic form.
    if (finishReasons) metadata[GEN_AI_RESPONSE_FINISH_REASONS] = JSON.stringify(finishReasons);

    const observation: Observation = {
      id: span.spanId,
      traceId: span.traceId,
      projectId,
      type: isGeneration ? "generation" : "span",
      name: span.name,
      startTime,
      level: span.status?.code === 2 /* STATUS_CODE_ERROR */ ? "error" : "default",
      metadata
    };
    if (span.parentSpanId) observation.parentObservationId = span.parentSpanId;
    if (endTime) observation.endTime = endTime;
    if (model) observation.model = model;
    if (modelParameters) observation.modelParameters = modelParameters;
    if (span.status?.message) observation.statusMessage = span.status.message;
    if (input !== undefined) observation.input = input;
    if (output !== undefined) observation.output = output;
    const usageDetails: Record<string, number> = {
      ...(inputTokens !== undefined && { input_tokens: inputTokens }),
      ...(outputTokens !== undefined && { output_tokens: outputTokens }),
      ...(cacheReadTokens !== undefined && { cache_read_input_tokens: cacheReadTokens }),
      ...(cacheCreationTokens !== undefined && { cache_creation_input_tokens: cacheCreationTokens })
    };
    if (Object.keys(usageDetails).length > 0) observation.usageDetails = usageDetails;
    // A client cost is the observation's cost as sent; the worker only
    // derives cost for observations without one.
    if (cost !== undefined) observation.costDetails = { total: cost };
    observations.push(observation);
  }

  return { traces: [...traces.values()], observations };
}

const INVALID_ANY_VALUE = Symbol("invalid OTLP AnyValue");
const MAX_MESSAGE_PROJECTION_BYTES = 128 * 1024;
const MAX_MESSAGE_PROJECTION_NODES = 10_000;
const MAX_EXPORT_MESSAGE_PROJECTION_BYTES = 512 * 1024;
const MAX_EXPORT_MESSAGE_PROJECTION_NODES = 50_000;
const MAX_MESSAGE_COUNT = 200;
const MAX_MESSAGE_PARTS = 200;

interface ProjectionBudget {
  remainingNodes: number;
  remainingBytes: number;
}

/**
 * Message content is standardized as an OTLP `any` attribute. On spans it
 * may arrive either as structured AnyValue data or as a JSON string. This is
 * a projection into the query model only: attributesToMetadata still keeps
 * the source attribute intact for inspection and the raw envelope remains
 * the storage authority.
 */
function extractGenAiMessages(
  attributes: { key: string; value?: unknown }[],
  key: string,
  kind: "input" | "output",
  exportBudget: ProjectionBudget
): unknown[] | undefined {
  const value = attributes.find((attribute) => attribute.key === key)?.value;
  if (!isRecord(value) || exportBudget.remainingNodes <= 0 || exportBudget.remainingBytes <= 0) return undefined;

  let decoded: unknown;
  if (typeof value.stringValue === "string") {
    const encodedBytes = Buffer.byteLength(value.stringValue, "utf8");
    if (
      encodedBytes > MAX_MESSAGE_PROJECTION_BYTES ||
      !consumeByteCount([exportBudget], encodedBytes)
    ) return undefined;
    try {
      decoded = parseJsonPreservingUnsafeNumbers(value.stringValue, exportBudget);
    } catch {
      return undefined;
    }
  } else {
    const attributeBudget: ProjectionBudget = {
      remainingNodes: MAX_MESSAGE_PROJECTION_NODES,
      remainingBytes: MAX_MESSAGE_PROJECTION_BYTES
    };
    decoded = unwrapAnyValue(value, [attributeBudget, exportBudget]);
    if (decoded === INVALID_ANY_VALUE) return undefined;
  }

  return isStandardMessageArray(decoded, kind) ? decoded : undefined;
}

function unwrapAnyValue(value: unknown, budgets: ProjectionBudget[]): unknown | typeof INVALID_ANY_VALUE {
  if (!isRecord(value) || !consumeNode(budgets)) return INVALID_ANY_VALUE;
  if (typeof value.stringValue === "string") {
    return consumeBytes(budgets, value.stringValue) ? value.stringValue : INVALID_ANY_VALUE;
  }
  if (typeof value.boolValue === "boolean") return value.boolValue;
  if (typeof value.doubleValue === "number") return value.doubleValue;
  if (typeof value.bytesValue === "string") {
    return consumeBytes(budgets, value.bytesValue) ? value.bytesValue : INVALID_ANY_VALUE;
  }
  if (typeof value.intValue === "string" || typeof value.intValue === "number") {
    if (typeof value.intValue === "string" && !consumeBytes(budgets, value.intValue)) return INVALID_ANY_VALUE;
    return normalizeOtlpInteger(value.intValue);
  }

  if (isRecord(value.arrayValue)) {
    const values = value.arrayValue.values;
    if (values === undefined) return [];
    if (!Array.isArray(values)) return INVALID_ANY_VALUE;
    const decoded: unknown[] = [];
    for (const item of values) {
      const unwrapped = unwrapAnyValue(item, budgets);
      if (unwrapped === INVALID_ANY_VALUE) return INVALID_ANY_VALUE;
      decoded.push(unwrapped);
    }
    return decoded;
  }

  if (isRecord(value.kvlistValue)) {
    const values = value.kvlistValue.values;
    if (values === undefined) return {};
    if (!Array.isArray(values)) return INVALID_ANY_VALUE;

    const entries: Array<[string, unknown]> = [];
    const keys = new Set<string>();
    for (const entry of values) {
      if (
        !isRecord(entry) ||
        typeof entry.key !== "string" ||
        keys.has(entry.key) ||
        !consumeBytes(budgets, entry.key)
      ) return INVALID_ANY_VALUE;
      const decoded = unwrapAnyValue(entry.value, budgets);
      if (decoded === INVALID_ANY_VALUE) return INVALID_ANY_VALUE;
      keys.add(entry.key);
      entries.push([entry.key, decoded]);
    }
    return Object.fromEntries(entries);
  }

  return INVALID_ANY_VALUE;
}

function normalizeOtlpInteger(value: string | number): string | number {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : String(value);
  if (value.length > 64) return value;
  try {
    const integer = BigInt(value);
    return integer >= BigInt(Number.MIN_SAFE_INTEGER) && integer <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(integer)
      : value;
  } catch {
    return value;
  }
}

function parseJsonPreservingUnsafeNumbers(value: string, exportBudget: ProjectionBudget): unknown {
  const parseWithSource = JSON.parse as (
    text: string,
    reviver: (key: string, value: unknown, context: { source?: string }) => unknown
  ) => unknown;

  let nodes = 0;
  return parseWithSource(value, (_key, parsed, context) => {
    nodes += 1;
    if (
      nodes > MAX_MESSAGE_PROJECTION_NODES ||
      !consumeNode([exportBudget])
    ) throw new RangeError("GenAI message projection exceeds node budget");
    if (
      typeof parsed === "number" &&
      (!Number.isFinite(parsed) || (Number.isInteger(parsed) && !Number.isSafeInteger(parsed))) &&
      context.source
    ) {
      return context.source;
    }
    return parsed;
  });
}

function isStandardMessageArray(value: unknown, kind: "input" | "output"): value is unknown[] {
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_COUNT) return false;

  let partCount = 0;
  for (const message of value) {
    if (
      !isRecord(message) ||
      typeof message.role !== "string" ||
      !Array.isArray(message.parts) ||
      (kind === "output" && typeof message.finish_reason !== "string")
    ) return false;

    partCount += message.parts.length;
    if (partCount > MAX_MESSAGE_PARTS) return false;
    if (!message.parts.every((part) => isRecord(part) && typeof part.type === "string")) return false;
  }
  return true;
}

function consumeNode(budgets: ProjectionBudget[]): boolean {
  let withinBudget = true;
  for (const budget of budgets) {
    budget.remainingNodes -= 1;
    if (budget.remainingNodes < 0) withinBudget = false;
  }
  return withinBudget;
}

function consumeBytes(budgets: ProjectionBudget[], value: string): boolean {
  return consumeByteCount(budgets, Buffer.byteLength(value, "utf8"));
}

function consumeByteCount(budgets: ProjectionBudget[], bytes: number): boolean {
  let withinBudget = true;
  for (const budget of budgets) {
    budget.remainingBytes -= bytes;
    if (budget.remainingBytes < 0) withinBudget = false;
  }
  return withinBudget;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractModelParameters(
  attrs: { key: string; value?: unknown }[]
): Record<string, number> | undefined {
  const entries = GEN_AI_REQUEST_MODEL_PARAMETERS.map(
    (key) => [key.replace("gen_ai.request.", ""), getAttributeNumber(attrs, key)] as const
  ).filter((entry): entry is [string, number] => entry[1] !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** An attribute whose value is an arrayValue holding only stringValues, or undefined. */
function stringArrayAttribute(
  attributes: { key: string; value?: unknown }[],
  key: string
): string[] | undefined {
  const value = attributes.find((attribute) => attribute.key === key)?.value;
  if (!isRecord(value) || !isRecord(value.arrayValue)) return undefined;
  const values = value.arrayValue.values ?? [];
  if (!Array.isArray(values)) return undefined;
  const strings: string[] = [];
  for (const item of values) {
    if (!isRecord(item) || typeof item.stringValue !== "string") return undefined;
    strings.push(item.stringValue);
  }
  return strings;
}

function attributesToMetadata(
  attributes: { key: string; value?: unknown }[]
): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const attr of attributes) {
    metadata[attr.key] = attributeValueToString(attr.value);
  }
  return metadata;
}
