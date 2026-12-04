import { describe, expect, it } from "vitest";
import { scoreOrigin } from "../src/query.js";

describe("scoreOrigin", () => {
  it("marks any pulled score as an import, whatever its source", () => {
    expect(scoreOrigin({ source: "eval", importSource: "langfuse", metadata: {} })).toBe("import");
    expect(
      scoreOrigin({ source: "eval", importSource: "langsmith", metadata: { evaluatorProvider: "rubrist" } })
    ).toBe("import");
    expect(scoreOrigin({ source: "annotation", importSource: "langfuse", metadata: {} })).toBe("import");
  });

  it("marks evaluator writeback by the evaluatorProvider the evaluator route sets", () => {
    expect(scoreOrigin({ source: "eval", importSource: null, metadata: { evaluatorProvider: "rubrist" } })).toBe(
      "evaluator"
    );
    // An SDK eval score without evaluator metadata is native.
    expect(scoreOrigin({ source: "eval", importSource: null, metadata: {} })).toBe("native");
    expect(scoreOrigin({ source: "api", importSource: null, metadata: { evaluatorProvider: "rubrist" } })).toBe(
      "native"
    );
  });

  it("marks end-user feedback as feedback, after the import rule", () => {
    expect(scoreOrigin({ source: "feedback", importSource: null, metadata: {} })).toBe("feedback");
    expect(
      scoreOrigin({ source: "feedback", importSource: null, metadata: { evaluatorProvider: "rubrist" } })
    ).toBe("feedback");
    expect(scoreOrigin({ source: "feedback", importSource: "langsmith", metadata: {} })).toBe("import");
  });

  it("marks annotations as manual and everything else as native", () => {
    expect(scoreOrigin({ source: "annotation", importSource: null, metadata: {} })).toBe("manual");
    expect(scoreOrigin({ source: "api", importSource: null, metadata: {} })).toBe("native");
  });
});
