import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { composeService, composeServiceNames, yamlBlock } from "./support/compose.js";

const read = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), "utf8");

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
type Container = keyof typeof LIMITS;
const isContainer = (name: string): name is Container => Object.hasOwn(LIMITS, name);

const limitsBlock = (name: Container) => {
  const [memory, cpus] = LIMITS[name];
  const variable = `IRONSIDE_${name.toUpperCase()}`;
  return [
    "    deploy:",
    "      resources:",
    "        limits:",
    `          memory: \${${variable}_MEMORY_LIMIT:-${memory}}`,
    `          cpus: \${${variable}_CPU_LIMIT:-${cpus}}`
  ].join("\n");
};

// Every service whose own block lacks its limits from its variables and documented defaults.
const unlimited = (compose: string) =>
  composeServiceNames(compose).filter(
    (name) => !isContainer(name) || !composeService(compose, name)?.includes(limitsBlock(name))
  );

describe("Coolify container resource limits", () => {
  it("limits every container's memory and CPU through a variable with a default", async () => {
    const compose = await read("deploy/coolify.yaml");

    expect(composeServiceNames(compose).sort()).toEqual(Object.keys(LIMITS).sort());
    expect(unlimited(compose)).toEqual([]);
  });

  it("reports a new container without limits, whatever its name, and limits outside their container", async () => {
    const compose = await read("deploy/coolify.yaml");

    const sidecars = ["otel-collector", "clickhouse_keeper", "minio2"];
    const withSidecars = compose.replace(
      "\nvolumes:\n",
      `\n${sidecars.map((name) => `  ${name}:\n    image: example\n`).join("\n")}\nvolumes:\n`
    );
    expect(unlimited(withSidecars)).toEqual(sidecars);

    // minio is the last service, so its block must end at the next top-level key.
    const minio = `${limitsBlock("minio")}\n`;
    expect(compose).toContain(minio);
    expect(unlimited(`${compose.replace(minio, "")}${minio}`)).toEqual(["minio"]);
  });

  it("keeps ClickHouse and Redis below their container's memory limit", async () => {
    const compose = await read("deploy/coolify.yaml");

    expect(composeService(compose, "clickhouse")).toContain(
      "      - source: ironside_clickhouse_memory\n        target: /etc/clickhouse-server/config.d/memory.xml"
    );
    expect(yamlBlock(yamlBlock(compose, "configs") ?? "", "ironside_clickhouse_memory", 2)).toContain(
      "<max_server_memory_usage_to_ram_ratio>0.8</max_server_memory_usage_to_ram_ratio>"
    );

    const redis = composeService(compose, "redis");
    expect(redis).toContain('set -- --maxmemory "$$((limit / 10 * 6))"');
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
