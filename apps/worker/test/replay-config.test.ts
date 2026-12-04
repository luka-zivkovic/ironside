import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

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

  it("passes both settings through the standard worker Compose service", async () => {
    const compose = await readFile(new URL("../../../docker-compose.yml", import.meta.url), "utf8");
    const worker = compose.split("\n  worker:")[1]?.split("\n  web:")[0];
    expect(worker).toContain("REPLAY_INTERVAL_MS: ${REPLAY_INTERVAL_MS:-10000}");
    expect(worker).toContain("REPLAY_BATCH_SIZE: ${REPLAY_BATCH_SIZE:-50}");
  });
});
