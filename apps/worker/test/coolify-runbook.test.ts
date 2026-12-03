import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { composeService, composeServiceNames, yamlBlock } from "./support/compose.js";

const read = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), "utf8");

/** The text of docs/coolify.md from one heading to the next heading of the same level. */
const section = (docs: string, heading: string) => {
  const start = docs.indexOf(`\n## ${heading}\n`);
  if (start === -1) throw new Error(`docs/coolify.md has no section ${heading}`);
  const end = docs.indexOf("\n## ", start + 1);
  return docs.slice(start, end === -1 ? undefined : end);
};

/** The managed-instance runbook: rollout, backup and restore. */
const runbook = async () => {
  const docs = await read("docs/coolify.md");
  return ["Roll out a release to managed instances", "Back up a managed instance"]
    .map((heading) => section(docs, heading))
    .join("\n");
};

/** A service's own environment, plus the shared block it merges in. */
const environment = (compose: string, name: string) => {
  const service = composeService(compose, name) ?? "";
  const shared = service.includes("<<: *ironside-environment")
    ? (yamlBlock(compose.replace(/^x-ironside-environment: &ironside-environment$/m, "x-ironside-environment:"), "x-ironside-environment") ?? "")
    : "";
  return `${yamlBlock(service, "environment", 4) ?? ""}\n${shared}`;
};

// GitHub's heading anchors: lower case, punctuation dropped, spaces to dashes.
const anchor = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, "")
    .replace(/ /g, "-");

describe("Managed-instance runbook in docs/coolify.md", () => {
  it("names only containers the Coolify Service has", async () => {
    const [docs, compose] = await Promise.all([runbook(), read("deploy/coolify.yaml")]);
    const services = composeServiceNames(compose);

    const named = [...docs.matchAll(/\b([a-z]+)-(?:\$UUID|\$NEW|<uuid>)/g)].map((match) => match[1]);
    expect(new Set(named)).toEqual(new Set(["api", "worker", "web", "postgres", "clickhouse", "minio"]));
    for (const name of named) expect(services).toContain(name);
  });

  it("reads only variables each container has", async () => {
    const [docs, compose] = await Promise.all([runbook(), read("deploy/coolify.yaml")]);

    // Scripts run inside a container: docker exec [-i] "<name>-$X" sh -c '...'
    const scripts = [...docs.matchAll(/docker exec (?:-i )?"([a-z]+)-\$[A-Z]+" sh -c '([^']*)'/g)];
    expect(scripts.length).toBeGreaterThanOrEqual(6);
    // Values read from a container's configuration: docker inspect ... "<name>-$X" | sed -n 's/^VAR=//p'
    const inspected = [...docs.matchAll(/"([a-z]+)-\$[A-Z]+" \|\s+sed -n 's\/\^([A-Z_]+)=/g)];
    expect(inspected.length).toBe(2);
    // node -e scripts in a container: docker exec <name>-<uuid> node -e "...process.env.VAR..."
    const node = [...docs.matchAll(/docker exec ([a-z]+)-<uuid> node -e "([^"]*)"/g)];
    expect(node.length).toBe(1);

    const uses = [
      ...scripts.flatMap(([, name = "", script = ""]) => [...script.matchAll(/\$([A-Z_]+)/g)].map((m) => [name, m[1]])),
      ...inspected.map(([, name = "", variable = ""]) => [name, variable]),
      ...node.flatMap(([, name = "", script = ""]) => [...script.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => [name, m[1]]))
    ];
    const missing = uses.filter(([name = "", variable = ""]) => !new RegExp(`^ +${variable}:`, "m").test(environment(compose, name)));
    expect(missing).toEqual([]);
  });

  it("backs up ClickHouse and MinIO where the Coolify Service keeps them", async () => {
    const [docs, compose] = await Promise.all([runbook(), read("deploy/coolify.yaml")]);

    const allowed = /<allowed_path>([^<]+)<\/allowed_path>/.exec(
      yamlBlock(yamlBlock(compose, "configs") ?? "", "ironside_clickhouse_backups", 2) ?? ""
    )?.[1];
    expect(allowed).toBe("/var/lib/clickhouse/backups/");
    const files = [...docs.matchAll(/File\('([^']+)'\)/g)].map((match) => match[1] ?? "");
    expect(files.length).toBe(2);
    for (const file of files) expect(file.startsWith(allowed ?? "")).toBe(true);
    expect(docs).toContain(`docker cp "clickhouse-$UUID:${allowed}$STAMP"`);

    expect(compose).toContain("S3_BUCKET: ${S3_BUCKET:-ironside-raw}");
    expect(compose).toContain("MINIO_ROOT_USER: ironside\n");
    expect(docs).toContain("mirror --overwrite --remove src/ironside-raw");
    expect(docs).toContain('"http://ironside:$(docker inspect');

    // The recovery record keeps the secret that decrypts stored credentials.
    expect(compose).toContain("IRONSIDE_ENCRYPTION_SECRET: ${SERVICE_HEX_64_ENCRYPTION}");
    expect(docs).toContain("`SERVICE_HEX_64_ENCRYPTION`");
  });

  it("links only to sections that exist", async () => {
    const files = ["docs/coolify.md", "docs/self-hosting.md", "docs/release-drills.md"] as const;
    const texts = Object.fromEntries(await Promise.all(files.map(async (file) => [file, await read(file)] as const)));
    const anchors = Object.fromEntries(
      files.map((file) => [file, new Set([...(texts[file] ?? "").matchAll(/^#{1,6} (.+)$/gm)].map((match) => anchor(match[1] ?? "")))])
    );

    const broken: string[] = [];
    for (const file of ["docs/coolify.md", "docs/release-drills.md"] as const) {
      for (const [, target = "", hash = ""] of (texts[file] ?? "").matchAll(/\]\(((?:[a-z-]+\.md)?)#([a-z0-9_-]+)\)/g)) {
        const linked = target === "" ? file : (`docs/${target}` as (typeof files)[number]);
        if (!anchors[linked]?.has(hash)) broken.push(`${file} -> ${target}#${hash}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
