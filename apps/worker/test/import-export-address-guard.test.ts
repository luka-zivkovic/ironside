import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createObjectStorage, type ObjectStorage } from "@ironside/storage";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LangfuseClient } from "../src/importers/langfuse-client.js";
import { LangsmithClient } from "../src/importers/langsmith-client.js";
import {
  NonPublicAddressError,
  assertPublicHttpDestination,
  createGuardedAgents,
  createGuardedFetch,
  publicFetch
} from "../src/lib/ssrf-guard.js";
import { REBINDING_HOST } from "./support/rebinding-dns.js";

// REBINDING_HOST resolves to a public address for the once-per-run check
// (node:dns/promises) and to loopback for the connection (node:dns); see
// support/rebinding-dns.ts.
vi.mock("node:dns", async (importOriginal) =>
  (await import("./support/rebinding-dns.js")).withRebindingLookup(await importOriginal())
);
vi.mock("node:dns/promises", async (importOriginal) =>
  (await import("./support/rebinding-dns.js")).withRebindingPromises(await importOriginal())
);

// What the scheduler builds with ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS
// false (spec/scheduler-v1.md): the importers fetch through publicFetch, and
// an export's S3 client connects through guarded agents after the run checks
// its endpoint. With it true, both connect as they always have. The runners
// themselves are covered against real services in export-runner.test.ts and
// scheduler.test.ts; this file needs none.

let server: Server;
let port: number;
let requests: { method: string; url: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push({ method: req.method!, url: req.url! });
      if (req.url?.startsWith("/redirect/")) {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end();
      } else if (req.url?.startsWith("/api/public/traces")) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: [], meta: { page: 1, limit: 10, totalItems: 0, totalPages: 0 } }));
      } else if (req.url === "/api/v1/runs/query") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ runs: [], cursors: { next: null } }));
      } else {
        // An S3 PutObject.
        res.writeHead(200, { etag: '"0"' }).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  requests = [];
});

describe("an export's S3 client", () => {
  let scratch: string;
  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "ironside-address-guard-"));
  });
  afterAll(() => rm(scratch, { recursive: true, force: true }));

  const storage = (endpoint: string, guarded: boolean): ObjectStorage =>
    createObjectStorage(
      { endpoint, region: "us-east-1", accessKeyId: "test", secretAccessKey: "test", bucket: "exports" },
      guarded ? createGuardedAgents() : undefined
    );

  async function upload(destination: ObjectStorage): Promise<unknown> {
    const file = join(scratch, "traces.jsonl");
    await writeFile(file, "{}\n");
    try {
      await destination.putFile("runs/traces.jsonl", file, "application/x-ndjson");
      return undefined;
    } catch (error) {
      return error;
    } finally {
      destination.close();
    }
  }

  it("with private destinations refused, fails an upload to a private address, sending nothing", async () => {
    await expect(assertPublicHttpDestination(`http://127.0.0.1:${port}`)).rejects.toThrow(NonPublicAddressError);

    const error = await upload(storage(`http://127.0.0.1:${port}`, true));
    expect(error).toBeInstanceOf(NonPublicAddressError);
    expect((error as Error).message).toMatch(/non-public address: 127\.0\.0\.1/);
    await expect(upload(storage(`http://[::1]:${port}`, true))).resolves.toBeInstanceOf(NonPublicAddressError);
    await expect(upload(storage(`https://169.254.169.254:${port}`, true))).resolves.toBeInstanceOf(
      NonPublicAddressError
    );
    expect(requests).toEqual([]);
  });

  it("with private destinations refused, fails an upload to a hostname that rebinds to a private address after the run's check", async () => {
    // The run's check sees a public address; the connection is refused at the address it would use.
    await expect(assertPublicHttpDestination(`http://${REBINDING_HOST}:${port}`)).resolves.toBeUndefined();

    const error = await upload(storage(`http://${REBINDING_HOST}:${port}`, true));
    expect(error).toBeInstanceOf(NonPublicAddressError);
    expect((error as Error).message).toMatch(/non-public address: 127\.0\.0\.1/);
    // An https endpoint connects through the https agent, which takes the same lookup.
    await expect(upload(storage(`https://${REBINDING_HOST}:${port}`, true))).resolves.toBeInstanceOf(
      NonPublicAddressError
    );
    expect(requests).toEqual([]);
  });

  it("with private destinations allowed, uploads to a private address as before", async () => {
    expect(await upload(storage(`http://127.0.0.1:${port}`, false))).toBeUndefined();
    expect(requests).toEqual([{ method: "PUT", url: "/exports/runs/traces.jsonl?x-id=PutObject" }]);
  });

  it("with guarded agents allowing loopback, uploads through them", async () => {
    const allowLoopback = createObjectStorage(
      { endpoint: `http://${REBINDING_HOST}:${port}`, region: "us-east-1", accessKeyId: "test", secretAccessKey: "test", bucket: "exports" },
      createGuardedAgents({ isBlockedAddress: (address) => address !== "127.0.0.1" })
    );
    expect(await upload(allowLoopback)).toBeUndefined();
    expect(requests).toEqual([{ method: "PUT", url: "/exports/runs/traces.jsonl?x-id=PutObject" }]);
  });
});

describe("the importers' clients", () => {
  const listLangfuse = (baseUrl: string, fetchImpl?: typeof fetch) =>
    new LangfuseClient({ baseUrl, publicKey: "pk", secretKey: "sk", ...(fetchImpl && { fetchImpl }) }).listTraces({
      page: 1,
      limit: 10
    });
  const queryLangsmith = (baseUrl: string, fetchImpl?: typeof fetch) =>
    new LangsmithClient({ baseUrl, apiKey: "ls", ...(fetchImpl && { fetchImpl }) }).queryRuns({
      sessionIds: ["s1"],
      limit: 10
    });

  it("with private destinations refused, fail against a private address or a hostname resolving to one, sending nothing", async () => {
    for (const baseUrl of [`http://127.0.0.1:${port}`, `http://${REBINDING_HOST}:${port}`]) {
      await expect(listLangfuse(baseUrl, publicFetch), baseUrl).rejects.toThrow(/non-public address: 127\.0\.0\.1/);
      await expect(queryLangsmith(baseUrl, publicFetch), baseUrl).rejects.toThrow(/non-public address: 127\.0\.0\.1/);
    }
    expect(requests).toEqual([]);
  });

  it("with private destinations refused, check each redirect's target before connecting", async () => {
    // Loopback is allowed here only so the first request reaches the local server.
    const allowLoopback = createGuardedFetch({ isBlockedAddress: (address) => address !== "127.0.0.1" });
    await expect(listLangfuse(`http://127.0.0.1:${port}/redirect`, allowLoopback)).rejects.toThrow(
      /non-public address: 169\.254\.169\.254/
    );
    expect(requests.map((request) => request.url)).toEqual([
      "/redirect/api/public/traces?page=1&limit=10&orderBy=timestamp.asc"
    ]);
  });

  it("with private destinations allowed, reach a private address as before", async () => {
    await expect(listLangfuse(`http://127.0.0.1:${port}`)).resolves.toMatchObject({ data: [] });
    await expect(queryLangsmith(`http://127.0.0.1:${port}`)).resolves.toMatchObject({ runs: [] });
    expect(requests.map((request) => request.method)).toEqual(["GET", "POST"]);
  });
});
