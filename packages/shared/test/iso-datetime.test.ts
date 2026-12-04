import { describe, expect, it } from "vitest";
import {
  createIngestReplayRequestSchema,
  isoDateTime,
  listTracesQuerySchema,
  traceSchema
} from "../src/index.js";

describe("isoDateTime", () => {
  const utc = isoDateTime();
  const zoned = isoDateTime({ offset: true });

  it("accepts a time without seconds when it ends in Z or an offset", () => {
    expect(utc.safeParse("2026-03-01T10:15Z").success).toBe(true);
    expect(zoned.safeParse("2026-03-01T10:15Z").success).toBe(true);
    expect(zoned.safeParse("2024-01-01T00:00+02:00").success).toBe(true);
    expect(zoned.safeParse("2024-01-01T00:00-11:30").success).toBe(true);
  });

  it("accepts seconds and any number of fraction digits", () => {
    expect(utc.safeParse("2026-03-01T10:15:30Z").success).toBe(true);
    expect(utc.safeParse("2026-03-01T10:15:30.123Z").success).toBe(true);
    expect(zoned.safeParse("2026-03-01T10:15:30.123456789+05:45").success).toBe(true);
  });

  it("rejects an offset unless offset is set", () => {
    expect(utc.safeParse("2024-01-01T00:00:00+02:00").success).toBe(false);
  });

  it("rejects times with no zone, fractions without seconds, and impossible dates or times", () => {
    for (const value of [
      "2026-03-01T10:15",
      "2026-03-01T10:15:00",
      "2026-03-01T10:15.5Z",
      "2026-03-01",
      "2026-03-01 10:15:00Z",
      "2025-02-29T00:00Z",
      "2026-04-31T00:00Z",
      "2026-03-01T24:00Z",
      "2026-03-01T10:60Z",
      "2026-03-01T10:15+24:00",
      "2026-03-01T10:15+0200"
    ]) {
      expect(zoned.safeParse(value).success, value).toBe(false);
    }
    expect(zoned.safeParse("2024-02-29T00:00Z").success).toBe(true);
  });

  it("reports a rejection as an invalid ISO datetime", () => {
    const result = zoned.safeParse("not a date");
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      code: "invalid_format",
      format: "datetime",
      message: "Invalid ISO datetime"
    });
  });

  it("keeps seconds optional in the schemas that use it", () => {
    expect(traceSchema.safeParse({ id: "t1", projectId: "p1", timestamp: "2026-03-01T10:15Z" }).success).toBe(true);
    expect(
      listTracesQuerySchema.safeParse({ from: "2026-03-01T10:15Z", to: "2026-03-02T10:15+02:00" }).success
    ).toBe(true);
    expect(
      createIngestReplayRequestSchema.safeParse({
        receivedFrom: "2026-03-01T10:15Z",
        receivedTo: "2026-03-02T10:15Z"
      }).success
    ).toBe(true);
  });
});
