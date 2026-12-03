import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs deploy/coolify-provision.ts as an operator would, against a fake
// Coolify API on an OS-picked port and a fake `ssh` on PATH. The fake follows
// Coolify's documented /api/v1 routes; no real Coolify was involved.

const SCRIPT = fileURLToPath(new URL("../../../deploy/coolify-provision.ts", import.meta.url));
const COMPOSE_FILE = new URL("../../../deploy/coolify.yaml", import.meta.url);
const TOKEN = "coolify-test-token";
const SETUP_CODE = "ironside_setup_0123456789abcdef";

interface Recorded {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

interface FakeApp {
  name: string;
  fqdn: string | null;
  status: string;
}

interface FakeCoolify {
  url: string;
  requests: Recorded[];
  services: { uuid: string; name: string }[];
  envs: Map<string, Map<string, string>>;
  apps: Map<string, FakeApp[]>;
  /** The status `start` leaves web, api and worker in. */
  statusAfterStart: string;
  /** False answers as Coolify does for a token without read:sensitive. */
  showValues: boolean;
  /** A secret Coolify leaves empty when it creates a Service. */
  emptySecret: string | undefined;
  close: () => Promise<void>;
}

/** Fills in the environment as Coolify does when it parses a new Service's Compose file. */
function coolifyEnvFor(compose: string, webUrl: string, emptySecret: string | undefined): Map<string, string> {
  const envs = new Map<string, string>();
  for (const [, key, operator, fallback] of compose.matchAll(/\$\{([A-Z0-9_]+)(:-|:\?|-)?([^}]*)\}/g)) {
    if (key === undefined || envs.has(key)) continue;
    if (key === emptySecret) envs.set(key, "");
    else if (/^SERVICE_(PASSWORD|HEX)_/.test(key)) envs.set(key, randomBytes(24).toString("hex"));
    else if (key === "SERVICE_URL_WEB") envs.set(key, webUrl);
    else envs.set(key, operator === ":-" || operator === "-" ? (fallback ?? "") : "");
  }
  return envs;
}

async function startFakeCoolify(): Promise<FakeCoolify> {
  let created = 0;
  const fake: Omit<FakeCoolify, "url" | "close"> = {
    requests: [],
    services: [],
    envs: new Map(),
    apps: new Map(),
    statusAfterStart: "running:healthy",
    showValues: true,
    emptySecret: undefined
  };

  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    request.on("end", () => {
      const body: unknown = raw === "" ? undefined : JSON.parse(raw);
      const method = request.method ?? "";
      const path = request.url ?? "";
      fake.requests.push({ method, path, authorization: request.headers.authorization, body });
      const send = (status: number, payload: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Unauthenticated." });

      const service = /^\/api\/v1\/services\/([a-z0-9]+)(\/.*)?$/.exec(path);
      if (method === "GET" && path === "/api/v1/services") return send(200, fake.services);
      if (method === "POST" && path === "/api/v1/services") {
        const input = body as { name: string; docker_compose_raw: string; urls: { name: string; url: string }[] };
        const uuid = `svc${++created}abc`;
        const webUrl = input.urls.find((url) => url.name === "web")?.url ?? "";
        const compose = Buffer.from(input.docker_compose_raw, "base64").toString("utf8");
        fake.services.push({ uuid, name: input.name });
        fake.envs.set(uuid, coolifyEnvFor(compose, webUrl, fake.emptySecret));
        fake.apps.set(uuid, [
          { name: "web", fqdn: webUrl, status: "exited" },
          { name: "api", fqdn: null, status: "exited" },
          { name: "worker", fqdn: null, status: "exited" }
        ]);
        return send(201, { uuid, domains: [webUrl] });
      }
      if (service === null || !fake.envs.has(service[1] ?? "")) return send(404, { message: "Resource not found." });
      const uuid = service[1] ?? "";
      const envs = fake.envs.get(uuid) ?? new Map<string, string>();
      const apps = fake.apps.get(uuid) ?? [];
      switch (`${method} ${service[2] ?? ""}`) {
        case "GET /envs":
          return send(
            200,
            [...envs].map(([key, value]) => (fake.showValues ? { key, value, is_preview: false } : { key, is_preview: false }))
          );
        case "PATCH /envs/bulk":
          for (const { key, value } of (body as { data: { key: string; value: string }[] }).data) envs.set(key, value);
          return send(201, [...envs].map(([key, value]) => ({ key, value })));
        case "GET /applications":
          return send(200, apps);
        case "POST /start":
          for (const app of apps) app.status = fake.statusAfterStart;
          return send(200, { message: "Service starting request queued." });
        default:
          return send(404, { message: "Not found." });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return Object.assign(fake, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  });
}

let coolify: FakeCoolify;
let bin: string;
let sshLog: string;

beforeEach(async () => {
  coolify = await startFakeCoolify();
  bin = await mkdtemp(join(tmpdir(), "coolify-provision-"));
  sshLog = join(bin, "ssh.log");
  // Records its arguments and answers as owner-setup.js does inside the api container.
  await writeFile(
    join(bin, "ssh"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$@" >> "$FAKE_SSH_LOG"',
      'if [ "$FAKE_SSH_MODE" = fail ]; then',
      '  echo "ssh: connect to host coolify.example.com port 22: Connection refused" >&2',
      "  exit 255",
      "fi",
      'if [ "$FAKE_SSH_MODE" = closed ]; then',
      '  echo "Owner setup is already complete. Use the owner-recovery command if access was lost." >&2',
      "  exit 1",
      "fi",
      'echo "One-time owner setup code (shown once):"',
      `echo "${SETUP_CODE}"`,
      'echo "Expires: 2026-12-03T12:15:00.000Z"',
      'echo "Open: https://acme.example.com/setup"'
    ].join("\n")
  );
  await chmod(join(bin, "ssh"), 0o755);
});

afterEach(async () => {
  await coolify.close();
  await rm(bin, { recursive: true, force: true });
});

const BASE_ARGS = ["--slug", "acme", "--domain", "acme.example.com", "--version", "0.5.0"];

function provision(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      {
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          COOLIFY_URL: coolify.url,
          COOLIFY_TOKEN: TOKEN,
          COOLIFY_PROJECT_UUID: "project1",
          COOLIFY_SERVER_UUID: "server1",
          COOLIFY_SSH: "root@coolify.example.com",
          FAKE_SSH_LOG: sshLog,
          ...env
        }
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      }
    );
  });
}

const changes = () => coolify.requests.filter((request) => request.method !== "GET");
const sshCalls = async () => (await readFile(sshLog, "utf8").catch(() => "")).split("\n").filter(Boolean);
const secrets = () =>
  [...coolify.envs.values()].flatMap((envs) =>
    [...envs].filter(([key]) => /^SERVICE_(PASSWORD|HEX)_/.test(key)).map(([, value]) => value)
  );

describe("deploy/coolify-provision.ts", () => {
  it("creates, configures and deploys the Service, then prints the setup link and code", async () => {
    const compose = await readFile(COMPOSE_FILE, "utf8");
    const result = await provision([...BASE_ARGS, "--set", "IRONSIDE_CLICKHOUSE_MEMORY_LIMIT=4g"]);

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(coolify.requests.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(changes().map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /api/v1/services",
      "PATCH /api/v1/services/svc1abc/envs/bulk",
      "POST /api/v1/services/svc1abc/start"
    ]);

    const [create, envs] = changes();
    expect(create?.body).toEqual({
      name: "ironside-acme",
      description: "Ironside instance for acme, created by deploy/coolify-provision.ts",
      project_uuid: "project1",
      environment_name: "production",
      server_uuid: "server1",
      docker_compose_raw: Buffer.from(compose).toString("base64"),
      urls: [{ name: "web", url: "https://acme.example.com" }],
      instant_deploy: false
    });
    const sent = new Map((envs?.body as { data: { key: string; value: string }[] }).data.map((e) => [e.key, e.value]));
    expect(sent.get("IRONSIDE_VERSION")).toBe("0.5.0");
    expect(sent.get("ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS")).toBe("false");
    expect(sent.get("IRONSIDE_CLICKHOUSE_MEMORY_LIMIT")).toBe("4g");
    expect(sent.get("IRONSIDE_WEB_MEMORY_LIMIT")).toBe("128m");
    expect(sent.get("IRONSIDE_WORKER_CPU_LIMIT")).toBe("1");
    expect([...sent.keys()].filter((key) => key.endsWith("_LIMIT"))).toHaveLength(14);
    expect(sent.get("IRONSIDE_PROVISION_COMPOSE_SHA256")).toMatch(/^[0-9a-f]{64}$/);
    // Coolify generates the secrets; the script never sends one.
    expect([...sent.keys()].filter((key) => key.startsWith("SERVICE_"))).toEqual([]);

    expect(await sshCalls()).toEqual([
      "-o",
      "BatchMode=yes",
      "root@coolify.example.com",
      "docker exec api-svc1abc node apps/api/dist/src/scripts/owner-setup.js"
    ]);
    expect(result.stdout).toContain("Setup link: https://acme.example.com/setup");
    expect(result.stdout).toContain(`Setup code: ${SETUP_CODE}`);
    expect(result.stdout).toContain("Expires: 2026-12-03T12:15:00.000Z");
    expect(result.stdout).toContain("Running this script again issues a new code and cancels this one.");

    const printed = result.stdout + result.stderr;
    expect(secrets()).toHaveLength(6);
    for (const secret of [...secrets(), TOKEN]) expect(printed).not.toContain(secret);
  });

  it("changes nothing in Coolify on a second run with the same inputs", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    const envsAfterFirst = new Map(coolify.envs.get("svc1abc"));
    coolify.requests.length = 0;

    const second = await provision(BASE_ARGS);

    expect(second.stderr).toBe("");
    expect(second.code).toBe(0);
    expect(changes()).toEqual([]);
    expect(coolify.services).toHaveLength(1);
    expect(coolify.envs.get("svc1abc")).toEqual(envsAfterFirst);
    expect(second.stdout).toContain("ironside-acme (svc1abc) already exists with these settings");
    // Owner setup is still open, so the second run issues a fresh code.
    expect(second.stdout).toContain(`Setup code: ${SETUP_CODE}`);
  });

  it("reports owner setup as done once the customer has finished it", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    coolify.requests.length = 0;

    const second = await provision(BASE_ARGS, { FAKE_SSH_MODE: "closed" });

    expect(second.code).toBe(0);
    expect(changes()).toEqual([]);
    expect(second.stdout).toContain("Owner setup is already complete; no new setup code was issued.");
    expect(second.stdout).not.toContain("Setup link");
  });

  it("stops before any change when the inputs differ from the saved Service", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    coolify.requests.length = 0;

    const result = await provision([
      "--slug",
      "acme",
      "--domain",
      "other.example.com",
      "--version",
      "0.5.1",
      "--set",
      "IRONSIDE_API_CPU_LIMIT=2"
    ]);

    expect(result.code).toBe(1);
    expect(changes()).toEqual([]);
    expect(result.stderr).toContain("differs from these inputs; nothing was changed");
    expect(result.stderr).toContain('IRONSIDE_VERSION: saved "0.5.0", wanted "0.5.1"');
    expect(result.stderr).toContain('IRONSIDE_API_CPU_LIMIT: saved "0.5", wanted "2"');
    expect(result.stderr).toContain('web domain: saved "acme.example.com", wanted "other.example.com"');
    expect(await sshCalls()).toHaveLength(4);
  });

  it("only reads from Coolify on a dry run", async () => {
    const result = await provision([...BASE_ARGS, "--dry-run"]);

    expect(result.code).toBe(0);
    expect(coolify.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /api/v1/services"]);
    expect(result.stdout).toContain("Dry run: would create Coolify Service ironside-acme");
    expect(result.stdout).toContain("IRONSIDE_VERSION=0.5.0");
    expect(result.stdout).toContain("ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS=false");
    expect(result.stdout).toContain("IRONSIDE_CLICKHOUSE_MEMORY_LIMIT=2g");
    expect(await sshCalls()).toEqual([]);
  });

  it("neither deploys nor runs owner setup on a dry run against a stopped Service", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    for (const app of coolify.apps.get("svc1abc") ?? []) app.status = "exited";
    coolify.requests.length = 0;
    await rm(sshLog, { force: true });

    const result = await provision([...BASE_ARGS, "--dry-run"]);

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(changes()).toEqual([]);
    expect(await sshCalls()).toEqual([]);
    expect(result.stdout).toContain(
      "Dry run: ironside-acme is not healthy (web exited, api exited, worker exited); would deploy it and wait for it"
    );
    expect(result.stdout).toContain("Dry run: would run owner setup over ssh root@coolify.example.com");
  });

  it("does not run owner setup on a dry run against a healthy Service", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    coolify.requests.length = 0;
    await rm(sshLog, { force: true });

    const result = await provision([...BASE_ARGS, "--dry-run"]);

    expect(result.code).toBe(0);
    expect(changes()).toEqual([]);
    expect(await sshCalls()).toEqual([]);
    expect(result.stdout).toContain("ironside-acme is healthy");
    expect(result.stdout).toContain("Dry run: would run owner setup over ssh root@coolify.example.com");
    expect(result.stdout).not.toContain("Setup code");
  });

  it("deploys a stopped Service again on a rerun", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    for (const app of coolify.apps.get("svc1abc") ?? []) app.status = "exited";
    coolify.requests.length = 0;

    const result = await provision(BASE_ARGS);

    expect(result.code).toBe(0);
    expect(changes().map(({ method, path }) => `${method} ${path}`)).toEqual(["POST /api/v1/services/svc1abc/start"]);
    expect(result.stdout).toContain("Deploying ironside-acme");
    expect(result.stdout).toContain(`Setup code: ${SETUP_CODE}`);
  });

  it("stops before deploying or owner setup on every run while a secret is missing", async () => {
    coolify.emptySecret = "SERVICE_PASSWORD_REDIS";

    const first = await provision(BASE_ARGS);
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("ironside-acme (svc1abc) has no value for SERVICE_PASSWORD_REDIS");
    expect(changes().map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /api/v1/services",
      "PATCH /api/v1/services/svc1abc/envs/bulk"
    ]);
    expect(await sshCalls()).toEqual([]);
    coolify.requests.length = 0;

    // The first run saved the settings and the marker, so the rerun finds a
    // configured Service and must check the secrets again. Its containers are
    // stopped, so the rerun would deploy it if the check came later.
    for (const app of coolify.apps.get("svc1abc") ?? []) app.status = "exited";
    const second = await provision(BASE_ARGS);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("ironside-acme (svc1abc) has no value for SERVICE_PASSWORD_REDIS");
    expect(changes()).toEqual([]);
    expect(await sshCalls()).toEqual([]);
  });

  it("stops before owner setup when a secret of a running Service is empty", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    coolify.envs.get("svc1abc")?.set("SERVICE_HEX_64_ENCRYPTION", "");
    coolify.requests.length = 0;
    await rm(sshLog, { force: true });

    const result = await provision(BASE_ARGS);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ironside-acme (svc1abc) has no value for SERVICE_HEX_64_ENCRYPTION");
    expect(changes()).toEqual([]);
    expect(await sshCalls()).toEqual([]);
  });

  it("fails when owner setup fails over ssh", async () => {
    const result = await provision(BASE_ARGS, { FAKE_SSH_MODE: "fail" });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Owner setup over ssh exited 255: ssh: connect to host coolify.example.com port 22");
    expect(result.stdout).not.toContain("Setup code");
  });

  it("prints the owner-setup command when COOLIFY_SSH is not set", async () => {
    const result = await provision(BASE_ARGS, { COOLIFY_SSH: "" });

    expect(result.code).toBe(0);
    expect(await sshCalls()).toEqual([]);
    expect(result.stdout).toContain("docker exec api-svc1abc node apps/api/dist/src/scripts/owner-setup.js");
    expect(result.stdout).toContain("https://acme.example.com/setup");
  });

  it("fails when the Service is not healthy in time", async () => {
    coolify.statusAfterStart = "running:unhealthy";

    const result = await provision([...BASE_ARGS, "--timeout-minutes", "0"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "ironside-acme is not healthy after 0 minutes: web running:unhealthy, api running:unhealthy, worker running:unhealthy"
    );
    expect(await sshCalls()).toEqual([]);
  });

  it("stops when the token cannot read saved values", async () => {
    expect((await provision(BASE_ARGS)).code).toBe(0);
    coolify.requests.length = 0;
    coolify.showValues = false;

    const result = await provision(BASE_ARGS);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("COOLIFY_TOKEN needs the read:sensitive permission");
    expect(changes()).toEqual([]);
  });

  it("refuses a Service of the same name that it did not configure, and duplicates", async () => {
    coolify.services.push({ uuid: "manual1", name: "ironside-acme" });
    coolify.envs.set("manual1", new Map([["IRONSIDE_VERSION", "0.5.0"]]));
    coolify.apps.set("manual1", []);

    const unknown = await provision(BASE_ARGS);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("ironside-acme (manual1) exists but this script did not configure it");
    expect(unknown.stderr).toContain("delete it in Coolify and run this again");

    coolify.services.push({ uuid: "manual2", name: "ironside-acme" });
    const duplicate = await provision(BASE_ARGS);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain("2 Coolify Services are named ironside-acme");
    expect(changes()).toEqual([]);
  });

  it("refuses bad inputs before calling Coolify", async () => {
    const cases: [string[], Record<string, string>, string][] = [
      [["--slug", "acme", "--domain", "acme.example.com", "--version", "0.4.1"], {}, "--version must be later than 0.4.1"],
      [["--slug", "acme", "--domain", "acme.example.com", "--version", "latest"], {}, "--version must be an exact release"],
      [["--slug", "Acme", "--domain", "acme.example.com", "--version", "0.5.0"], {}, "--slug must be"],
      [["--slug", "acme", "--domain", "https://acme.example.com", "--version", "0.5.0"], {}, "--domain must be"],
      [[...BASE_ARGS, "--set", "IRONSIDE_SIDECAR_MEMORY_LIMIT=1g"], {}, "not a limit in deploy/coolify.yaml"],
      [[...BASE_ARGS, "--set", "IRONSIDE_API_MEMORY_LIMIT=lots"], {}, "memory takes a size of at least 6m such as 768m"],
      [[...BASE_ARGS, "--set", "IRONSIDE_CLICKHOUSE_MEMORY_LIMIT=0g"], {}, "memory takes a size of at least 6m"],
      [[...BASE_ARGS, "--set", "IRONSIDE_API_MEMORY_LIMIT=0.5b"], {}, "memory takes a size of at least 6m"],
      [[...BASE_ARGS, "--set", "IRONSIDE_API_MEMORY_LIMIT=5.9m"], {}, "memory takes a size of at least 6m"],
      [[...BASE_ARGS, "--set", "IRONSIDE_API_CPU_LIMIT=0"], {}, "CPU takes at least 0.01 CPUs"],
      [[...BASE_ARGS, "--set", "IRONSIDE_API_CPU_LIMIT=0.001"], {}, "CPU takes at least 0.01 CPUs"],
      [BASE_ARGS, { COOLIFY_TOKEN: "" }, "COOLIFY_TOKEN is not set"],
      [BASE_ARGS, { COOLIFY_URL: "http://coolify.example.com" }, "COOLIFY_URL must use https"]
    ];
    for (const [args, env, message] of cases) {
      const result = await provision(args, env);
      expect(result.code, message).toBe(2);
      expect(result.stderr).toContain(message);
    }
    expect(coolify.requests).toEqual([]);
  });
});
