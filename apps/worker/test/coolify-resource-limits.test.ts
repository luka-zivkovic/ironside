import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), "utf8");
// A top-level service's block, up to the next key that opens a block at the same indent.
const service = (compose: string, name: string) => compose.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z]+:\n/)[0];

// The small-instance defaults documented in docs/coolify.md.
const LIMITS = {
  web: ["128m", "0.25"],
  api: ["512m", "0.5"],
  worker: ["1g", "1"],
  postgres: ["512m", "0.5"],
  clickhouse: ["2g", "1"],
  redis: ["256m", "0.25"],
  minio: ["512m", "0.5"]
} as const;

describe("Coolify container resource limits", () => {
  it("limits every container's memory and CPU through a variable with a default", async () => {
    const compose = await read("deploy/coolify.yaml");
    const services = compose.split("\nservices:\n")[1]?.split(/\n[a-z]/)[0] ?? "";
    // A new container must get limits too.
    expect([...services.matchAll(/^ {2}([a-z]+):$/gm)].map((match) => match[1]).sort()).toEqual(
      Object.keys(LIMITS).sort()
    );

    for (const [name, [memory, cpus]] of Object.entries(LIMITS)) {
      const variable = `IRONSIDE_${name.toUpperCase()}`;
      expect(service(compose, name), name).toContain(
        [
          "    deploy:",
          "      resources:",
          "        limits:",
          `          memory: \${${variable}_MEMORY_LIMIT:-${memory}}`,
          `          cpus: \${${variable}_CPU_LIMIT:-${cpus}}`
        ].join("\n")
      );
    }
  });

  it("keeps ClickHouse and Redis below their container's memory limit", async () => {
    const compose = await read("deploy/coolify.yaml");

    expect(service(compose, "clickhouse")).toContain(
      "      - source: ironside_clickhouse_memory\n        target: /etc/clickhouse-server/config.d/memory.xml"
    );
    const configs = compose.split("\nconfigs:\n")[1] ?? "";
    expect(service(configs, "ironside_clickhouse_memory")).toContain(
      "<max_server_memory_usage_to_ram_ratio>0.8</max_server_memory_usage_to_ram_ratio>"
    );

    const redis = service(compose, "redis");
    expect(redis).toContain('set -- --maxmemory "$$((limit / 10 * 8))"');
    expect(redis).toContain("--maxmemory-policy noeviction");
    expect(redis).toContain('"$$@"');
  });

  it("documents every limit variable and leaves the local stack unlimited", async () => {
    const docs = await read("docs/coolify.md");
    for (const name of Object.keys(LIMITS)) {
      const variable = `IRONSIDE_${name.toUpperCase()}`;
      expect(docs).toContain(`\`${variable}_MEMORY_LIMIT\``);
      expect(docs).toContain(`\`${variable}_CPU_LIMIT\``);
    }

    const local = await read("docker-compose.yml");
    expect(local).not.toMatch(/^ +(deploy|mem_limit|cpus):/m);
  });
});
