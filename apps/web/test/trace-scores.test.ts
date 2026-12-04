import type { TraceScore } from "@ironside/shared/browser";
import { describe, expect, it } from "vitest";
import { formatScoreValue, observationNames, scoreSourceLabel } from "../src/lib/trace-scores.js";

function score(overrides: Partial<TraceScore>): TraceScore {
  return {
    id: "score",
    observationId: null,
    name: "quality",
    dataType: "numeric",
    value: 1,
    stringValue: null,
    source: "api",
    importSource: null,
    evaluatorProvider: null,
    origin: "native",
    comment: null,
    timestamp: "2026-08-25T00:00:00.000Z",
    ...overrides
  };
}

describe("scoreSourceLabel", () => {
  it("labels each origin", () => {
    expect(scoreSourceLabel(score({ origin: "native" }))).toBe("Native");
    expect(scoreSourceLabel(score({ origin: "manual", source: "annotation" }))).toBe("Manual");
    expect(scoreSourceLabel(score({ origin: "import", importSource: "langfuse" }))).toBe("Import · LangFuse");
    expect(scoreSourceLabel(score({ origin: "import", importSource: "langsmith" }))).toBe("Import · LangSmith");
    expect(scoreSourceLabel(score({ origin: "evaluator", evaluatorProvider: "rubrist" }))).toBe("Rubrist");
    expect(scoreSourceLabel(score({ origin: "evaluator", evaluatorProvider: "acme" }))).toBe("Evaluator · acme");
  });
});

describe("formatScoreValue", () => {
  it("shows numbers, string values and missing values", () => {
    expect(formatScoreValue(score({ value: 3 }))).toBe("3");
    expect(formatScoreValue(score({ value: 0.123456 }))).toBe("0.1235");
    expect(formatScoreValue(score({ value: null, stringValue: "good", dataType: "categorical" }))).toBe("good");
    expect(formatScoreValue(score({ value: 1, stringValue: "True", dataType: "boolean" }))).toBe("True");
    expect(formatScoreValue(score({ value: null }))).toBe("—");
  });
});

describe("observationNames", () => {
  it("maps every nested observation id to its name", () => {
    const leaf = { id: "leaf", name: null, children: [] };
    const root = { id: "root", name: "root-span", children: [leaf] };
    const names = observationNames([root] as never);
    expect([...names.entries()].sort()).toEqual([
      ["leaf", null],
      ["root", "root-span"]
    ]);
  });
});
