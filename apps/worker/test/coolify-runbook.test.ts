import { readdir, readFile } from "node:fs/promises";
import { rawObjectKey } from "@ironside/shared";
import { describe, expect, it } from "vitest";
import { composeService, composeServiceNames, yamlBlock } from "./support/compose.js";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");

/**
 * The text of docs/coolify.md from one heading to the next heading of the same
 * level or higher. A single `#` starts only the title, and shell comments.
 */
const section = (docs: string, heading: string, level = 2) => {
  const start = docs.indexOf(`\n${"#".repeat(level)} ${heading}\n`);
  if (start === -1) throw new Error(`docs/coolify.md has no section ${heading}`);
  const end = docs.slice(start + 1).search(new RegExp(`\\n#{2,${level}} `));
  return docs.slice(start, end === -1 ? undefined : start + 1 + end);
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

/** The script in the runbook whose usage line starts `# <name> `. */
const script = (docs: string, name: string) => {
  const start = docs.indexOf(`#!/bin/sh\n# ${name} `);
  if (start === -1) throw new Error(`docs/coolify.md has no script ${name}`);
  return docs.slice(start, docs.indexOf("\n```", start));
};

/** A script's commands, without its comment lines. */
const commands = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

/** Where each text first appears, failing on any that is missing. */
const positions = (text: string, parts: string[]) =>
  parts.map((part) => {
    const index = text.indexOf(part);
    if (index === -1) throw new Error(`missing: ${part}`);
    return index;
  });

const ascending = (numbers: number[]) => [...numbers].sort((a, b) => a - b);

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

    const named = [...docs.matchAll(/\b([a-z]+)-(?:\$[A-Z]+|<uuid>)/g)].map((match) => match[1]);
    expect(new Set(named)).toEqual(new Set(["api", "worker", "web", "postgres", "clickhouse", "minio"]));
    for (const name of named) expect(services).toContain(name);
  });

  it("reads only variables each container has", async () => {
    const [docs, compose] = await Promise.all([runbook(), read("deploy/coolify.yaml")]);

    // Scripts run inside a container: docker exec [-i] "<name>-$X" sh -c '...'
    const scripts = [...docs.matchAll(/docker exec (?:-i )?"([a-z]+)-\$[A-Z]+" sh -c '([^']*)'/g)];
    expect(scripts.length).toBeGreaterThanOrEqual(8);
    // Values read from a container's configuration: docker inspect ... "<name>-$X" | sed -n 's/^VAR=//p'
    const inspected = [...docs.matchAll(/"([a-z]+)-\$[A-Z]+" \|\s+sed -n 's\/\^([A-Z_]+)=/g)];
    expect(inspected.length).toBe(2);
    // node -e scripts in a container: docker exec <name>-<uuid> node -e "...process.env.VAR..."
    const node = [...docs.matchAll(/docker exec ([a-z]+)-<uuid> node -e "([^"]*)"/g)];
    expect(node.length).toBe(1);

    const uses = [
      ...scripts.flatMap(([, name = "", script = ""]) =>
        [...script.matchAll(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g)].map((m) => [name, m[1]])
      ),
      ...inspected.map(([, name = "", variable = ""]) => [name, variable]),
      ...node.flatMap(([, name = "", script = ""]) => [...script.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => [name, m[1]]))
    ];
    const missing = uses.filter(([name = "", variable = ""]) => !new RegExp(`^ +${variable}:`, "m").test(environment(compose, name)));
    expect(missing).toEqual([]);
  });

  it("backs up and restores ClickHouse under the path the Coolify Service allows", async () => {
    const [docs, compose] = await Promise.all([runbook(), read("deploy/coolify.yaml")]);

    const allowed = /<allowed_path>([^<]+)<\/allowed_path>/.exec(
      yamlBlock(yamlBlock(compose, "configs") ?? "", "ironside_clickhouse_backups", 2) ?? ""
    )?.[1];
    expect(allowed).toBe("/var/lib/clickhouse/backups/");
    const files = [...docs.matchAll(/File\('([^']+)'\)/g)].map((match) => match[1] ?? "");
    expect(files.length).toBe(2);
    for (const file of files) expect(file.startsWith(allowed ?? "")).toBe(true);
    // docker cp out of the container after BACKUP, and into it before RESTORE.
    const copied = [...docs.matchAll(/"clickhouse-\$[A-Z]+:([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(copied.length).toBe(2);
    for (const path of copied) expect(path.startsWith(allowed ?? "")).toBe(true);

    // The recovery record keeps the secret that decrypts stored credentials.
    expect(compose).toContain("IRONSIDE_ENCRYPTION_SECRET: ${SERVICE_HEX_64_ENCRYPTION}");
    expect(docs).toContain("`SERVICE_HEX_64_ENCRYPTION`");
  });

  it("names the Compose file's bucket and MinIO user in every MinIO command", async () => {
    const [docs, compose] = await Promise.all([runbook(), read("deploy/coolify.yaml")]);
    const bucket = /^ +S3_BUCKET: \$\{S3_BUCKET:-([^}]+)\}$/m.exec(compose)?.[1];
    const user = /^ +MINIO_ROOT_USER: (\S+)$/m.exec(environment(compose, "minio"))?.[1];
    expect(bucket).toBeDefined();
    expect(user).toBeDefined();

    // The instance's bucket, as the backup (src/) and the restore (dst/) name it.
    const buckets = [...docs.matchAll(/(?<![\w/])(?:src|dst)\/([^\s/"']+)/g)].map((match) => match[1]);
    expect(buckets.length).toBeGreaterThanOrEqual(5);
    expect(new Set(buckets)).toEqual(new Set([bucket]));
    // The user in each MC_HOST_<alias>="http://<user>:$(docker inspect ...)..."
    const users = [...docs.matchAll(/"http:\/\/([^:"]+):\$\(docker inspect/g)].map((match) => match[1]);
    expect(users.length).toBe(2);
    expect(new Set(users)).toEqual(new Set([user]));

    // The off-server bucket is the same in both scripts and every step.
    const assigned = [...docs.matchAll(/^BUCKET=(\S+)/gm)].map((match) => match[1]);
    expect(assigned.length).toBe(2);
    const literal = [...docs.matchAll(/\boffsite\/([^\s/"']+)/g)].map((match) => match[1]).filter((name) => name !== "$BUCKET");
    expect(literal.length).toBeGreaterThanOrEqual(3);
    expect(new Set([...assigned, ...literal]).size).toBe(1);
  });

  it("checks the ingest queue on the container and port that serve its metrics", async () => {
    const [docs, compose] = await Promise.all([read("docs/coolify.md"), read("deploy/coolify.yaml")]);
    const rollout = section(docs, "Roll out a release to managed instances");
    const sources: Record<string, string> = { api: "apps/api/src/metrics.ts", worker: "apps/worker/src/metrics.ts" };

    const checks = [...rollout.matchAll(/docker exec ([a-z]+)-<uuid> node -e "fetch\('http:\/\/127\.0\.0\.1:(\d+)\/metrics'/g)];
    expect(checks.length).toBe(1);
    const [, name = "", port = ""] = checks[0] ?? [];
    const ports = [...environment(compose, name).matchAll(/^ +(?:PORT|METRICS_PORT): "?(\d+)"?$/gm)].map((match) => match[1]);
    expect(ports).toContain(port);

    const source = await read(sources[name] ?? "");
    const defined = new Set([...source.matchAll(/name: "(ironside_[a-z_]+)"/g)].map((match) => match[1]));
    const metrics = new Set([...rollout.matchAll(/\bironside_[a-z_]+\b/g)].map((match) => match[0]));
    expect(metrics).toEqual(new Set(["ironside_ingest_queue_waiting", "ironside_ingest_queue_failed"]));
    expect([...metrics].filter((metric) => !defined.has(metric))).toEqual([]);
  });

  it("turns off every scheduled rule in a proof restore before the worker starts", async () => {
    const docs = await runbook();
    const migrations = new URL("packages/db/migrations/", root);
    const files = (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort();
    const sql = (await Promise.all(files.map((file) => readFile(new URL(file, migrations), "utf8")))).join("\n");

    // Tables the scheduler claims work from: those with a next_run_at column,
    // whether created with it or given it by any clause of an alter table.
    const scheduled = new Set([
      ...[...sql.matchAll(/create table (?:if not exists )?(\w+) \(([\s\S]*?)\n\);/gi)]
        .filter(([, , body = ""]) => /\bnext_run_at\b/i.test(body))
        .map((match) => match[1]?.toLowerCase()),
      ...[...sql.matchAll(/alter table (?:if exists )?(\w+)([^;]*);/gi)]
        .filter(([, , body = ""]) => /\badd column (?:if not exists )?next_run_at\b/i.test(body))
        .map((match) => match[1]?.toLowerCase())
    ]);
    expect(scheduled.size).toBeGreaterThanOrEqual(4);

    // One psql run in the restored Service turns them all off.
    const runs = [...docs.matchAll(/echo "((?:update \w+ set enabled = false; ?)+)" \|\s+docker exec -i "([a-z]+)-\$([A-Z]+)" sh -c 'psql /g)];
    expect(runs.length).toBe(1);
    const [run] = runs;
    expect([run?.[2], run?.[3]]).toEqual(["postgres", "NEW"]);
    const disabled = [...(run?.[1] ?? "").matchAll(/update (\w+) set enabled = false/g)].map((match) => match[1]);
    expect(new Set(disabled)).toEqual(scheduled);
    const [updates = 0, start = 0] = positions(docs, [run?.[0] ?? "", 'docker start "api-$NEW" "worker-$NEW"']);
    expect(updates).toBeLessThan(start);
  });

  it("checks and stages the copy before ironside-restore drops anything, and leaves api and worker stopped", async () => {
    const restore = commands(script(await runbook(), "ironside-restore"));

    expect(restore).not.toContain("docker start");
    expect(restore).not.toContain("--clean");
    expect(restore).toContain("set -eu");
    const order = positions(restore, [
      'test -s "$DIR/postgres.dump"',
      'test -d "$DIR/clickhouse"',
      "pg_restore --list",
      "mkdir -p /var/lib/clickhouse/backups",
      'docker cp "$DIR/clickhouse" "clickhouse-$UUID:',
      "chown -R clickhouse:clickhouse /var/lib/clickhouse/backups",
      'docker stop "api-$UUID" "worker-$UUID"',
      "dropdb ",
      "createdb ",
      "pg_restore -U",
      "DROP DATABASE IF EXISTS ironside SYNC",
      "RESTORE DATABASE ironside FROM"
    ]);
    expect(order).toEqual(ascending(order));
    expect(restore).toMatch(/pg_restore -U [^\n]*--single-transaction/);
  });

  it("keeps the operator's key off the servers and deletes each restore key before api and worker start", async () => {
    const docs = await read("docs/coolify.md");
    const rollout = section(docs, "Roll out a release to managed instances");
    const restore = section(docs, "Restore an instance", 3);

    // Commands on a server read only the server's key or the restore key.
    const files = [...(await runbook()).matchAll(/--env-file (\S+)/g)].map((match) => match[1]);
    expect(new Set(files)).toEqual(new Set(["/etc/ironside-backup.env", "/root/ironside-restore.env"]));
    // ironside-restore leaves the key for the MinIO step, which runs after it.
    expect(commands(script(docs, "ironside-restore"))).not.toMatch(/(?<![-\w])rm [^\n]*ironside-restore\.env/);

    const deleted = "Delete `/root/ironside-restore.env` from the server and the restore key";
    const lastUse = restore.lastIndexOf("--env-file /root/ironside-restore.env");
    const [steps = 0, deletion = 0, start = 0] = positions(restore, ["\n1. ", deleted, 'docker start "api-$NEW" "worker-$NEW"']);
    expect(lastUse).toBeGreaterThan(steps);
    expect(deletion).toBeGreaterThan(lastUse);
    expect(start).toBeGreaterThan(deletion);

    const back = positions(rollout, ["ironside-restore <uuid> pre-update/", deleted, "Set the old `IRONSIDE_VERSION`"]);
    expect(back).toEqual(ascending(back));
  });

  it("checks every prefix the backup writes for overwritten keys while their earlier versions are kept", async () => {
    const docs = await runbook();
    const kinds = /^# ironside-backup <slug> <Service uuid> \[([a-z|-]+)\]$/m.exec(docs)?.[1]?.split("|");
    expect(kinds).toEqual(["daily", "weekly", "pre-update"]);

    const check = /mc ls --versions --recursive offsite\/ironside-backups\/ \|[\s\S]*?grep -E '([^']+)' \| sort \| uniq -d/.exec(docs);
    expect(check).not.toBeNull();
    const listed = new RegExp(check?.[1] ?? "$^");
    for (const kind of kinds ?? []) expect(listed.test(`${kind}/acme/20261201T033000Z/postgres.dump`)).toBe(true);
    // The mirror puts the instance's bucket under raw/<slug>/.
    expect(listed.test(`raw/acme/${rawObjectKey("proj_1", new Date("2026-12-01T00:00:00Z"), "batch_1")}`)).toBe(true);
    expect(listed.test("raw/acme/pending-ingest/.internal/cursor.json")).toBe(false);

    // Noncurrent versions of each dated prefix outlast the week between checks.
    for (const kind of kinds ?? []) {
      const days = new RegExp(`^\\| \`${kind}/<slug>/<stamp>/\` \\|[^|]+\\|[^|]+\\| (\\d+) days? after \\|$`, "m").exec(docs)?.[1];
      expect(Number(days)).toBeGreaterThan(7);
    }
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
