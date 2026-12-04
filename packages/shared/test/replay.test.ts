import { describe, expect, it } from "vitest";
import {
  createIngestReplayRequestSchema,
  MAX_REPLAY_BATCH_IDS,
  replayDayPrefixes,
  replayRawKeyCandidates,
  ulidTime
} from "../src/index.js";

// 2026-12-04T10:00:00.000Z as a ULID time prefix, followed by randomness.
const BATCH_ID = "01M907Y580ABCDEFGHJKMNPQRS";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

describe("createIngestReplayRequestSchema", () => {
  it("accepts a receivedAt range and normalizes nothing else", () => {
    const parsed = createIngestReplayRequestSchema.parse({
      receivedFrom: "2026-12-01T00:00:00Z",
      receivedTo: "2026-12-02T00:00:00.000+01:00"
    });
    expect(parsed).toEqual({ receivedFrom: "2026-12-01T00:00:00Z", receivedTo: "2026-12-02T00:00:00.000+01:00" });
  });

  it("refuses an empty, reversed or over-long range", () => {
    const at = "2026-12-01T00:00:00Z";
    expect(createIngestReplayRequestSchema.safeParse({ receivedFrom: at, receivedTo: at }).success).toBe(false);
    expect(
      createIngestReplayRequestSchema.safeParse({ receivedFrom: at, receivedTo: "2026-11-30T00:00:00Z" }).success
    ).toBe(false);
    expect(
      createIngestReplayRequestSchema.safeParse({ receivedFrom: "2025-11-30T00:00:00Z", receivedTo: at }).success
    ).toBe(true);
    expect(
      createIngestReplayRequestSchema.safeParse({ receivedFrom: "2025-11-29T23:59:59Z", receivedTo: at }).success
    ).toBe(false);
  });

  it("accepts distinct batch ids up to the limit", () => {
    expect(createIngestReplayRequestSchema.safeParse({ batchIds: [BATCH_ID] }).success).toBe(true);
    const many = Array.from({ length: MAX_REPLAY_BATCH_IDS + 1 }, (_, index) =>
      `01M907Y580${[...index.toString(32).padStart(16, "0")].map((digit) => CROCKFORD[parseInt(digit, 32)]).join("")}`
    );
    expect(createIngestReplayRequestSchema.safeParse({ batchIds: many.slice(0, MAX_REPLAY_BATCH_IDS) }).success).toBe(
      true
    );
    expect(createIngestReplayRequestSchema.safeParse({ batchIds: many }).success).toBe(false);
    expect(createIngestReplayRequestSchema.safeParse({ batchIds: [] }).success).toBe(false);
    expect(createIngestReplayRequestSchema.safeParse({ batchIds: [BATCH_ID, BATCH_ID] }).success).toBe(false);
  });

  it("refuses ids that are not ULIDs, so no id can reach outside the project's prefix", () => {
    for (const id of ["../proj_other/2026/12/04/01M907Y580ABCDEFGHJKMNPQRS", "01kbmkdz00abcdefghjkmnpqrs", "batch_1"]) {
      expect(createIngestReplayRequestSchema.safeParse({ batchIds: [id] }).success).toBe(false);
    }
  });

  it("refuses a body with both selections, or neither", () => {
    expect(
      createIngestReplayRequestSchema.safeParse({
        receivedFrom: "2026-12-01T00:00:00Z",
        receivedTo: "2026-12-02T00:00:00Z",
        batchIds: [BATCH_ID]
      }).success
    ).toBe(false);
    expect(createIngestReplayRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe("replay key helpers", () => {
  it("decodes a ULID's time", () => {
    expect(ulidTime(BATCH_ID).toISOString()).toBe("2026-12-04T10:00:00.000Z");
  });

  it("looks for a listed batch under its ULID's day, then the days either side, in the project's prefix only", () => {
    expect(replayRawKeyCandidates("proj_a", BATCH_ID)).toEqual([
      `raw/proj_a/2026/12/04/${BATCH_ID}.json`,
      `raw/proj_a/2026/12/03/${BATCH_ID}.json`,
      `raw/proj_a/2026/12/05/${BATCH_ID}.json`
    ]);
  });

  it("lists the UTC day prefixes covering a half-open range", () => {
    expect(
      replayDayPrefixes("proj_a", new Date("2026-11-30T23:00:00Z"), new Date("2026-12-02T00:00:00Z"))
    ).toEqual(["raw/proj_a/2026/11/30/", "raw/proj_a/2026/12/01/"]);
    expect(
      replayDayPrefixes("proj_a", new Date("2026-12-01T05:00:00Z"), new Date("2026-12-01T06:00:00Z"))
    ).toEqual(["raw/proj_a/2026/12/01/"]);
  });
});
