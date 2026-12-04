import type { ObservationNode, TraceScore } from "@ironside/shared/browser";

const IMPORT_LABELS: Record<string, string> = { langfuse: "LangFuse", langsmith: "LangSmith" };
const EVALUATOR_LABELS: Record<string, string> = { rubrist: "Rubrist" };

/** Human label for where a score came from: Native, Manual, Import · LangFuse, Rubrist, … */
export function scoreSourceLabel(score: TraceScore): string {
  switch (score.origin) {
    case "import": {
      const provider = score.importSource ?? "";
      return `Import · ${IMPORT_LABELS[provider] ?? provider}`;
    }
    case "evaluator": {
      const provider = score.evaluatorProvider ?? "";
      return EVALUATOR_LABELS[provider.toLowerCase()] ?? `Evaluator · ${provider}`;
    }
    case "manual":
      return "Manual";
    case "native":
      return "Native";
  }
}

/** A categorical or boolean score's value is its string; a numeric one's is its number. */
export function formatScoreValue(score: TraceScore): string {
  if (score.stringValue !== null) return score.stringValue;
  if (score.value === null) return "—";
  return Number.isInteger(score.value) ? String(score.value) : String(Number(score.value.toFixed(4)));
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
