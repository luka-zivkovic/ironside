import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const SETTING = "ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: ${ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS:-true}";

describe("private import and export destinations configuration", () => {
  it("allows private destinations when unset, refuses them when false, and stops startup on any other value", () => {
    expect(loadConfig({}).allowPrivateImportExportDestinations).toBe(true);
    expect(loadConfig({ ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: "true" }).allowPrivateImportExportDestinations).toBe(
      true
    );
    expect(loadConfig({ ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: "false" }).allowPrivateImportExportDestinations).toBe(
      false
    );
    expect(() => loadConfig({ ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: "0" })).toThrow(
      /ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS must be true or false/
    );
  });

  it("passes the setting to both api and worker in every shipped Compose file, overridable without editing the file", async () => {
    const read = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), "utf8");
    // A top-level service's block, up to the next key that opens a block at the same indent.
    const service = (compose: string, name: string) => compose.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z]+:\n/)[0];

    // The Compose files list each variable a container gets, so a variable
    // set only in .env would never reach the process.
    const local = await read("docker-compose.yml");
    expect(service(local, "api")).toContain(SETTING);
    expect(service(local, "worker")).toContain(SETTING);

    // The bundle and the Coolify template give api and worker one shared environment.
    for (const path of ["deploy/self-host/compose.yaml", "deploy/coolify.yaml"]) {
      const compose = await read(path);
      const shared = compose.split("x-ironside-environment: &ironside-environment\n")[1]?.split("\n\n")[0];
      expect(shared, path).toContain(SETTING);
      for (const name of ["api", "worker"]) {
        expect(service(compose, name), `${path} ${name}`).toContain("<<: *ironside-environment");
      }
    }
  });
});
