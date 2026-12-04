import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { replayPace } from "../src/replay/replay-runner.js";
import { composeService } from "./support/compose.js";

describe("replay configuration", () => {
  it("defaults to 50 batches per replay every 10 seconds", () => {
    const config = loadConfig({});
    expect(config.replayIntervalMs).toBe(10_000);
    expect(config.replayBatchSize).toBe(50);
  });

  it("parses explicit settings and falls back on values that are not positive integers", () => {
    expect(loadConfig({ REPLAY_INTERVAL_MS: "2500", REPLAY_BATCH_SIZE: "7" })).toMatchObject({
      replayIntervalMs: 2500,
      replayBatchSize: 7
    });
    for (const value of ["", "0", "-1", "lots"]) {
      expect(loadConfig({ REPLAY_INTERVAL_MS: value, REPLAY_BATCH_SIZE: value })).toMatchObject({
        replayIntervalMs: 10_000,
        replayBatchSize: 50
      });
    }
    expect(loadConfig({ REPLAY_BATCH_SIZE: "1.5" }).replayBatchSize).toBe(50);
  });

  it("passes both settings to the worker in every shipped Compose file", async () => {
    // None of the files uses env_file, so a setting a file does not name
    // never reaches the worker (spec/self-host-release-v1.md).
    for (const [path, prefix] of [
      ["docker-compose.yml", ""],
      ["deploy/coolify.yaml", ""],
      // The bundle reads its settings under IRONSIDE_ names.
      ["deploy/self-host/compose.yaml", "IRONSIDE_"]
    ] as const) {
      const compose = await readFile(new URL(`../../../${path}`, import.meta.url), "utf8");
      const worker = composeService(compose, "worker");
      expect(worker, path).toMatch(new RegExp(`^ +REPLAY_INTERVAL_MS: \\$\\{${prefix}REPLAY_INTERVAL_MS:-10000\\}$`, "m"));
      expect(worker, path).toMatch(new RegExp(`^ +REPLAY_BATCH_SIZE: \\$\\{${prefix}REPLAY_BATCH_SIZE:-50\\}$`, "m"));
    }
  });
});

describe("replay pace", () => {
  it("uses the worker settings for a project without a rate limit override", () => {
    expect(replayPace(50, 10_000, null)).toEqual({ batchesPerClaim: 50, nextRunInMs: 10_000 });
  });

  it("never replays faster than a project's rateLimitPerMinute override", () => {
    for (const [batchSize, intervalMs, limit] of [
      [50, 10_000, 20],
      [50, 10_000, 6000],
      [50, 1_000, 20],
      [5, 60_000, 1],
      [50, 10_000, 1_000_000]
    ] as const) {
      const pace = replayPace(batchSize, intervalMs, limit);
      expect(pace.batchesPerClaim).toBeGreaterThanOrEqual(1);
      expect(pace.batchesPerClaim).toBeLessThanOrEqual(batchSize);
      expect(pace.nextRunInMs).toBeGreaterThanOrEqual(intervalMs);
      expect((pace.batchesPerClaim * 60_000) / pace.nextRunInMs).toBeLessThanOrEqual(limit);
    }
    expect(replayPace(50, 10_000, 20)).toEqual({ batchesPerClaim: 3, nextRunInMs: 10_000 });
    expect(replayPace(50, 1_000, 20)).toEqual({ batchesPerClaim: 1, nextRunInMs: 3_000 });
  });
});
