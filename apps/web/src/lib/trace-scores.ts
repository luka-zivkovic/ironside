import type { ObservationNode, TraceScore } from "@ironside/shared/browser";

// Maps, not object literals: the providers are caller-set strings, and a key
// such as `__proto__` or `constructor` must not reach Object.prototype.
const IMPORT_LABELS: ReadonlyMap<string, string> = new Map([
  ["langfuse", "LangFuse"],
  ["langsmith", "LangSmith"]
]);
const EVALUATOR_LABELS: ReadonlyMap<string, string> = new Map([["rubrist", "Rubrist"]]);

/** Human label for where a score came from: Native, Manual, Feedback, Import · LangFuse, Rubrist, … */
export function scoreSourceLabel(score: TraceScore): string {
  switch (score.origin) {
    case "import": {
      const provider = score.importSource ?? "";
      return `Import · ${IMPORT_LABELS.get(provider) ?? provider}`;
    }
    case "evaluator": {
      const provider = score.evaluatorProvider ?? "";
      return EVALUATOR_LABELS.get(provider.toLowerCase()) ?? `Evaluator · ${provider}`;
    }
    case "manual":
      return "Manual";
    case "feedback":
      return "Feedback";
    case "native":
      return "Native";
  }
}

/**
 * A numeric score shows its number, followed by its label when it has one
 * (LangSmith feedback keeps both); a categorical or boolean score shows its
 * string.
 */
export function formatScoreValue(score: TraceScore): string {
  if (score.dataType === "numeric" && score.value !== null) {
    const number = formatNumber(score.value);
    return score.stringValue ? `${number} (${score.stringValue})` : number;
  }
  if (score.stringValue !== null) return score.stringValue;
  if (score.value === null) return "—";
  return formatNumber(score.value);
}

/** Four decimals, or four significant digits below 1 so a tiny value never reads as 0. */
function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(Math.abs(value) < 1 ? value.toPrecision(4) : value.toFixed(4)));
}

/** End-user feedback, which the viewer lists apart, and every other score, each in its original order. */
export function splitFeedback(scores: readonly TraceScore[]): { feedback: TraceScore[]; other: TraceScore[] } {
  const feedback: TraceScore[] = [];
  const other: TraceScore[] = [];
  for (const score of scores) (score.origin === "feedback" ? feedback : other).push(score);
  return { feedback, other };
}

export function scoresForObservation(scores: readonly TraceScore[], observationId: string): TraceScore[] {
  return scores.filter((score) => score.observationId === observationId);
}

/** Observation id → name for every observation in the tree, to label observation-level scores. */
export function observationNames(nodes: readonly ObservationNode[]): Map<string, string | null> {
  const names = new Map<string, string | null>();
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    names.set(node.id, node.name);
    stack.push(...node.children);
  }
  return names;
}
