import type { TraceScore } from "@ironside/shared/browser";
import { describe, expect, it } from "vitest";
import { formatScoreValue, observationNames, scoreSourceLabel, splitFeedback } from "../src/lib/trace-scores.js";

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
    expect(scoreSourceLabel(score({ origin: "feedback", source: "feedback" }))).toBe("Feedback");
    expect(scoreSourceLabel(score({ origin: "import", importSource: "langfuse" }))).toBe("Import · LangFuse");
    expect(scoreSourceLabel(score({ origin: "import", importSource: "langsmith" }))).toBe("Import · LangSmith");
    expect(scoreSourceLabel(score({ origin: "evaluator", evaluatorProvider: "rubrist" }))).toBe("Rubrist");
    expect(scoreSourceLabel(score({ origin: "evaluator", evaluatorProvider: "acme" }))).toBe("Evaluator · acme");
  });

  it("labels a provider named like an Object.prototype key as text", () => {
    for (const provider of ["__proto__", "__PROTO__", "constructor", "toString", "hasOwnProperty"]) {
      expect(scoreSourceLabel(score({ origin: "evaluator", evaluatorProvider: provider }))).toBe(
        `Evaluator · ${provider}`
      );
      expect(scoreSourceLabel(score({ origin: "import", importSource: provider }))).toBe(`Import · ${provider}`);
    }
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

  it("keeps a numeric score's number when it also has a label", () => {
    expect(formatScoreValue(score({ value: 0.8, stringValue: "thumbs_up" }))).toBe("0.8 (thumbs_up)");
    expect(formatScoreValue(score({ value: 0, stringValue: "thumbs_down" }))).toBe("0 (thumbs_down)");
    expect(formatScoreValue(score({ value: null, stringValue: "thumbs_up" }))).toBe("thumbs_up");
  });

  it("never rounds a tiny non-zero value to 0", () => {
    expect(formatScoreValue(score({ value: 0.00004 }))).toBe("0.00004");
    expect(formatScoreValue(score({ value: -0.000123456 }))).toBe("-0.0001235");
    expect(formatScoreValue(score({ value: 0.8333333 }))).toBe("0.8333");
    expect(formatScoreValue(score({ value: 12.345678 }))).toBe("12.3457");
    expect(formatScoreValue(score({ value: 0 }))).toBe("0");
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

describe("splitFeedback", () => {
  it("separates end-user feedback from other scores and keeps their order", () => {
    const scores = [
      score({ id: "a", origin: "native" }),
      score({ id: "b", origin: "feedback", source: "feedback" }),
      score({ id: "c", origin: "evaluator", source: "eval", evaluatorProvider: "rubrist" }),
      score({ id: "d", origin: "feedback", source: "feedback" })
    ];
    const { feedback, other } = splitFeedback(scores);
    expect(feedback.map((s) => s.id)).toEqual(["b", "d"]);
    expect(other.map((s) => s.id)).toEqual(["a", "c"]);
  });
});
