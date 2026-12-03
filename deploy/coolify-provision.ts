// Creates one customer's managed Ironside instance as a Coolify Service from
// deploy/coolify.yaml, deploys it, waits until it is healthy and runs owner
// setup. Runbook: docs/coolify.md, "Create a managed instance with the script".
//
//   node deploy/coolify-provision.ts --slug acme --domain acme.example.com --version 0.5.0
//
// Node 24 runs this file directly (type stripping); it has no dependencies.
// Coolify generates every secret from the Compose file's SERVICE_PASSWORD_* and
// SERVICE_HEX_* variables. The script checks they exist and never reads one
// out, sets one or prints one. Running it again for the same slug and inputs
// changes nothing in Coolify; inputs that differ from the saved Service stop
// it before any change.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const COMPOSE_FILE = new URL("./coolify.yaml", import.meta.url);
// The first release whose deploy/coolify.yaml passes the resource limits and
// ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS comes after 0.4.1.
const LAST_UNSUPPORTED_VERSION = [0, 4, 1] as const;
// Saved on the Service so a later run can tell the Compose file it was
// created from without depending on how Coolify stores the Compose text.
const COMPOSE_MARKER = "IRONSIDE_PROVISION_COMPOSE_SHA256";
// api's health check covers Postgres, ClickHouse, Redis and object storage,
// and web's goes through nginx to api.
const HEALTH_CHECKED = ["web", "api", "worker"];
const HEALTHY = "running:healthy";
const POLL_MS = 5000;
const OWNER_SETUP = "node apps/api/dist/src/scripts/owner-setup.js";
const MIN_MEMORY_BYTES = 6 * 1024 ** 2;
const MIN_CPUS = 0.01;

const USAGE = `Usage: node deploy/coolify-provision.ts --slug <slug> --domain <domain> --version <X.Y.Z>
         [--set IRONSIDE_<CONTAINER>_<MEMORY|CPU>_LIMIT=<value>]... [--timeout-minutes <n>] [--dry-run]

Environment: COOLIFY_URL, COOLIFY_TOKEN, COOLIFY_PROJECT_UUID, COOLIFY_SERVER_UUID,
COOLIFY_ENVIRONMENT (default production), COOLIFY_DESTINATION_UUID (optional),
COOLIFY_SSH (optional, such as root@coolify-server, to run owner setup).`;

class UsageError extends Error {}

interface Inputs {
  slug: string;
  domain: string;
  version: string;
  overrides: Map<string, string>;
  timeoutMs: number;
  dryRun: boolean;
}

interface Settings {
  url: string;
  token: string;
  projectUuid: string;
  serverUuid: string;
  environmentName: string;
  destinationUuid: string | undefined;
  ssh: string | undefined;
}

interface CoolifyService {
  uuid: string;
  name: string;
}

interface CoolifyEnv {
  key: string;
  value?: string | null;
}

interface CoolifyServiceApplication {
  name: string;
  fqdn?: string | null;
  status?: string | null;
}

type Coolify = <T>(method: string, path: string, body?: unknown) => Promise<T>;

function parseInputs(argv: string[], limitDefaults: Map<string, string>): Inputs | undefined {
  const { values } = parseArgs({
    args: argv,
    options: {
      slug: { type: "string" },
      domain: { type: "string" },
      version: { type: "string" },
      set: { type: "string", multiple: true },
      "timeout-minutes": { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" }
    },
    strict: true,
    allowPositionals: false
  });
  if (values.help) return undefined;

  const slug = values.slug ?? "";
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(slug)) {
    throw new UsageError("--slug must be 1-40 lowercase letters, digits and inner dashes");
  }
  const domain = values.domain ?? "";
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(domain)) {
    throw new UsageError("--domain must be a lowercase host name such as acme.example.com, without a scheme");
  }
  const version = values.version ?? "";
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  if (parts === undefined) {
    throw new UsageError("--version must be an exact release such as 0.5.0, never latest or main");
  }
  if (compareVersions(parts, LAST_UNSUPPORTED_VERSION) <= 0) {
    throw new UsageError(
      `--version must be later than ${LAST_UNSUPPORTED_VERSION.join(".")}: older releases ignore the resource limits and ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS`
    );
  }

  const overrides = new Map<string, string>();
  for (const assignment of values.set ?? []) {
    const [key = "", value = ""] = splitOnce(assignment, "=");
    if (!limitDefaults.has(key)) {
      throw new UsageError(`--set ${key}: not a limit in deploy/coolify.yaml; known: ${[...limitDefaults.keys()].join(", ")}`);
    }
    // Docker rounds a limit down to whole bytes and nano-CPUs, reads zero as no
    // limit, and refuses to start a container with less than 6m or 0.01 CPUs.
    const memory = key.endsWith("_MEMORY_LIMIT");
    const valid = memory ? memoryBytes(value) >= MIN_MEMORY_BYTES : /^\d+(?:\.\d+)?$/.test(value) && Number(value) >= MIN_CPUS;
    if (!valid) {
      throw new UsageError(
        `--set ${key}: ${memory ? "memory takes a size of at least 6m such as 768m or 4g" : "CPU takes at least 0.01 CPUs such as 0.5 or 2"}`
      );
    }
    overrides.set(key, value);
  }

  const minutes = Number(values["timeout-minutes"] ?? "15");
  if (!Number.isFinite(minutes) || minutes < 0) throw new UsageError("--timeout-minutes must be a number of minutes");

  return { slug, domain, version, overrides, timeoutMs: minutes * 60_000, dryRun: values["dry-run"] ?? false };
}

function readSettings(env: NodeJS.ProcessEnv): Settings {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new UsageError(`${name} is not set`);
    return value;
  };
  const url = required("COOLIFY_URL");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError("COOLIFY_URL is not a URL");
  }
  // The token is a bearer credential: only send it in the clear to this machine.
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))) {
    throw new UsageError("COOLIFY_URL must use https");
  }
  const ssh = env.COOLIFY_SSH?.trim() || undefined;
  if (ssh?.startsWith("-")) throw new UsageError("COOLIFY_SSH must be an ssh destination such as root@coolify-server");
  return {
    url: url.replace(/\/+$/, ""),
    token: required("COOLIFY_TOKEN"),
    projectUuid: required("COOLIFY_PROJECT_UUID"),
    serverUuid: required("COOLIFY_SERVER_UUID"),
    environmentName: env.COOLIFY_ENVIRONMENT?.trim() || "production",
    destinationUuid: env.COOLIFY_DESTINATION_UUID?.trim() || undefined,
    ssh
  };
}

function coolifyClient(settings: Settings): Coolify {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${settings.url}/api/v1${path}`, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${settings.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      body: body === undefined ? null : JSON.stringify(body)
    }).catch((error: Error) => {
      const cause = (error.cause as Error | undefined)?.message;
      throw new Error(`Coolify ${method} ${path} failed: ${cause ?? error.message}`);
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = "";
      try {
        const parsed = JSON.parse(text) as { message?: unknown; errors?: unknown };
        if (typeof parsed.message === "string") detail = `: ${parsed.message}`;
        if (parsed.errors !== undefined) detail += ` ${JSON.stringify(parsed.errors)}`;
      } catch {
        // Not JSON; the status says enough.
      }
      throw new Error(`Coolify ${method} ${path} returned ${response.status}${detail}`);
    }
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
}

/** The resource-limit variables in the Compose file, with their defaults. */
function limitDefaultsOf(compose: string): Map<string, string> {
  const matches = compose.matchAll(/\$\{(IRONSIDE_[A-Z0-9]+_(?:MEMORY|CPU)_LIMIT):-([^}]+)\}/g);
  return new Map([...matches].map((match) => [match[1] ?? "", match[2] ?? ""]));
}

/** The secrets Coolify generates for the Compose file. */
function generatedSecretsOf(compose: string): string[] {
  const matches = compose.matchAll(/\$\{(SERVICE_(?:PASSWORD|HEX|BASE64|REALBASE64|USER)_[A-Z0-9_]+)\}/g);
  return [...new Set([...matches].map((match) => match[1] ?? ""))].sort();
}

async function provision(inputs: Inputs, settings: Settings, compose: string): Promise<number> {
  const coolify = coolifyClient(settings);
  const name = `ironside-${inputs.slug}`;
  const composeSha = createHash("sha256").update(compose).digest("hex");
  const desired = new Map<string, string>([
    ["IRONSIDE_VERSION", inputs.version],
    ["ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS", "false"]
  ]);
  for (const [key, fallback] of limitDefaultsOf(compose)) desired.set(key, inputs.overrides.get(key) ?? fallback);
  desired.set(COMPOSE_MARKER, composeSha);

  const matches = (await coolify<CoolifyService[]>("GET", "/services")).filter((service) => service.name === name);
  if (matches.length > 1) {
    throw new Error(`${matches.length} Coolify Services are named ${name} (${matches.map((s) => s.uuid).join(", ")}); remove the extra ones first`);
  }

  let uuid: string;
  let saved: Map<string, string>;
  const existing = matches[0];
  if (existing === undefined) {
    if (inputs.dryRun) {
      console.log(`Dry run: would create Coolify Service ${name}`);
      console.log(`  project ${settings.projectUuid}, environment ${settings.environmentName}, server ${settings.serverUuid}`);
      console.log(`  Compose: deploy/coolify.yaml (sha256 ${composeSha})`);
      console.log(`  web URL: https://${inputs.domain}`);
      console.log("  environment:");
      for (const [key, value] of desired) console.log(`    ${key}=${value}`);
      console.log(`  secrets left to Coolify to generate: ${generatedSecretsOf(compose).join(", ")}`);
      console.log(`  then deploy, wait until ${HEALTH_CHECKED.join(", ")} are healthy, and run owner setup`);
      return 0;
    }
    console.log(`Creating Coolify Service ${name}`);
    const created = await coolify<{ uuid: string }>("POST", "/services", {
      name,
      description: `Ironside instance for ${inputs.slug}, created by deploy/coolify-provision.ts`,
      project_uuid: settings.projectUuid,
      environment_name: settings.environmentName,
      server_uuid: settings.serverUuid,
      ...(settings.destinationUuid === undefined ? {} : { destination_uuid: settings.destinationUuid }),
      docker_compose_raw: Buffer.from(compose).toString("base64"),
      urls: [{ name: "web", url: `https://${inputs.domain}` }],
      instant_deploy: false
    });
    uuid = created.uuid;
    // The marker goes in with the rest, so a Service without it was never
    // configured by this script.
    await coolify("PATCH", `/services/${uuid}/envs/bulk`, {
      data: [...desired].map(([key, value]) => ({ key, value }))
    });
    saved = await savedEnvs(coolify, uuid);
    const differences = await differencesFrom(coolify, uuid, saved, desired, inputs.domain);
    if (differences.length > 0) throw new Error(`Coolify did not save the settings of ${name} (${uuid}):\n${differences.join("\n")}`);
    console.log(`Created ${name} (${uuid})`);
  } else {
    uuid = existing.uuid;
    saved = await savedEnvs(coolify, uuid);
    if (!saved.has(COMPOSE_MARKER)) {
      throw new Error(
        `${name} (${uuid}) exists but this script did not configure it. If an earlier run stopped right after creating it, nothing was deployed: delete it in Coolify and run this again`
      );
    }
    const differences = await differencesFrom(coolify, uuid, saved, desired, inputs.domain);
    if (differences.length > 0) {
      console.error(`${name} (${uuid}) differs from these inputs; nothing was changed. Updates follow docs/coolify.md, "Update an instance".`);
      for (const line of differences) console.error(line);
      return 1;
    }
    console.log(`${name} (${uuid}) already exists with these settings`);
  }

  // Checked on every run, not only the one that creates the Service: a run
  // that stops here has already saved the settings and the marker, and the
  // next one must not deploy the Service or run owner setup either.
  const secrets = generatedSecretsOf(compose);
  const missing = secrets.filter((key) => !saved.get(key));
  if (missing.length > 0) {
    throw new Error(
      `${name} (${uuid}) has no value for ${missing.join(", ")}, which Coolify generates from the Compose file; stopped before deploying it or running owner setup`
    );
  }
  console.log(`Coolify generated all ${secrets.length} secrets of ${name}`);

  const statuses = await appStatuses(coolify, uuid);
  if (statuses.every(([, status]) => status === HEALTHY)) {
    console.log(`${name} is healthy`);
  } else if (inputs.dryRun) {
    console.log(`Dry run: ${name} is not healthy (${describe(statuses)}); would ${needsStart(statuses) ? "deploy it and " : ""}wait for it`);
  } else {
    if (needsStart(statuses)) {
      console.log(`Deploying ${name}`);
      await coolify("POST", `/services/${uuid}/start`);
    }
    await waitUntilHealthy(coolify, name, uuid, inputs.timeoutMs);
  }

  return ownerSetup(inputs, settings, uuid);
}

async function savedEnvs(coolify: Coolify, uuid: string): Promise<Map<string, string>> {
  const envs = await coolify<CoolifyEnv[]>("GET", `/services/${uuid}/envs`);
  // Coolify leaves the values out for a token without read:sensitive, and the
  // script needs them to compare saved settings and check the secrets exist.
  if (envs.some((env) => env.value === undefined)) {
    throw new Error("Coolify returned environment variables without values; COOLIFY_TOKEN needs the read:sensitive permission");
  }
  return new Map(envs.map((env) => [env.key, env.value ?? ""]));
}

/** Each saved setting that differs from the inputs. Only names non-secret values. */
async function differencesFrom(
  coolify: Coolify,
  uuid: string,
  saved: Map<string, string>,
  desired: Map<string, string>,
  domain: string
): Promise<string[]> {
  const differences: string[] = [];
  for (const [key, value] of desired) {
    const current = saved.get(key);
    if (current === value) continue;
    differences.push(
      key === COMPOSE_MARKER
        ? "  deploy/coolify.yaml differs from the file this Service was created from"
        : `  ${key}: saved ${current === undefined ? "(not set)" : JSON.stringify(current)}, wanted ${JSON.stringify(value)}`
    );
  }
  const web = (await coolify<CoolifyServiceApplication[]>("GET", `/services/${uuid}/applications`)).find(
    (app) => app.name === "web"
  );
  const hosts = (web?.fqdn ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url !== "")
    .map((url) => URL.parse(url)?.hostname ?? url);
  if (hosts.length !== 1 || hosts[0] !== domain) {
    differences.push(`  web domain: saved ${JSON.stringify(hosts.join(","))}, wanted ${JSON.stringify(domain)}`);
  }
  return differences;
}

async function appStatuses(coolify: Coolify, uuid: string): Promise<[string, string][]> {
  const apps = await coolify<CoolifyServiceApplication[]>("GET", `/services/${uuid}/applications`);
  return HEALTH_CHECKED.map((name) => [name, apps.find((app) => app.name === name)?.status ?? "missing"]);
}

/** True when a container is stopped rather than on its way to healthy. */
function needsStart(statuses: [string, string][]): boolean {
  return statuses.some(([, status]) => !/^(running|starting|restarting)\b/.test(status));
}

function describe(statuses: [string, string][]): string {
  return statuses.map(([name, status]) => `${name} ${status}`).join(", ");
}

async function waitUntilHealthy(coolify: Coolify, name: string, uuid: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const statuses = await appStatuses(coolify, uuid);
    if (statuses.every(([, status]) => status === HEALTHY)) {
      console.log(`${name} is healthy`);
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${name} is not healthy after ${timeoutMs / 60_000} minutes: ${describe(statuses)}`);
    }
    await sleep(POLL_MS);
  }
}

async function ownerSetup(inputs: Inputs, settings: Settings, uuid: string): Promise<number> {
  // Coolify names each container of a Service <compose service>-<Service uuid>.
  if (!/^[a-z0-9]+$/i.test(uuid)) throw new Error(`Unexpected Coolify Service uuid ${JSON.stringify(uuid)}`);
  const command = `docker exec api-${uuid} ${OWNER_SETUP}`;
  const link = `https://${inputs.domain}/setup`;

  if (inputs.dryRun) {
    console.log(`Dry run: would run owner setup${settings.ssh ? ` over ssh ${settings.ssh}` : ""}: ${command}`);
    return 0;
  }
  if (settings.ssh === undefined) {
    console.log("COOLIFY_SSH is not set, so run owner setup on the Coolify server:");
    console.log(`  ${command}`);
    console.log(`Then send the customer ${link} and the code it prints.`);
    return 0;
  }

  const result = await run("ssh", ["-o", "BatchMode=yes", settings.ssh, command]);
  if (result.code === 1 && result.stderr.includes("Owner setup is already complete")) {
    console.log("Owner setup is already complete; no new setup code was issued.");
    return 0;
  }
  const code = /^ironside_setup_\S+$/m.exec(result.stdout)?.[0];
  if (result.code !== 0 || code === undefined) {
    throw new Error(`Owner setup over ssh exited ${result.code}: ${result.stderr.trim() || "no setup code printed"}`);
  }
  const expires = /^Expires: (\S+)$/m.exec(result.stdout)?.[1];
  console.log("Send the customer this setup link and code. The code works once, until it expires:");
  console.log(`  Setup link: ${link}`);
  console.log(`  Setup code: ${code}`);
  if (expires !== undefined) console.log(`  Expires: ${expires}`);
  console.log("Running this script again issues a new code and cancels this one.");
  return 0;
}

function run(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// Docker Compose reads sizes in powers of 1024; anything else is NaN.
function memoryBytes(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(b|k|m|g|kb|mb|gb)$/i.exec(value);
  if (match === null) return Number.NaN;
  return Number(match[1]) * 1024 ** "bkmg".indexOf((match[2] ?? "").charAt(0).toLowerCase());
}

function splitOnce(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  return index === -1 ? [text, ""] : [text.slice(0, index), text.slice(index + separator.length)];
}

async function main(): Promise<number> {
  const compose = readFileSync(COMPOSE_FILE, "utf8");
  try {
    const inputs = parseInputs(process.argv.slice(2), limitDefaultsOf(compose));
    if (inputs === undefined) {
      console.log(USAGE);
      return 0;
    }
    return await provision(inputs, readSettings(process.env), compose);
  } catch (error) {
    if (error instanceof UsageError || String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS")) {
      console.error(`${(error as Error).message}\n\n${USAGE}`);
      return 2;
    }
    console.error(`Failed: ${(error as Error).message}`);
    return 1;
  }
}

process.exitCode = await main();
