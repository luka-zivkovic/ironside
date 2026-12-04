import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { ObservationNode, Project, TraceDetailResponse, TraceScore } from "@ironside/shared/browser";
import { describe, expect, it } from "vitest";
import { ActiveProjectProvider } from "../src/lib/projects.js";
import { ObservationDetail, TraceRecordView } from "../src/screens/trace.js";

function observation(id: string, children: ObservationNode[] = []): ObservationNode {
  return {
    id,
    parentObservationId: null,
    type: "span",
    name: id,
    startTime: "2026-08-25T00:00:00.000Z",
    endTime: "2026-08-25T00:00:01.000Z",
    level: "DEFAULT",
    statusMessage: null,
    model: null,
    modelParameters: {},
    input: null,
    output: null,
    usageDetails: {},
    costDetails: {},
    completionStartTime: null,
    metadata: {},
    children
  };
}

const project: Project = {
  id: "project_test",
  organizationId: "org_test",
  name: "Test",
  createdAt: "2026-08-25T00:00:00.000Z",
  rateLimitPerMinute: null,
  retentionDays: null,
  traceQuietPeriodSeconds: null
};

function trace(): TraceDetailResponse {
  return {
    id: "trace_test",
    timestamp: "2026-08-25T00:00:00.000Z",
    name: "Trace",
    userId: null,
    sessionId: null,
    environment: null,
    release: null,
    version: null,
    tags: [],
    metadata: {},
    input: null,
    output: null,
    observations: [observation("parent", [observation("child")]), observation("sibling")],
    scores: []
  };
}

function score(overrides: Partial<TraceScore> & Pick<TraceScore, "id" | "name">): TraceScore {
  return {
    observationId: null,
    dataType: "numeric",
    value: 1,
    stringValue: null,
    source: "api",
    importSource: null,
    evaluatorProvider: null,
    origin: "native",
    comment: null,
    timestamp: "2026-08-25T00:00:02.000Z",
    ...overrides
  };
}

const scores: TraceScore[] = [
  score({ id: "score_trace", name: "helpfulness", value: 0.8333333 }),
  score({
    id: "score_child",
    name: "faithfulness",
    observationId: "child",
    value: 0.5,
    source: "eval",
    origin: "evaluator",
    evaluatorProvider: "rubrist",
    comment: "partial: cites one of two sources"
  }),
  score({
    id: "score_sibling",
    name: "tone",
    observationId: "sibling",
    dataType: "categorical",
    value: null,
    stringValue: "friendly",
    source: "annotation",
    origin: "manual"
  }),
  score({
    id: "score_gone",
    name: "imported-quality",
    observationId: "obs_not_in_tree",
    source: "eval",
    importSource: "langfuse",
    origin: "import"
  })
];

function render(rubristUrl?: string | null, record: TraceDetailResponse = trace()): string {
  return renderToStaticMarkup(
    createElement(MemoryRouter, null,
      createElement(ActiveProjectProvider, { project, projects: [project] },
        createElement(TraceRecordView, { trace: record, rubristUrl })
      )
    )
  );
}

describe("TraceRecordView", () => {
  it("renders a labelled single-select tree with one roving tab stop", () => {
    const html = render();

    expect(html).toContain('role="tree"');
    expect(html.match(/role="treeitem"/g)).toHaveLength(3);
    expect(html.match(/role="treeitem"[^>]*tabindex="0"/g)).toHaveLength(1);
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-level="2"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-selected="false"');
    expect(html).toContain("hover:bg-card-2");
    expect(html).toContain("trace-tree-row");
  });

  it("hides the Rubrist link unless the operator configured a Rubrist URL", () => {
    expect(render()).not.toContain("Open in Rubrist");
    expect(render(null)).not.toContain("Open in Rubrist");
  });

  it("links the trace to Rubrist using the evaluator project and trace identity", () => {
    const html = render("https://rubrist.example.com/app", { ...trace(), id: "trace/with space" });
    expect(html).toContain("Open in Rubrist");
    expect(html).toContain(
      'href="https://rubrist.example.com/app/links/trace?source=ironside&amp;project=project_test&amp;trace=trace%2Fwith+space"'
    );
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});

describe("trace scores", () => {
  it("says so when the trace has no scores", () => {
    const html = render();
    expect(html).toContain("This trace has no scores.");
    expect(html).not.toContain('aria-label="Scores"');
  });

  it("lists every score of the trace with its value, source, target, comment and time", () => {
    const html = render(null, { ...trace(), scores });

    expect(html).not.toContain("This trace has no scores.");
    expect(html.match(/<li /g)).toHaveLength(4);
    // Trace-level score.
    expect(html).toContain("helpfulness");
    expect(html).toContain("0.8333");
    expect(html).toContain(">Native<");
    expect(html).toContain(">Trace<");
    // Observation-level scores name their observation; categorical values show their string.
    expect(html).toContain("faithfulness");
    expect(html).toContain(">Rubrist<");
    expect(html).toContain("Observation child · child");
    expect(html).toContain("partial: cites one of two sources");
    expect(html).toContain("friendly");
    expect(html).toContain(">Manual<");
    expect(html).toContain("Observation sibling · sibling");
    // A score on an observation missing from the tree still shows, with its raw id.
    expect(html).toContain("imported-quality");
    expect(html).toContain("Import · LangFuse");
    expect(html).toContain("Observation obs_not_in_tree (not in tree)");
    expect(html.indexOf("helpfulness")).toBeLessThan(html.indexOf("imported-quality"));
  });

  it("renders caller-set providers and labelled numbers as text", () => {
    const html = render(null, {
      ...trace(),
      scores: [
        score({ id: "score_proto", name: "forged", source: "eval", origin: "evaluator", evaluatorProvider: "__proto__" }),
        score({ id: "score_ctor", name: "forged-import", importSource: "constructor", origin: "import" }),
        score({ id: "score_feedback", name: "feedback", value: 0.8, stringValue: "thumbs_up" })
      ]
    });

    expect(html).toContain("Evaluator · __proto__");
    expect(html).toContain("Import · constructor");
    expect(html).toContain("0.8 (thumbs_up)");
  });

  it("shows only the selected observation's scores in its detail", () => {
    const html = renderToStaticMarkup(
      createElement(ObservationDetail, { node: observation("child"), traceScores: scores })
    );

    expect(html).toContain('aria-label="Scores"');
    expect(html).toContain("faithfulness");
    expect(html).toContain("partial: cites one of two sources");
    expect(html).not.toContain("helpfulness");
    expect(html).not.toContain("tone");
    expect(html).not.toContain("imported-quality");
  });

  it("lists end-user feedback in its own group above the other scores", () => {
    const feedback = [
      score({
        id: "fb_thumbs",
        name: "thumbs",
        dataType: "boolean",
        value: 0,
        stringValue: "false",
        source: "feedback",
        origin: "feedback",
        comment: "missed the question"
      }),
      score({
        id: "fb_child",
        name: "rating",
        observationId: "child",
        value: 4,
        source: "feedback",
        origin: "feedback"
      })
    ];
    const html = render(null, { ...trace(), scores: [...scores, ...feedback] });

    expect(html).toContain('aria-label="Feedback"');
    expect(html).toContain('aria-label="Scores"');
    const feedbackList = html.slice(html.indexOf('aria-label="Feedback"'), html.indexOf('aria-label="Scores"'));
    const scoreList = html.slice(html.indexOf('aria-label="Scores"'));
    // Feedback comes first and holds only feedback, each labelled, valued and targeted as other scores are.
    expect(feedbackList.match(/<li /g)).toHaveLength(2);
    expect(feedbackList).toContain("thumbs");
    expect(feedbackList).toContain("false");
    expect(feedbackList).toContain("missed the question");
    expect(feedbackList).toContain(">Feedback<");
    expect(feedbackList).toContain("Observation child · child");
    expect(feedbackList).not.toContain("helpfulness");
    expect(scoreList.match(/<li /g)).toHaveLength(4);
    expect(scoreList).not.toContain(">Feedback<");

    const onlyFeedback = render(null, { ...trace(), scores: feedback });
    expect(onlyFeedback).toContain('aria-label="Feedback"');
    expect(onlyFeedback).not.toContain('aria-label="Scores"');
    expect(onlyFeedback).not.toContain("This trace has no scores.");

    const selected = renderToStaticMarkup(
      createElement(ObservationDetail, { node: observation("child"), traceScores: [...scores, ...feedback] })
    );
    expect(selected).toContain('aria-label="Feedback"');
    expect(selected).toContain("rating");
    expect(selected).toContain('aria-label="Scores"');
    expect(selected).toContain("faithfulness");
    expect(selected).not.toContain("thumbs");
  });

  it("shows no score list for an observation without scores", () => {
    const html = renderToStaticMarkup(
      createElement(ObservationDetail, { node: observation("parent"), traceScores: scores })
    );
    expect(html).not.toContain('aria-label="Scores"');
  });
});
