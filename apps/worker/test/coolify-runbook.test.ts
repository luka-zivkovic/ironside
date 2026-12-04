import { execFile } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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

/** Every Postgres migration, in order, as one text. */
const migrationSql = async () => {
  const migrations = new URL("packages/db/migrations/", root);
  const files = (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort();
  return (await Promise.all(files.map((file) => readFile(new URL(file, migrations), "utf8")))).join("\n");
};

/** Each `create table` in the migrations, as its name and its body. */
const createdTables = (sql: string) =>
  [...sql.matchAll(/create table (?:if not exists )?(\w+) \(([\s\S]*?)\n\);/gi)].map(([, name = "", body = ""]) => ({
    name: name.toLowerCase(),
    body
  }));

/**
 * Each table the migrations leave, with its columns and the text that defines
 * it: its `create table`, then each `alter table` that adds, drops or renames
 * a column, in order.
 */
const schema = (sql: string) => {
  const text = sql.replace(/--[^\n]*/g, "");
  const tables = new Map(createdTables(text).map(({ name, body }) => {
    let flat = body;
    while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, "");
    const columns = flat
      .split(",")
      .map((part) => /^\s*(\w+)/.exec(part)?.[1]?.toLowerCase() ?? "")
      .filter((name) => name !== "" && !["constraint", "primary", "unique", "check", "foreign", "exclude", "like"].includes(name));
    return [name, { columns: new Set(columns), text: body }];
  }));
  for (const [, name = "", body = ""] of text.matchAll(/alter table (?:if exists )?(?:only )?(\w+)([^;]*);/gi)) {
    const table = tables.get(name.toLowerCase());
    if (!table) continue;
    table.text += `\n${body}`;
    for (const [, added, dropped, from, to] of body.matchAll(
      /\badd (?!constraint\b|primary\b|unique\b|check\b|foreign\b|exclude\b)(?:column )?(?:if not exists )?(\w+)|\bdrop column (?:if exists )?(\w+)|\brename column (\w+) to (\w+)/gi
    )) {
      if (added) table.columns.add(added.toLowerCase());
      else if (dropped) table.columns.delete(dropped.toLowerCase());
      else if (from && to) {
        table.columns.delete(from.toLowerCase());
        table.columns.add(to.toLowerCase());
      }
    }
  }
  return tables;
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

/** Text with every run of white space, line breaks included, made one space. */
const prose = (text: string) => text.replace(/\s+/g, " ").trim();

/** Item `n` of the first numbered list in a text, as prose. */
const step = (text: string, n: number) => {
  const start = text.indexOf(`\n${n}. `);
  if (start === -1) throw new Error(`no step ${n}`);
  const rest = text.slice(start + `\n${n}. `.length);
  const end = rest.search(new RegExp(`\\n${n + 1}\\. |\\n\\n(?! )`));
  return prose(end === -1 ? rest : rest.slice(0, end));
};

/** The numbers of the steps of a list whose text matches a pattern. */
const stepsMatching = (text: string, count: number, pattern: RegExp) =>
  Array.from({ length: count }, (_, index) => index + 1).filter((n) => pattern.test(step(text, n)));

/** The `<kind>/...` paths a text names in backticks. */
const prefixes = (text: string) => [...text.matchAll(/`([a-z-]+\/[^`]*)`/g)].map((match) => match[1] ?? "");

/** The kinds of copy ironside-backup takes, from its usage line. */
const backupKinds = (docs: string) => /^# ironside-backup <slug> <Service uuid> \[([a-z|-]+)\]$/m.exec(docs)?.[1]?.split("|");

/** Blocks of text split at blank lines and at the start of each list item. */
const blocks = (text: string) => text.split(/\n\s*\n|\n(?= *(?:\d+\.|-) )/);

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
    const literal = [...docs.matchAll(/\b(?:offsite|provider)\/([^\s/"']+)/g)].map((match) => match[1]).filter((name) => name !== "$BUCKET");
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
    const [docs, sql] = await Promise.all([runbook(), migrationSql()]);

    // Tables the scheduler claims work from: those with a next_run_at column,
    // whether created with it or given it by an alter table.
    const tables = schema(sql);
    const scheduled = new Set([...tables].filter(([, { columns }]) => columns.has("next_run_at")).map(([name]) => name));
    expect(scheduled.size).toBeGreaterThanOrEqual(4);

    // One psql run in the restored Service turns them all off: rules by their
    // enabled flag, and replays, which have none, by asking them to cancel,
    // which the worker does at its first claim, before it replays a batch.
    const runs = [...docs.matchAll(/echo "((?:update \w+ set [^;"]+; ?)+)" \|\s+docker exec -i "([a-z]+)-\$([A-Z]+)" sh -c 'psql /g)].filter(
      (match) => match[1]?.includes("set enabled = false")
    );
    expect(runs.length).toBe(1);
    const [run] = runs;
    expect([run?.[2], run?.[3]]).toEqual(["postgres", "NEW"]);
    const disabled = [...(run?.[1] ?? "").matchAll(/update (\w+) set enabled = false;/g)].map((match) => match[1]);
    const cancelled = [
      ...(run?.[1] ?? "").matchAll(
        /update (\w+) set cancel_requested = true where status in \('queued', 'running'\);/g
      )
    ].map((match) => match[1]);
    expect(new Set([...disabled, ...cancelled])).toEqual(scheduled);
    expect(disabled.filter((table = "") => !tables.get(table)?.columns.has("enabled"))).toEqual([]);
    expect(cancelled).toEqual(["ingest_replays"]);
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

    // The deletion is a step of its own, done whether every step that uses
    // the key worked or not.
    const restoreSteps = restore.slice(steps);
    expect(stepsMatching(restoreSteps, 8, /ironside-restore "\$NEW"|--env-file \/root\/ironside-restore\.env/)).toEqual([3, 5]);
    expect(step(restoreSteps, 6)).toBe(`${deleted} at the provider. Do this whether steps 3 to 5 worked or not; to try again, make a new key.`);

    const way = rollout.slice(rollout.indexOf("To go back,"));
    expect(stepsMatching(way, 4, /ironside-restore /)).toEqual([1]);
    expect(step(way, 2)).toBe(
      `${deleted} at the provider, whether step 1 worked or not. If it failed, find out why and start again at step 1 with a new key.`
    );
    const back = positions(rollout, ["ironside-restore <uuid> pre-update/", deleted, "Set the old `IRONSIDE_VERSION`"]);
    expect(back).toEqual(ascending(back));

    // A restore key reaches only the restored instance's prefixes, in the
    // table and in the step that makes it.
    const kinds = [...(backupKinds(docs) ?? []), "raw"];
    const row = /^\| one per restore[^\n]*$/m.exec(docs)?.[0] ?? "";
    for (const text of [row, step(restoreSteps, 2)]) {
      const named = prefixes(text).filter((path) => !path.startsWith("/"));
      expect(named.map((path) => path.replace(/\/<slug>\/$/, ""))).toEqual(kinds);
    }
  });

  it("checks every prefix the backup writes for overwritten keys while their earlier versions are kept", async () => {
    const docs = await runbook();
    const kinds = backupKinds(docs);
    expect(kinds).toEqual(["daily", "weekly", "pre-update"]);

    const check = /mc ls --versions --recursive offsite\/ironside-backups\/ \|[^`]*?grep -E '([^']+)' \| sort \| uniq -d\n\s*```/.exec(docs);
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

  it("prints exactly the overwritten dated files and raw event objects from mc's version listing", async () => {
    const docs = await runbook();
    // Everything from mc to the end of its code block.
    const pipeline = /mc ls --versions --recursive offsite\/ironside-backups\/ \|[^`]*/.exec(docs)?.[0];
    expect(pipeline).toContain("| uniq -d");

    const raw = (batch: string) => `raw/acme/${rawObjectKey("proj_1", new Date("2026-12-01T00:00:00Z"), batch)}`;
    // Lines as `mc ls --versions --recursive` prints them: newest version first.
    const version = (time: string, id: string, ord: number, kind: "PUT" | "DEL", key: string) =>
      `[2026-12-${time} UTC] ${kind === "PUT" ? " 1.2MiB" : "    0B"} STANDARD ${id} v${ord} ${kind} ${key}`;
    const listing = [
      // Overwritten: two PUT versions.
      version("02 10:00:00", "c3", 2, "PUT", "daily/acme/20261201T033000Z/postgres.dump"),
      version("01 03:30:05", "c2", 1, "PUT", "daily/acme/20261201T033000Z/postgres.dump"),
      version("01 03:30:06", "c4", 1, "PUT", "daily/acme/20261201T033000Z/clickhouse/.backup"),
      version("02 10:01:00", "w2", 2, "PUT", "weekly/acme/20261129T033000Z/postgres.dump"),
      version("01 03:30:05", "w1", 1, "PUT", "weekly/acme/20261129T033000Z/postgres.dump"),
      version("02 10:02:00", "p2", 2, "PUT", "pre-update/acme/20261130T101500Z/postgres.dump"),
      version("01 10:15:05", "p1", 1, "PUT", "pre-update/acme/20261130T101500Z/postgres.dump"),
      // Expired by lifecycle: a delete marker over one PUT.
      version("02 00:00:00", "e2", 2, "DEL", "daily/acme/20261124T033000Z/postgres.dump"),
      version("01 03:30:05", "e1", 1, "PUT", "daily/acme/20261124T033000Z/postgres.dump"),
      // Raw event objects: one overwritten, one deleted by retention, one written once.
      version("02 10:03:00", "r2", 2, "PUT", raw("batch_1")),
      version("01 00:00:01", "r1", 1, "PUT", raw("batch_1")),
      version("02 00:00:00", "d2", 2, "DEL", raw("batch_2")),
      version("01 00:00:01", "d1", 1, "PUT", raw("batch_2")),
      version("01 00:00:01", "o1", 1, "PUT", raw("batch_3")),
      // Rewritten in place by design, so never listed.
      version("02 00:00:01", "q2", 2, "PUT", "raw/acme/pending-ingest/.internal/cursor.json"),
      version("01 00:00:01", "q1", 1, "PUT", "raw/acme/pending-ingest/.internal/cursor.json")
    ].join("\n");

    const { stdout } = await promisify(execFile)("sh", ["-c", `mc() { printf '%s\\n' "$LISTING"; }\n${pipeline}`], {
      env: { PATH: process.env.PATH, LC_ALL: "C", LISTING: listing }
    });
    expect(stdout.split("\n").filter(Boolean)).toEqual([
      "daily/acme/20261201T033000Z/postgres.dump",
      "pre-update/acme/20261130T101500Z/postgres.dump",
      raw("batch_1"),
      "weekly/acme/20261129T033000Z/postgres.dump"
    ]);
  });

  it("recovers from a break-in only from copies as they were before it, and sends every break-in there", async () => {
    const [docs, drills] = await Promise.all([read("docs/coolify.md"), read("docs/release-drills.md")]);
    const recovery = section(docs, "Recover from a break-in", 3);
    const restore = section(docs, "Restore an instance", 3);
    const kinds = backupKinds(docs);

    // The copies are listed as they were at the break-in, by the provider's
    // write times, under every prefix the backup writes.
    const listing = /for KIND in ([a-z -]+); do\n\s+mc ls --recursive --rewind "\$AT" "offsite\/ironside-backups\/\$KIND\/<slug>\/"\n\s+done/.exec(recovery);
    expect(listing?.[1]?.split(" ")).toEqual(kinds);
    // With no copy from before it left, nothing is restored.
    expect(step(recovery, 3)).toContain(
      "If none is listed, every copy from before the break-in has expired, and each one left may carry it: restore none of them, and tell the customer."
    );

    // Only a copy whose files are missing or damaged gives way to an older one.
    expect(step(recovery, 4)).toContain(
      "If `RESTORE` fails because a file of the backup is missing or damaged, as when the copy was still uploading at `AT`, run it again with the next older copy. After any other error, such as a full disk, fix the cause and run it again with the same copy."
    );

    // The restore reads every file of the copy as it was then.
    expect(recovery).toContain('`ironside-restore "$NEW" <copy> "$AT"`');
    const restoreScript = commands(script(docs, "ironside-restore"));
    expect(restoreScript).toContain("REWIND=${3:-}");
    expect(restoreScript).toMatch(/--entrypoint mc "\$MC_IMAGE" \\\n\s+cp --recursive \$\{REWIND:\+--rewind "\$REWIND"\} "offsite\/\$BUCKET\/\$COPY\/" \/backup\//);

    // The raw log is copied and counted as it was then, not mirrored.
    expect(recovery).toContain('with `--rewind "$AT"`');
    expect(restore).toContain('run_mc cp --recursive --rewind "$AT" "offsite/ironside-backups/raw/<slug>/" dst/ironside-raw/');
    expect(restore).toContain('run_mc ls --recursive --rewind "$AT" "offsite/ironside-backups/raw/<slug>/raw/" | wc -l');

    // Versions written after the break-in are deleted under every dated prefix.
    const cleanup = step(recovery, 5);
    expect(cleanup).toContain("delete every version written after `AT`");
    expect(prefixes(cleanup).filter((path) => path.endsWith("/<slug>/")).map((path) => path.replace(/\/<slug>\/$/, ""))).toEqual(kinds);
    // The backup job starts again only after the cleanup, which would otherwise
    // delete the new server's first copies.
    expect(step(recovery, 4)).toContain("- Step 7: put the crontab lines back only after step 5 below.");
    // Only the provider account deletes versions: the operator's offsite key
    // only lists and reads.
    expect(cleanup).toContain("mc rm --version-id <id> provider/ironside-backups/<key>");
    const removals = [...`${docs}\n${drills}`.matchAll(/\bmc rm [^`\n]*/g)].map((match) => match[0]);
    expect(removals.filter((command) => !command.includes(" provider/"))).toEqual([]);

    // The recovered instance gets a new encryption secret and a new owner password.
    expect(prose(recovery)).toContain("Do not set `SERVICE_HEX_64_ENCRYPTION` to the recorded value");
    const ownerRecovery = /docker exec "api-\$NEW" node apps\/api\/dist\/(src\/scripts\/[\w-]+)\.js/.exec(recovery)?.[1];
    expect(ownerRecovery).toBe("src/scripts/owner-recovery");
    expect(await read(`apps/api/${ownerRecovery}.ts`)).toContain('generateOwnerChallengeToken("recovery")');

    // Every other mention of a break-in sends the reader to the section.
    const unlinked = [
      ...blocks(docs.replace(recovery, "")).filter((block) => !block.includes("](#recover-from-a-break-in)")),
      ...blocks(drills).filter((block) => !block.includes("](coolify.md#recover-from-a-break-in)"))
    ].filter((block) => /break-in|broken into|compromis/i.test(block));
    expect(unlinked).toEqual([]);
  });

  it("locks out the copy's sessions, machine credentials and password before a recovered instance starts", async () => {
    const [docs, sql, config, compose, ownerRecovery] = await Promise.all([
      read("docs/coolify.md"),
      migrationSql(),
      read("apps/api/src/config.ts"),
      read("deploy/coolify.yaml"),
      read("apps/api/src/scripts/owner-recovery.ts")
    ]);
    const recovery = section(docs, "Recover from a break-in", 3);
    const restore = section(docs, "Restore an instance", 3);
    const restoreSteps = restore.slice(restore.indexOf("\n1. "));
    const tables = schema(sql);

    // The recovery changes restore step 4, which runs before step 7 starts api and worker.
    expect(step(restoreSteps, 7)).toContain('docker start "api-$NEW" "worker-$NEW"');
    const change = /- Step 4: (.*?)(?= - Step \d+: |$)/.exec(step(recovery, 4))?.[1] ?? "";
    const run = /echo "((?:update [^;"]+; ?)+)" \| docker exec -i "postgres-\$NEW" sh -c 'psql -v ON_ERROR_STOP=1 /.exec(change);
    expect(run).not.toBeNull();
    const updates = new Map(
      [...(run?.[1] ?? "").matchAll(/update (\w+) set ([^;]+?)(?: where ([^;]+))?;/g)].map(([, table = "", set = "", where]) => [table, { set, where }])
    );

    // psql commits each statement on its own, so one that fails would leave
    // the rest undone: every table and column each update names exists.
    for (const [table, { set, where }] of updates) {
      const named = [...set.matchAll(/(?:^|,\s*)(\w+) = /g), ...(where ?? "").matchAll(/(\w+) (?:is|=|<>|<|>) /g)].map((match) => match[1] ?? "");
      expect(tables.has(table), table).toBe(true);
      expect(named.filter((column) => !tables.get(table)?.columns.has(column)), table).toEqual([]);
    }

    // Tables that hold a hash of a token, key, secret or password. Single-use
    // owner codes expire minutes after they are issued, so none in a copy from
    // before the break-in still works.
    const credential = /^(?:\w+_)?(?:token|key|secret|password)_(?:hash|digest)$/;
    const expiring = new Set(["owner_auth_challenges"]);
    for (const name of expiring) expect(tables.get(name)?.columns.has("expires_at"), name).toBe(true);
    const holding = [...tables].filter(([, { columns }]) => [...columns].some((column) => credential.test(column)));
    const revocable = holding.filter(([, { columns }]) => columns.has("revoked_at"));
    const locked = holding.filter(([name, { columns }]) => !columns.has("revoked_at") && !expiring.has(name));
    expect(revocable.length).toBeGreaterThanOrEqual(2);
    expect(locked.length).toBeGreaterThanOrEqual(1);

    // Every table of tokens that can be revoked is revoked, with each column
    // its revocation check requires.
    for (const [name, { text }] of revocable) {
      const update = updates.get(name);
      expect(update?.where, name).toBe("revoked_at is null");
      expect(update?.set, name).toMatch(/^revoked_at = now\(\)/);
      for (const [, column] of text.matchAll(/revoked_at is not null and (\w+) is not null/g)) {
        expect(update?.set, name).toMatch(new RegExp(`\\b${column} = '[^']+'`));
      }
    }

    // In every other table, every stored hash becomes a value no password matches.
    const { verifyOwnerPassword } = (await import(new URL("apps/api/src/lib/passwords.ts", root).href)) as {
      verifyOwnerPassword: (password: string, encoded: string) => Promise<boolean>;
    };
    for (const [name, { columns }] of locked) {
      const update = updates.get(name);
      expect(update?.where, name).toBeUndefined();
      for (const column of [...columns].filter((column) => credential.test(column))) {
        const value = new RegExp(`\\b${column} = '([^']*)'`).exec(update?.set ?? "")?.[1];
        expect(value, `${name}.${column}`).toBeDefined();
        for (const password of [value ?? "", "", "correct horse battery staple"]) {
          expect(await verifyOwnerPassword(password, value ?? "")).toBe(false);
        }
      }
    }

    // The recovery code lasts as long as the doc says on a Coolify instance.
    const replace = step(recovery, 6);
    const minutes = /env\.AUTH_CHALLENGE_TTL_SECONDS,\s+(\d+) \* 60,/.exec(config)?.[1];
    expect(minutes).toBeDefined();
    expect(compose).not.toContain("AUTH_CHALLENGE_TTL_SECONDS");
    expect(replace).toContain(`The code works until the \`Expires\` time it prints, ${minutes} minutes after it was issued;`);
    expect(ownerRecovery).toContain("console.log(`Expires: ");
  });

  it("revokes the old certificates for the reason Let's Encrypt records, before anything reaches the customer", async () => {
    const [docs, spec] = await Promise.all([read("docs/coolify.md"), read("spec/self-host-release-v1.md")]);
    const recovery = section(docs, "Recover from a break-in", 3);
    const replace = step(recovery, 6);

    // The old server is cut off at its provider before anything else.
    expect(step(recovery, 1)).toContain("then cut the server off the network from the provider's side");

    // Let's Encrypt records keyCompromise, and blocks the key, only for a
    // revocation signed with the certificate's own key. It records any other
    // by an account that did not order the certificate as cessationOfOperation.
    // The one certificate the operator's own account ordered, to prove control
    // of the domain, is revoked and deleted by that account.
    const revocations = [...replace.matchAll(/certbot revoke [^`]*/g)].map((match) => match[0].trim());
    expect(revocations.length).toBe(3);
    const own = revocations.filter((command) => command.includes(" --cert-name "));
    expect(own).toEqual(["certbot revoke --cert-name <domain> --reason superseded --delete-after-revoke"]);
    for (const command of revocations.filter((command) => !own.includes(command))) {
      expect(command).toMatch(command.includes(" --key-path ") ? / --reason keyCompromise$/ : / --reason cessationOfOperation$/);
    }
    // The key comes from the old proxy's store, in the snapshot, never the new server.
    const key = / --key-path (\S+)/.exec(revocations.find((command) => command.includes(" --key-path ")) ?? "")?.[1];
    expect(key).toBeDefined();
    expect(replace).toContain(`| .key' acme.json | base64 -d > ${key} `);
    expect(replace).toContain("`/data/coolify/proxy/acme.json`. Copy that file from the snapshot of step 1 to your machine");
    expect(replace).toContain("never copy the old server's `/data/coolify/proxy/` to it.");

    // The spec claims keyCompromise only where the revocation is signed with the key.
    const claims = spec.split(/(?<=\.) /).filter((sentence) => sentence.includes("keyCompromise"));
    expect(claims.length).toBeGreaterThanOrEqual(1);
    for (const claim of claims) expect(claim).toContain("signed with its own key");
    expect(spec).toContain("revoked by proof of domain control, which Let's Encrypt records as `cessationOfOperation`");

    // The certificates go first, and nothing reaches the customer until the
    // domain resolves only to the new server.
    const order = positions(replace, [
      "Send the customer nothing below until the domain resolves only to the new server",
      "- The domain's TLS certificates.",
      revocations.find((command) => command.includes(" --key-path ")) ?? "",
      revocations.find((command) => command.includes(" --reason cessationOfOperation")) ?? "",
      own[0] ?? "",
      "- The owner password, locked in step 4.",
      'docker exec "api-$NEW" node apps/api/dist/src/scripts/owner-recovery.js',
      "- Machine credentials, revoked in step 4. Once the customer has claimed recovery,",
      "- Export, forward, webhook and import-source credentials."
    ]);
    expect(order).toEqual(ascending(order));
  });

  it("stops every other ACME account from ordering certificates before revoking, and checks crt.sh again after the reuse window", async () => {
    const [docs, spec] = await Promise.all([read("docs/coolify.md"), read("spec/self-host-release-v1.md")]);
    const recovery = section(docs, "Recover from a break-in", 3);
    const replace = step(recovery, 6);

    // CAA lets Let's Encrypt issue only to the new proxy's account and the
    // operator's, which proves control of the domain to revoke, and nobody a wildcard.
    const records = [...recovery.matchAll(/^\s*<domain>\. CAA .*$/gm)].map((match) => match[0].trim());
    expect(records).toEqual([
      '<domain>. CAA 0 issue "letsencrypt.org; accounturi=<the new proxy\'s account URL>"',
      '<domain>. CAA 0 issue "letsencrypt.org; accounturi=<your account URL>"',
      '<domain>. CAA 0 issuewild ";"'
    ]);
    expect(replace).toContain("ssh root@<new server> cat /data/coolify/proxy/acme.json | jq -r '.[].Account.Registration.uri'");
    expect(replace).toContain("the new proxy's first order is refused until its account's URL replaces the old one in the first record");
    // Resolvers may keep answering with the records replaced, or with none,
    // until that answer's TTL ends.
    expect(replace).toContain(
      "the TTL of the records you replaced or, if there were none, the negative-caching time, the last field of the zone's SOA record. Wait until 8 hours have passed since you cut the old server off in step 1, and that TTL since you published the records."
    );

    // The old account is deactivated, the records are published and the CAA
    // recheck time has passed before crt.sh is searched and certificates are
    // revoked by domain control, and all of it before the customer gets anything.
    const order = positions(replace, [
      "Send the customer nothing below until the domain resolves only to the new server",
      "run `node deactivate-account.mjs acme.json`",
      "--reason keyCompromise",
      "Publish these three records for the domain",
      "Wait until 8 hours have passed since you cut the old server off in step 1",
      "curl -fsS 'https://crt.sh/?q=<domain>&exclude=expired&deduplicate=Y&output=json'",
      "--reason cessationOfOperation",
      // crt.sh can list a certificate late, so it is searched again last.
      "list them again just before you run `owner-recovery.js` below, and revoke any new one as above.",
      'docker exec "api-$NEW" node apps/api/dist/src/scripts/owner-recovery.js'
    ]);
    expect(order).toEqual(ascending(order));
    // Every unexpired certificate but the new proxy's, whenever it was issued.
    expect(replace).toContain("Then revoke every other unexpired certificate, whenever it was issued,");
    // The account URL comes from a file the attacker could change, and one
    // account serves every instance on the old server.
    expect(replace).toContain("the URL starts with `https://acme-v02.api.letsencrypt.org/acme/acct/`: the attacker could have changed it in `acme.json`.");
    expect(replace).toContain("so do this once per old server; a refusal that says the account is already deactivated is expected for its other instances.");

    // crt.sh is searched again once every validation from before the move
    // has expired, so a certificate ordered on one is found.
    const reuse = Number(/Let's Encrypt for up to (\d+) days/.exec(replace)?.[1]);
    const recheck = step(recovery, 7);
    const after = Number(/^(\d+) days after you cut the old server off in step 1,/.exec(recheck)?.[1]);
    expect(after).toBeGreaterThan(reuse);
    expect(recheck).toContain("list the domain's unexpired certificates on `crt.sh` again");
    expect(recheck).toContain("replace the owner password and machine credentials again");

    expect(prose(spec)).toContain("CAA records let only the new proxy's ACME account and the operator's order certificates");
    expect(prose(spec)).toContain("is searched on crt.sh again once the validation-reuse window has passed");
  });

  it("has a later restore onto another server replace the proxy account in the CAA records a break-in recovery left", async () => {
    const [docs, spec] = await Promise.all([read("docs/coolify.md"), read("spec/self-host-release-v1.md")]);
    const recovery = section(docs, "Recover from a break-in", 3);
    const restore = section(docs, "Restore an instance", 3);

    // The recovery records the pin where a later restore reads it.
    expect(step(recovery, 6)).toContain("Keep them, and note them in the instance's [recovery record](#where-the-copies-go), with who holds the domain's DNS.");
    expect(prose(section(docs, "Where the copies go", 3))).toContain(
      "also record that the domain has CAA records naming the proxy's ACME account, and who holds the domain's DNS: a restore onto another server has to change them ([Restore an instance](#restore-an-instance), step 1)."
    );

    // A lost instance on another server gets the new proxy's account into the
    // first record, the one break-in step 6 names the proxy's account in.
    const create = step(restore, 1);
    const order = positions(create, [
      "To recover a lost instance instead,",
      "If it runs on another server now, point the domain at it.",
      "If the recovery record notes CAA records for the domain, from a [break-in recovery](#recover-from-a-break-in),",
      "jq -r '.[].Account.Registration.uri' /data/coolify/proxy/acme.json",
      "and replace the old one in the first CAA record with it, or ask whoever holds the domain's DNS to.",
      "returns the new record and the old record's TTL has passed, restart the proxy in Coolify, and update the recovery record."
    ]);
    expect(order).toEqual(ascending(order));
    // A refused order leaves the proxy's default certificate, which the
    // restore's last check finds.
    expect(step(restore, 7)).toContain(
      "check that `curl -sS -o /dev/null https://<domain>/` prints nothing. It fails while the proxy serves its default certificate, as when CAA records refused its order (step 1)."
    );

    expect(prose(spec)).toContain("the record also notes the domain's CAA records and who holds its DNS");
    expect(prose(spec)).toContain("as when a later restore puts the instance on another server, its first order is refused");
  });

  it("deactivates the old proxy's ACME account with a request signed by its key", async () => {
    const recovery = section(await read("docs/coolify.md"), "Recover from a break-in", 3);
    const script = /\n( *)```js\n([\s\S]*?)\n\1```/.exec(recovery);
    expect(script?.[2]).toContain("deactivate-account.mjs");
    const code = (script?.[2] ?? "").replace(new RegExp(`^${script?.[1] ?? ""}`, "gm"), "");

    // A fake Let's Encrypt, which hands out one nonce and accepts it once.
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const posts: { header: unknown; payload: unknown; signed: boolean }[] = [];
    let used = false;
    const server = createServer((request, response) => {
      const base = `http://${request.headers.host}`;
      if (request.method === "GET" && request.url === "/directory") {
        response.end(JSON.stringify({ newNonce: `${base}/acme/new-nonce` }));
      } else if (request.method === "HEAD" && request.url === "/acme/new-nonce") {
        response.setHeader("replay-nonce", "nonce-1").end();
      } else if (request.method === "POST" && request.url === "/acme/acct/1") {
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString()));
        request.on("end", () => {
          const jws = JSON.parse(body) as { protected: string; payload: string; signature: string };
          const header = JSON.parse(Buffer.from(jws.protected, "base64url").toString()) as { nonce: string };
          const signed = verify("sha256", Buffer.from(`${jws.protected}.${jws.payload}`), publicKey, Buffer.from(jws.signature, "base64url"));
          posts.push({ header, payload: JSON.parse(Buffer.from(jws.payload, "base64url").toString()), signed });
          const fresh = !used && header.nonce === "nonce-1";
          used = true;
          response.statusCode = signed && fresh && request.headers["content-type"] === "application/jose+json" ? 200 : 400;
          response.end(JSON.stringify(response.statusCode === 200 ? { status: "deactivated" } : { type: "urn:ietf:params:acme:error:badNonce", status: 400 }));
        });
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const account = `http://127.0.0.1:${(server.address() as AddressInfo).port}/acme/acct/1`;
    const dir = await mkdtemp(join(tmpdir(), "deactivate-account-"));
    try {
      await writeFile(join(dir, "deactivate-account.mjs"), code);
      // Traefik's acme.json: one resolver's account, its key base64 PKCS#1 DER.
      const acme = {
        letsencrypt: {
          Account: {
            Email: "",
            Registration: { body: { status: "valid" }, uri: account },
            PrivateKey: privateKey.export({ type: "pkcs1", format: "der" }).toString("base64"),
            KeyType: "4096"
          },
          Certificates: null
        },
        other: { Account: null, Certificates: null }
      };
      await writeFile(join(dir, "acme.json"), JSON.stringify(acme));
      const run = () => promisify(execFile)("node", [join(dir, "deactivate-account.mjs"), join(dir, "acme.json")]);

      expect((await run()).stdout).toBe(`${account} deactivated\n`);
      expect(posts).toEqual([
        { header: { alg: "RS256", kid: account, nonce: "nonce-1", url: account }, payload: { status: "deactivated" }, signed: true }
      ]);
      // A refusal fails the script, so the operator sees it.
      await expect(run()).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining(`${account} 400 `) });
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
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
